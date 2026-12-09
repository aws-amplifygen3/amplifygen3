import { describe, it, expect, vi, afterEach } from "vitest";
import * as regex from "@aws-amplifygen3/deployment-manifest/regex";
import { RouteRuleParser } from "../src/route-rule-parser.js";
import { ManifestGenerator } from "../src/manifest-generator.js";
import { validateHostingManifest } from "@aws-amplifygen3/deployment-manifest";
import type {
  NuxtBuildInfo,
  NitroConfig,
  PrerenderedPage,
} from "../src/types.js";
import type { RouteConfiguration } from "@aws-amplifygen3/deployment-manifest";

function createBuildInfo(
  overrides: Partial<NuxtBuildInfo> = {},
): NuxtBuildInfo {
  return {
    outputDir: "/app/.output",
    publicDir: "/app/.output/public",
    serverDir: "/app/.output/server",
    hasSSR: true,
    nuxtVersion: "3.14.0",
    nitroConfig: {
      routeRules: {},
      baseURL: "/",
      publicAssets: [],
      preset: "node-server",
    },
    prerenderedPages: [],
    serverRoutes: [],
    hasIPXImageOptimization: false,
    ...overrides,
  };
}

describe("ManifestGenerator", () => {
  afterEach(() => vi.restoreAllMocks());

  it("validates every emitted source with the platform regex engine", () => {
    const validate = vi.spyOn(regex, "assertValidRegex");
    const info = createBuildInfo({
      hasIPXImageOptimization: true,
      serverRoutes: ["/api/items/:id"],
      prerenderedPaths: ["/items/42"],
      prerenderedPages: [
        { routePath: "/about", htmlPath: "about/index.html" },
        { routePath: "/404", htmlPath: "404.html" },
      ],
    });
    info.nitroConfig.routeRules = { "/items/:id": { isr: 60 } };
    const manifest = new ManifestGenerator(info).generate();
    expect(validate.mock.calls.map(([source]) => source)).toEqual(
      manifest.routes.map((route) => route.source),
    );
  });

  it("rejects an invalid emitted rule during manifest generation", () => {
    vi.spyOn(RouteRuleParser.prototype, "parseAll").mockReturnValue([
      { source: "[", target: { kind: "static" } },
    ]);
    expect(() => new ManifestGenerator(createBuildInfo()).generate()).toThrow(
      "Regex pattern rejected by Amplify's fancy-regex engine",
    );
  });

  describe("server handler routes", () => {
    it("sends server/api handlers to the compute ahead of a /** headers rule", () => {
      const manifest = new ManifestGenerator(
        createBuildInfo({
          serverRoutes: ["/api/delivery-fee", "/api/time", "/**"],
          nitroConfig: {
            routeRules: { "/**": { headers: { "x-custom": "1" } } },
            baseURL: "/",
            publicAssets: [],
            preset: "node-server",
          },
        }),
      ).generate();
      const first = manifest.routes.findIndex((r) =>
        new RegExp(r.source).test("/api/delivery-fee"),
      );
      expect(first).toBeGreaterThan(-1);
      expect(manifest.routes[first].target).toEqual({
        kind: "compute",
        computeName: "default",
      });
      // The catch-all handler route is not emitted; the headers rule still is.
      expect(
        manifest.routes.filter((r) => r.target.kind === "compute").length,
      ).toBe(2);
      expect(manifest.routes.some((r) => r.headers?.["x-custom"] === "1")).toBe(
        true,
      );
    });
  });

  describe("wildcard redirect destinations", () => {
    it.each([
      ["/legacy/**", "/archive/**", undefined],
      ["/legacy/**", "/archive/**", 301],
      ["/legacy/**", "https://example.com/archive/**", 308],
      ["/single", "/archive/**", 302],
      ["/legacy/**", "/**", 307],
      ["/legacy/**", "https://example.com/**", 308],
    ])("sends %s -> %s (%s) directly to Nitro", (pattern, to, statusCode) => {
      for (const baseURL of ["/", "/app/"]) {
        const buildInfo = createBuildInfo();
        buildInfo.nitroConfig.baseURL = baseURL;
        buildInfo.nitroConfig.routeRules = {
          [pattern]: { redirect: { to, statusCode } },
        };
        const manifest = new ManifestGenerator(buildInfo).generate();
        const path = `${baseURL}${pattern === "/single" ? "single" : "legacy/a"}`;
        const firstMatch = manifest.routes.find((route) =>
          new RegExp(route.source).test(path),
        );
        expect(firstMatch?.target).toEqual({
          kind: "compute",
          computeName: "default",
        });
        expect(() => validateHostingManifest(manifest)).not.toThrow();
      }
    });

    it.each(["/", "/app/"])(
      "does not let prerendered files shadow redirects under %s",
      (baseURL) => {
        const buildInfo = createBuildInfo({
          prerenderedPaths: ["/legacy/prerendered", "/single"],
          prerenderedPages: [
            {
              routePath: "/legacy/prerendered",
              htmlPath: "legacy/prerendered/index.html",
            },
            { routePath: "/single", htmlPath: "single/index.html" },
          ],
        });
        buildInfo.nitroConfig.baseURL = baseURL;
        buildInfo.nitroConfig.routeRules = {
          "/legacy/**": { redirect: { to: "/archive/**" } },
          "/single": { redirect: { to: "/archive/**" } },
          "/**": { isr: 60 },
        };
        const manifest = new ManifestGenerator(buildInfo).generate();
        for (const suffix of ["legacy/prerendered", "single"]) {
          const firstMatch = manifest.routes.find((route) =>
            new RegExp(route.source).test(`${baseURL}${suffix}`),
          );
          expect(firstMatch?.target).toEqual({
            kind: "compute",
            computeName: "default",
          });
        }
      },
    );

    it.each(["/fixed", "/fixed/**"])(
      "keeps fixed destinations at the edge for %s",
      (pattern) => {
        const buildInfo = createBuildInfo();
        buildInfo.nitroConfig.routeRules = {
          [pattern]: { redirect: { to: "/destination", statusCode: 302 } },
        };
        const manifest = new ManifestGenerator(buildInfo).generate();
        const firstMatch = manifest.routes.find((route) =>
          new RegExp(route.source).test("/fixed"),
        );
        expect(firstMatch?.target).toEqual({
          kind: "redirect",
          targetUri: "/destination",
          statusCode: 302,
        });
      },
    );
  });

  describe("literal wildcard-like redirect destinations", () => {
    it.each(["/archive/**?q=1", "/archive/**/"])(
      "keeps %s literal, matching Nitro's trailing /** check",
      (to) => {
        const buildInfo = createBuildInfo();
        buildInfo.nitroConfig.routeRules = {
          "/legacy/**": { redirect: { to, statusCode: 307 } },
        };
        const manifest = new ManifestGenerator(buildInfo).generate();
        const firstMatch = manifest.routes.find((route) =>
          new RegExp(route.source).test("/legacy/a"),
        );
        expect(firstMatch?.target).toEqual({
          kind: "redirect",
          targetUri: to,
          statusCode: 307,
        });
      },
    );

    it("does not introduce compute routes into a static-only manifest", () => {
      const buildInfo = createBuildInfo({ hasSSR: false });
      buildInfo.nitroConfig.routeRules = {
        "/legacy/**": { redirect: { to: "/archive/**" } },
      };
      const manifest = new ManifestGenerator(buildInfo).generate();
      expect(manifest.compute).toEqual({});
      expect(
        manifest.routes.some((route) => route.target?.kind === "compute"),
      ).toBe(false);
      expect(() => validateHostingManifest(manifest)).not.toThrow();
    });
  });

  describe("named server routes and literal prerendered paths", () => {
    it.each(["/", "/app/"])(
      "routes named server handlers directly to compute under %s",
      (baseURL) => {
        const info = createBuildInfo({ serverRoutes: ["/api/items/:id"] });
        info.nitroConfig.baseURL = baseURL;
        info.nitroConfig.routeRules = {
          "/**": { headers: { "x-global": "yes" } },
        };
        const manifest = new ManifestGenerator(info).generate();
        const match = manifest.routes.find((route) =>
          new RegExp(route.source).test(`${baseURL}api/items/42`),
        );
        expect(match?.target).toEqual({
          kind: "compute",
          computeName: "default",
        });
      },
    );

    it("keeps colon segments in concrete prerendered URLs literal", () => {
      const info = createBuildInfo({
        prerenderedPages: [
          { routePath: "/reports/:name", htmlPath: "reports/:name/index.html" },
        ],
      });
      const manifest = new ManifestGenerator(info).generate();
      const route = manifest.routes.find((r) =>
        new RegExp(r.source).test("/reports/:name"),
      );
      expect(new RegExp(route!.source).test("/reports/:name")).toBe(true);
      expect(new RegExp(route!.source).test("/reports/other")).toBe(false);
    });

    it("serves a prerendered file matched by a named ISR rule statically", () => {
      const info = createBuildInfo({ prerenderedPaths: ["/items/42"] });
      info.nitroConfig.routeRules = { "/items/:id": { isr: 60 } };
      const manifest = new ManifestGenerator(info).generate();
      for (const requestPath of ["/items/42", "/items/42/"]) {
        const route = manifest.routes.find((r) =>
          new RegExp(r.source).test(requestPath),
        );
        expect(route?.target?.kind).toBe("static");
        expect(route?.headers?.["cache-control"]).toContain("s-maxage=60");
      }
    });
  });

  describe("SSR manifest generation", () => {
    it("should generate a valid manifest with correct route ordering", () => {
      const buildInfo = createBuildInfo({
        prerenderedPages: [
          { routePath: "/about", htmlPath: "about.html" },
          { routePath: "/404", htmlPath: "404.html" },
        ],
      });

      const generator = new ManifestGenerator(buildInfo);
      const manifest = generator.generate();

      expect(manifest.version).toBe(1);
      expect(manifest.staticAssets).toBe("static");
      expect(manifest.routes.length).toBeGreaterThanOrEqual(3);

      // Route ordering: _nuxt → prerendered → error → catch-all
      const sources = manifest.routes.map((r) => r.source);
      const nuxtIdx = sources.findIndex((s) => s.includes("_nuxt"));
      const aboutIdx = sources.findIndex((s) => s.includes("about"));
      const errorIdx = sources.findIndex((s) => s.includes("404"));
      const catchAllIdx = sources.length - 1;

      expect(nuxtIdx).toBe(0);
      expect(aboutIdx).toBeGreaterThan(nuxtIdx);
      expect(errorIdx).toBeGreaterThan(aboutIdx);
      expect(catchAllIdx).toBeGreaterThan(errorIdx);
    });

    it("should include compute entry for SSR builds", () => {
      const generator = new ManifestGenerator(createBuildInfo());
      const manifest = generator.generate();

      expect(manifest.compute).toEqual({
        default: {
          runtime: "NodeJs-24.x",
          directory: "compute/default",
          entrypoint: "index.js",
        },
      });
    });
  });

  describe("static-only manifest generation", () => {
    it("should generate manifest with no compute entries", () => {
      const buildInfo = createBuildInfo({ hasSSR: false });
      const generator = new ManifestGenerator(buildInfo);
      const manifest = generator.generate();

      expect(manifest.compute).toEqual({});
    });

    it("should use static fallback for catch-all route", () => {
      const buildInfo = createBuildInfo({ hasSSR: false });
      const generator = new ManifestGenerator(buildInfo);
      const manifest = generator.generate();

      const catchAll = manifest.routes[manifest.routes.length - 1];
      expect(catchAll.fallback).toEqual({ kind: "static" });
    });

    it("should use static fallback for prerendered pages", () => {
      const buildInfo = createBuildInfo({
        hasSSR: false,
        prerenderedPages: [{ routePath: "/about", htmlPath: "about.html" }],
      });
      const generator = new ManifestGenerator(buildInfo);
      const manifest = generator.generate();

      const aboutRoute = manifest.routes.find((r) =>
        r.source.includes("about"),
      );
      expect(aboutRoute?.fallback).toEqual({ kind: "static" });
    });
  });

  describe("_nuxt/* route", () => {
    it("should have immutable cache-control", () => {
      const generator = new ManifestGenerator(createBuildInfo());
      const manifest = generator.generate();

      const nuxtRoute = manifest.routes[0];
      expect(nuxtRoute.source).toBe("^/_nuxt(/.*)?$");
      expect(nuxtRoute.target).toEqual({
        kind: "static",
        cacheControl: "public, max-age=31536000, immutable",
      });
      expect(nuxtRoute.fallback).toEqual({ kind: "static" });
    });
  });

  describe("prerendered page routes", () => {
    it("should generate routes with compute fallback for SSR builds", () => {
      const buildInfo = createBuildInfo({
        prerenderedPages: [
          { routePath: "/about", htmlPath: "about.html" },
          { routePath: "/contact", htmlPath: "contact.html" },
        ],
      });

      const generator = new ManifestGenerator(buildInfo);
      const manifest = generator.generate();

      const aboutRoute = manifest.routes.find((r) =>
        r.source.includes("about"),
      );
      expect(aboutRoute).toBeDefined();
      expect(aboutRoute!.target).toEqual({
        kind: "static",
        cacheControl: "public, max-age=3600",
      });
      expect(aboutRoute!.fallback).toEqual({
        kind: "compute",
        computeName: "default",
      });

      const contactRoute = manifest.routes.find((r) =>
        r.source.includes("contact"),
      );
      expect(contactRoute).toBeDefined();
      expect(contactRoute!.target).toEqual({
        kind: "static",
        cacheControl: "public, max-age=3600",
      });
    });

    it("should not generate separate routes for error pages in prerendered section", () => {
      const buildInfo = createBuildInfo({
        prerenderedPages: [
          { routePath: "/about", htmlPath: "about.html" },
          { routePath: "/404", htmlPath: "404.html" },
          { routePath: "/500", htmlPath: "500.html" },
        ],
      });

      const generator = new ManifestGenerator(buildInfo);
      const manifest = generator.generate();

      // Error pages should appear in the error section, not prerendered section
      // Find routes between _nuxt and error routes
      const prerenderedRoutes = manifest.routes.filter(
        (r) =>
          r.target &&
          "cacheControl" in r.target &&
          r.target.cacheControl === "public, max-age=3600",
      );
      // Only /about should be in prerendered, not 404/500
      expect(prerenderedRoutes).toHaveLength(1);
      expect(prerenderedRoutes[0].source).toContain("about");
    });
  });

  describe("error page routes", () => {
    it("should generate 404 route with statusCode 404 and static target", () => {
      const buildInfo = createBuildInfo({
        prerenderedPages: [{ routePath: "/404", htmlPath: "404.html" }],
      });

      const generator = new ManifestGenerator(buildInfo);
      const manifest = generator.generate();

      const errorRoute = manifest.routes.find((r) => r.statusCode === 404);
      expect(errorRoute).toBeDefined();
      expect(errorRoute!.source).toBe("^/404\\.html$");
      expect(errorRoute!.target).toEqual({ kind: "static" });
      expect(errorRoute!.statusCode).toBe(404);
    });

    it("should generate 500 route with statusCode 500 and static target", () => {
      const buildInfo = createBuildInfo({
        prerenderedPages: [{ routePath: "/500", htmlPath: "500.html" }],
      });

      const generator = new ManifestGenerator(buildInfo);
      const manifest = generator.generate();

      const errorRoute = manifest.routes.find((r) => r.statusCode === 500);
      expect(errorRoute).toBeDefined();
      expect(errorRoute!.source).toBe("^/500\\.html$");
      expect(errorRoute!.target).toEqual({ kind: "static" });
      expect(errorRoute!.statusCode).toBe(500);
    });

    it("should not generate error routes when no error pages exist", () => {
      const buildInfo = createBuildInfo({ prerenderedPages: [] });
      const generator = new ManifestGenerator(buildInfo);
      const manifest = generator.generate();

      const errorRoutes = manifest.routes.filter(
        (r) => r.statusCode !== undefined,
      );
      expect(errorRoutes).toHaveLength(0);
    });

    it("should place error routes after prerendered routes and before catch-all", () => {
      const buildInfo = createBuildInfo({
        prerenderedPages: [
          { routePath: "/about", htmlPath: "about.html" },
          { routePath: "/404", htmlPath: "404.html" },
          { routePath: "/500", htmlPath: "500.html" },
        ],
      });

      const generator = new ManifestGenerator(buildInfo);
      const manifest = generator.generate();

      const sources = manifest.routes.map((r) => r.source);
      const aboutIdx = sources.findIndex((s) => s.includes("about"));
      const error404Idx = sources.findIndex((s) => s.includes("404"));
      const error500Idx = sources.findIndex((s) => s.includes("500"));
      const catchAllIdx = sources.length - 1;

      expect(error404Idx).toBeGreaterThan(aboutIdx);
      expect(error500Idx).toBeGreaterThan(aboutIdx);
      expect(catchAllIdx).toBeGreaterThan(error404Idx);
      expect(catchAllIdx).toBeGreaterThan(error500Idx);
    });
  });

  describe("catch-all route", () => {
    it("should be the last route", () => {
      const buildInfo = createBuildInfo({
        prerenderedPages: [
          { routePath: "/about", htmlPath: "about.html" },
          { routePath: "/404", htmlPath: "404.html" },
        ],
      });

      const generator = new ManifestGenerator(buildInfo);
      const manifest = generator.generate();

      const lastRoute = manifest.routes[manifest.routes.length - 1];
      expect(lastRoute.source).toBe("^(/.*)?$");
    });

    it("should have compute fallback for SSR builds", () => {
      const generator = new ManifestGenerator(
        createBuildInfo({ hasSSR: true }),
      );
      const manifest = generator.generate();

      const lastRoute = manifest.routes[manifest.routes.length - 1];
      expect(lastRoute.target).toEqual({ kind: "static" });
      expect(lastRoute.fallback).toEqual({
        kind: "compute",
        computeName: "default",
      });
    });

    it("should have static fallback for static-only builds", () => {
      const generator = new ManifestGenerator(
        createBuildInfo({ hasSSR: false }),
      );
      const manifest = generator.generate();

      const lastRoute = manifest.routes[manifest.routes.length - 1];
      expect(lastRoute.target).toEqual({ kind: "static" });
      expect(lastRoute.fallback).toEqual({ kind: "static" });
    });
  });

  describe("baseURL prepending", () => {
    it("should prepend baseURL to all routes", () => {
      const buildInfo = createBuildInfo({
        nitroConfig: {
          routeRules: {},
          baseURL: "/app",
          publicAssets: [],
          preset: "node-server",
        },
        prerenderedPages: [{ routePath: "/about", htmlPath: "about.html" }],
      });

      const generator = new ManifestGenerator(buildInfo);
      const manifest = generator.generate();

      // _nuxt route should have baseURL
      expect(manifest.routes[0].source).toBe("^/app/_nuxt(/.*)?$");

      // Prerendered route should have baseURL
      const aboutRoute = manifest.routes.find((r) =>
        r.source.includes("about"),
      );
      expect(aboutRoute!.source).toBe("^/app/about$");

      // Catch-all should have baseURL
      const lastRoute = manifest.routes[manifest.routes.length - 1];
      expect(lastRoute.source).toBe("^/app(/.*)?$");
    });

    it("should not double-prepend when baseURL is /", () => {
      const buildInfo = createBuildInfo({
        nitroConfig: {
          routeRules: {},
          baseURL: "/",
          publicAssets: [],
          preset: "node-server",
        },
      });

      const generator = new ManifestGenerator(buildInfo);
      const manifest = generator.generate();

      expect(manifest.routes[0].source).toBe("^/_nuxt(/.*)?$");
    });
  });

  describe("IPX image optimization", () => {
    it("should generate IPX route when detected", () => {
      const buildInfo = createBuildInfo({
        hasIPXImageOptimization: true,
        imageConfig: {
          provider: "ipx",
          sizes: [320, 640, 1024],
          formats: ["webp", "jpeg"],
          remotePatterns: [{ hostname: "example.com" }],
        },
      });

      const generator = new ManifestGenerator(buildInfo);
      const manifest = generator.generate();

      // IPX route should be second (after _nuxt)
      const ipxRoute = manifest.routes[1];
      expect(ipxRoute.source).toBe("^/_ipx(/.*)?$");
      expect(ipxRoute.target).toEqual({ kind: "imageOptimization" });
      expect(ipxRoute.fallback).toEqual({
        kind: "compute",
        computeName: "default",
      });
    });

    it("should generate imageSettings when IPX is detected", () => {
      const buildInfo = createBuildInfo({
        hasIPXImageOptimization: true,
        imageConfig: {
          provider: "ipx",
          sizes: [320, 640, 1024],
          formats: ["webp", "jpeg"],
          remotePatterns: [
            {
              protocol: "https",
              hostname: "example.com",
              pathname: "/images/**",
            },
          ],
        },
      });

      const generator = new ManifestGenerator(buildInfo);
      const manifest = generator.generate();

      expect(manifest.imageSettings).toBeDefined();
      expect(manifest.imageSettings!.sizes).toEqual([320, 640, 1024]);
      expect(manifest.imageSettings!.formats).toEqual(["webp", "jpeg"]);
      expect(manifest.imageSettings!.domains).toEqual([]);
      expect(manifest.imageSettings!.remotePatterns).toEqual([
        { protocol: "https", hostname: "example.com", pathname: "/images/**" },
      ]);
      expect(manifest.imageSettings!.minimumCacheTTL).toBe(60);
      expect(manifest.imageSettings!.dangerouslyAllowSVG).toBe(false);
    });

    it("should not generate imageSettings when IPX is not detected", () => {
      const generator = new ManifestGenerator(createBuildInfo());
      const manifest = generator.generate();

      expect(manifest.imageSettings).toBeUndefined();
    });

    it("should not generate IPX route when not detected", () => {
      const generator = new ManifestGenerator(createBuildInfo());
      const manifest = generator.generate();

      const ipxRoute = manifest.routes.find((r) => r.source.includes("_ipx"));
      expect(ipxRoute).toBeUndefined();
    });

    it("should place IPX route after _nuxt and before route rules", () => {
      const buildInfo = createBuildInfo({
        hasIPXImageOptimization: true,
        imageConfig: {
          provider: "ipx",
          sizes: [320],
          formats: ["webp"],
          remotePatterns: [],
        },
        nitroConfig: {
          routeRules: { "/api/**": { cors: true } },
          baseURL: "/",
          publicAssets: [],
          preset: "node-server",
        },
      });

      const generator = new ManifestGenerator(buildInfo);
      const manifest = generator.generate();

      const sources = manifest.routes.map((r) => r.source);
      expect(sources[0]).toContain("_nuxt");
      expect(sources[1]).toContain("_ipx");
      // CORS route from route rules should come after IPX
      const corsIdx = sources.findIndex((s) => s.includes("api"));
      expect(corsIdx).toBeGreaterThan(1);
    });
  });

  describe("CDN URL adjustment", () => {
    it("should adjust _nuxt route pattern when cdnURL is set", () => {
      const buildInfo = createBuildInfo({
        nitroConfig: {
          routeRules: {},
          baseURL: "/",
          publicAssets: [],
          preset: "node-server",
          cdnURL: "https://cdn.example.com",
        },
      });

      const generator = new ManifestGenerator(buildInfo);
      const manifest = generator.generate();

      const nuxtRoute = manifest.routes[0];
      expect(nuxtRoute.source).toBe(
        "^https://cdn\\.example\\.com/_nuxt(/.*)?$",
      );
    });

    it("should handle cdnURL with trailing slash", () => {
      const buildInfo = createBuildInfo({
        nitroConfig: {
          routeRules: {},
          baseURL: "/",
          publicAssets: [],
          preset: "node-server",
          cdnURL: "https://cdn.example.com/",
        },
      });

      const generator = new ManifestGenerator(buildInfo);
      const manifest = generator.generate();

      const nuxtRoute = manifest.routes[0];
      expect(nuxtRoute.source).toBe(
        "^https://cdn\\.example\\.com/_nuxt(/.*)?$",
      );
    });

    it("should use default _nuxt path when cdnURL is not set", () => {
      const generator = new ManifestGenerator(createBuildInfo());
      const manifest = generator.generate();

      const nuxtRoute = manifest.routes[0];
      expect(nuxtRoute.source).toBe("^/_nuxt(/.*)?$");
    });
  });

  describe("route-rule integration", () => {
    it("should include route-rule-derived routes between IPX and prerendered routes", () => {
      const buildInfo = createBuildInfo({
        nitroConfig: {
          routeRules: {
            "/old-page": { redirect: { to: "/new-page", statusCode: 301 } },
            "/api/**": { cors: true },
          },
          baseURL: "/",
          publicAssets: [],
          preset: "node-server",
        },
        prerenderedPages: [{ routePath: "/about", htmlPath: "about.html" }],
      });

      const generator = new ManifestGenerator(buildInfo);
      const manifest = generator.generate();

      const sources = manifest.routes.map((r) => r.source);
      const nuxtIdx = 0;
      const redirectIdx = sources.findIndex((s) => s.includes("old-page"));
      const corsIdx = sources.findIndex((s) => s.includes("api"));
      const aboutIdx = sources.findIndex((s) => s.includes("about"));

      expect(redirectIdx).toBeGreaterThan(nuxtIdx);
      expect(corsIdx).toBeGreaterThan(nuxtIdx);
      expect(aboutIdx).toBeGreaterThan(redirectIdx);
      expect(aboutIdx).toBeGreaterThan(corsIdx);
    });
  });

  describe("manifest validation", () => {
    it("should produce a manifest that validates against validateHostingManifest for SSR", () => {
      const buildInfo = createBuildInfo({
        prerenderedPages: [
          { routePath: "/about", htmlPath: "about.html" },
          { routePath: "/404", htmlPath: "404.html" },
          { routePath: "/500", htmlPath: "500.html" },
        ],
      });

      const generator = new ManifestGenerator(buildInfo);
      const manifest = generator.generate();

      // Should not throw
      expect(() => validateHostingManifest(manifest)).not.toThrow();
    });

    it("should produce a manifest that validates for static-only builds", () => {
      const buildInfo = createBuildInfo({ hasSSR: false });
      const generator = new ManifestGenerator(buildInfo);
      const manifest = generator.generate();

      expect(() => validateHostingManifest(manifest)).not.toThrow();
    });

    it("should produce a manifest that validates with IPX image settings", () => {
      const buildInfo = createBuildInfo({
        hasIPXImageOptimization: true,
        imageConfig: {
          provider: "ipx",
          sizes: [320, 640, 1024],
          formats: ["webp", "jpeg"],
          remotePatterns: [{ hostname: "example.com" }],
        },
      });

      const generator = new ManifestGenerator(buildInfo);
      const manifest = generator.generate();

      expect(() => validateHostingManifest(manifest)).not.toThrow();
    });

    it("should produce a manifest that validates with baseURL", () => {
      const buildInfo = createBuildInfo({
        nitroConfig: {
          routeRules: {},
          baseURL: "/app",
          publicAssets: [],
          preset: "node-server",
        },
        prerenderedPages: [{ routePath: "/about", htmlPath: "about.html" }],
      });

      const generator = new ManifestGenerator(buildInfo);
      const manifest = generator.generate();

      expect(() => validateHostingManifest(manifest)).not.toThrow();
    });
  });

  describe("prerendered paths under compute-first route rules", () => {
    const nitroConfig = (
      routeRules: NitroConfig["routeRules"],
    ): NitroConfig => ({
      routeRules,
      baseURL: "/",
      publicAssets: [],
      preset: "node-server",
    });

    function routeFor(
      manifest: { routes: RouteConfiguration[] },
      path: string,
    ) {
      const route = manifest.routes.find((r) =>
        new RegExp(r.source).test(path),
      );
      expect(route, `no route matches ${path}`).toBeDefined();
      return route!;
    }

    it("serves a prerendered page matched by an isr rule from static, with the rule's headers", () => {
      const manifest = new ManifestGenerator(
        createBuildInfo({
          nitroConfig: nitroConfig({ "/news": { isr: 60 } }),
          prerenderedPaths: ["/", "/news", "/news/_payload.json"],
        }),
      ).generate();

      const news = routeFor(manifest, "/news");
      expect(news.source).toBe("^/news$");
      expect(news.target).toEqual({ kind: "static" });
      expect(news.headers).toEqual({
        "cache-control": "s-maxage=60, stale-while-revalidate=31535940",
      });
      expect(news.fallback).toEqual({
        kind: "compute",
        computeName: "default",
      });

      // The exact rule is fully replaced by the file route: no second
      // `^/news$` entry pointing at the compute remains.
      expect(
        manifest.routes.filter((r) => r.source === "^/news$"),
      ).toHaveLength(1);
      expect(() => validateHostingManifest(manifest)).not.toThrow();
    });

    it("covers the payload file of a cached page the same way", () => {
      const manifest = new ManifestGenerator(
        createBuildInfo({
          nitroConfig: nitroConfig({
            "/feed": { swr: 30 },
            "/feed/_payload.json": { swr: 30 },
          }),
          prerenderedPaths: ["/feed", "/feed/_payload.json"],
        }),
      ).generate();

      const payload = routeFor(manifest, "/feed/_payload.json");
      expect(payload.target).toEqual({ kind: "static" });
      expect(payload.headers?.["cache-control"]).toBe(
        "s-maxage=30, stale-while-revalidate=31535970",
      );
    });

    it("keeps the default prerender cache-control when the rule sets none (cors)", () => {
      const manifest = new ManifestGenerator(
        createBuildInfo({
          nitroConfig: nitroConfig({ "/embed": { cors: true } }),
          prerenderedPaths: ["/embed"],
        }),
      ).generate();

      const embed = routeFor(manifest, "/embed");
      expect(embed.target).toEqual({
        kind: "static",
        cacheControl: "public, max-age=3600",
      });
      expect(embed.headers?.["Access-Control-Allow-Origin"]).toBe("*");
    });

    it("emits one file route per prerendered path under a glob rule and leaves the rest to the compute", () => {
      const manifest = new ManifestGenerator(
        createBuildInfo({
          nitroConfig: nitroConfig({ "/blog/**": { isr: 120 } }),
          prerenderedPaths: ["/", "/blog/one", "/blog/two", "/about"],
        }),
      ).generate();

      expect(routeFor(manifest, "/blog/one").target).toEqual({
        kind: "static",
      });
      expect(routeFor(manifest, "/blog/two").target).toEqual({
        kind: "static",
      });
      expect(routeFor(manifest, "/blog/three").target).toEqual({
        kind: "compute",
        computeName: "default",
      });
      expect(
        manifest.routes.some(
          (r) => r.source === "^/blog(/.*)?$" && r.target?.kind === "compute",
        ),
      ).toBe(true);
      // Prerendered paths the rule does not match get no extra route.
      const staticExact = manifest.routes.filter(
        (r) => r.source === "^/about$" || r.source === "^/$",
      );
      expect(staticExact).toHaveLength(0);
    });

    it("lets the first matching rule claim a path", () => {
      const manifest = new ManifestGenerator(
        createBuildInfo({
          nitroConfig: nitroConfig({
            "/docs/intro": { isr: 60 },
            "/docs/**": { cors: true },
          }),
          prerenderedPaths: ["/docs/intro"],
        }),
      ).generate();

      const fileRoutes = manifest.routes.filter(
        (r) => r.source === "^/docs/intro$" && r.target?.kind === "static",
      );
      expect(fileRoutes).toHaveLength(1);
      expect(fileRoutes[0].headers).toEqual({
        "cache-control": "s-maxage=60, stale-while-revalidate=31535940",
      });
    });

    it("does not touch redirect, ssr:false or headers-only rules", () => {
      const rules = {
        "/old": { redirect: { to: "/", statusCode: 301 } },
        "/spa": { ssr: false },
        "/plain": { headers: { "x-test": "1" } },
      };
      const withPaths = new ManifestGenerator(
        createBuildInfo({
          nitroConfig: nitroConfig(rules),
          prerenderedPaths: ["/old", "/spa", "/plain"],
        }),
      ).generate();
      const without = new ManifestGenerator(
        createBuildInfo({ nitroConfig: nitroConfig(rules) }),
      ).generate();

      expect(withPaths.routes).toEqual(without.routes);
    });

    it("prefixes the app base on both the rule and the file route", () => {
      const manifest = new ManifestGenerator(
        createBuildInfo({
          nitroConfig: {
            routeRules: { "/news": { isr: 60 } },
            baseURL: "/app",
            publicAssets: [],
            preset: "node-server",
          },
          prerenderedPaths: ["/news"],
        }),
      ).generate();

      const news = routeFor(manifest, "/app/news");
      expect(news.source).toBe("^/app/news$");
      expect(news.target).toEqual({ kind: "static" });
    });

    it("changes nothing when no path was prerendered", () => {
      const withEmpty = new ManifestGenerator(
        createBuildInfo({
          nitroConfig: nitroConfig({ "/news": { isr: 60 } }),
          prerenderedPaths: [],
        }),
      ).generate();
      const withoutField = new ManifestGenerator(
        createBuildInfo({ nitroConfig: nitroConfig({ "/news": { isr: 60 } }) }),
      ).generate();

      expect(withEmpty.routes).toEqual(withoutField.routes);
    });
  });

  describe("glob characters in concrete prerendered paths", () => {
    const compute = { kind: "compute", computeName: "default" };
    const prerendered = {
      kind: "static",
      cacheControl: "public, max-age=3600",
    };

    function page(routePath: string): PrerenderedPage {
      return { routePath, htmlPath: `${routePath.slice(1)}/index.html` };
    }

    function generate(
      overrides: Partial<NuxtBuildInfo>,
      routeRules: NitroConfig["routeRules"] = {},
      baseURL = "/",
    ) {
      const info = createBuildInfo(overrides);
      info.nitroConfig.routeRules = routeRules;
      info.nitroConfig.baseURL = baseURL;
      const manifest = new ManifestGenerator(info).generate();
      expect(() => validateHostingManifest(manifest)).not.toThrow();
      return manifest;
    }

    function routeFor(manifest: { routes: RouteConfiguration[] }, p: string) {
      const route = manifest.routes.find((r) => new RegExp(r.source).test(p));
      expect(route, `no route matches ${p}`).toBeDefined();
      return route!;
    }

    it.each(["/", "/app/"])(
      "matches a prerendered page with a literal * only at that path under %s",
      (baseURL) => {
        const manifest = generate(
          { prerenderedPages: [page("/stars/file*.html")] },
          {},
          baseURL,
        );
        const prefix = baseURL === "/" ? "" : "/app";
        expect(routeFor(manifest, `${prefix}/stars/file*.html`).target).toEqual(
          prerendered,
        );
        // Neighbours keep the catch-all, which sets no cache policy.
        const catchAll = manifest.routes.at(-1)!;
        for (const path of [
          "/stars/file-extra.html",
          "/stars/file.html",
          "/stars/file-anything-at-all.html",
          "/stars/control.html",
        ]) {
          expect(routeFor(manifest, prefix + path), path).toBe(catchAll);
        }
        expect(catchAll.target).toEqual({ kind: "static" });
      },
    );

    it.each([
      ["cors", { cors: true }],
      ["isr", { isr: 60 }],
      ["swr", { swr: 30 }],
    ] as const)(
      "keeps the static route under a %s rule on the prerendered path only",
      (_name, rule) => {
        for (const baseURL of ["/", "/app/"]) {
          const manifest = generate(
            {
              prerenderedPaths: [
                "/area/file*.html",
                "/area/page*",
                "/area/page*/_payload.json",
              ],
            },
            { "/area/**": rule },
            baseURL,
          );
          const prefix = baseURL === "/" ? "" : "/app";
          const ruleRoute = manifest.routes.find(
            (r) => r.source === `^${prefix}/area(/.*)?$`,
          )!;
          expect(ruleRoute.target).toEqual(compute);

          // The prerendered files, in both trailing-slash spellings.
          for (const path of [
            "/area/file*.html",
            "/area/file*.html/",
            "/area/page*",
            "/area/page*/",
            "/area/page*/_payload.json",
          ]) {
            const route = routeFor(manifest, prefix + path);
            expect(route.target.kind, path).toBe("static");
            expect(route.headers, path).toEqual(ruleRoute.headers);
          }
          // Everything else under the rule still goes to the compute.
          for (const path of [
            "/area/file-extra.html",
            "/area/file.html",
            "/area/page-two",
            "/area/page-two/",
            "/area/page-two/_payload.json",
            "/area/pages/_payload.json",
          ]) {
            expect(routeFor(manifest, prefix + path), path).toBe(ruleRoute);
          }
        }
      },
    );

    it("matches a prerendered path containing ** only at that path", () => {
      const manifest = generate(
        {
          prerenderedPages: [page("/docs/**")],
          prerenderedPaths: ["/docs/**", "/wild/**"],
        },
        { "/wild/**": { isr: 60 } },
      );
      const catchAll = manifest.routes.at(-1)!;
      expect(routeFor(manifest, "/docs/**").target).toEqual(prerendered);
      for (const path of ["/docs", "/docs/", "/docs/a", "/docs/a/b"]) {
        expect(routeFor(manifest, path), path).toBe(catchAll);
      }

      expect(routeFor(manifest, "/wild/**").target).toEqual({ kind: "static" });
      expect(routeFor(manifest, "/wild/**/").target).toEqual({
        kind: "static",
      });
      for (const path of ["/wild", "/wild/a", "/wild/a/b"]) {
        expect(routeFor(manifest, path).target, path).toEqual(compute);
      }
    });

    it("keeps the 404 and 500 routes reachable next to a prerendered * path", () => {
      const manifest = generate({
        prerenderedPages: [
          page("/*.html"),
          { routePath: "/404", htmlPath: "404.html" },
          { routePath: "/500", htmlPath: "500.html" },
        ],
      });
      expect(routeFor(manifest, "/404.html").statusCode).toBe(404);
      expect(routeFor(manifest, "/500.html").statusCode).toBe(500);
      expect(routeFor(manifest, "/*.html").target).toEqual(prerendered);
    });

    it("still reads a route-rule key as a glob", () => {
      // The rule key and the prerendered URL are the same string. The key is
      // a pattern, so the rule is kept next to the exact file route instead
      // of being collapsed into it.
      const manifest = generate(
        { prerenderedPaths: ["/stars/file*.html"] },
        { "/stars/file*.html": { isr: 60 } },
      );
      const file = routeFor(manifest, "/stars/file*.html");
      expect(file.source).toBe("^/stars/file\\*\\.html$");
      expect(file.target).toEqual({ kind: "static" });
      const rule = routeFor(manifest, "/stars/file-extra.html");
      expect(rule.source).toBe("^/stars/file[^/]*\\.html$");
      expect(rule.target).toEqual(compute);
      expect(rule.headers).toEqual(file.headers);
    });

    it.each([
      "/a.b+c(d)[e]{f}|g^h$i/:name",
      "/a.b+c(d)[e]{f}|g^h$i/:name/*x**",
    ])("keeps the other regex characters literal in %s", (path) => {
      const manifest = generate({
        prerenderedPages: [page(path)],
        prerenderedPaths: [path],
      });
      const catchAll = manifest.routes.at(-1)!;
      expect(routeFor(manifest, path).target).toEqual(prerendered);
      for (const [from, to] of [
        [".", "X"],
        ["+", "b"],
        ["(d)", "d"],
        ["[e]", "e"],
        ["{f}", "f"],
        ["|g", ""],
        ["^h", "h"],
        ["$i", "i"],
        [":name", "other"],
      ]) {
        const other = path.replace(from, to);
        expect(routeFor(manifest, other), other).toBe(catchAll);
      }
    });
  });
});
