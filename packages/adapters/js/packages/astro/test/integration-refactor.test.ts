import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import nodeFs from "node:fs";
import { CACHE_PROVIDER_FILENAME } from "../src/adapter/cache_provider_config";
import * as fs from "fs-extra";
import * as path from "path";
import * as os from "os";
import { generateManifest } from "../src/manifest-generator";
import { extractImageSettings } from "../src/image-settings";
import { amplifyAdapter } from "../src/integration";

/**
 * Tests for the build-time adapter integration.
 *
 * The integration delegates to ManifestGenerator, StaticAssetProcessor, and
 * ComputeGenerator. These tests verify that:
 * 1. The hook data → AstroBuildOutput translation is correct
 * 2. extractImageSettings works independently
 * 3. Redirect rules are properly extracted from hook route data
 * 4. Error pages are properly excluded from route maps
 * 5. The amplifyAdapter() integration returns valid hook structure
 */

// ─── extractImageSettings ──────────────────────────────────────────────────────

const realExistsSync = nodeFs.existsSync;

// On an installed Astro >= 7 the config:done hook also wires the Amplify cache
// provider, whose runtime module exists as `.ts` in the working tree and `.js`
// only after build. Resolve it the way integration-cache-provider.test.ts does.
beforeEach(() => {
  vi.spyOn(nodeFs, "existsSync").mockImplementation((candidate) =>
    String(candidate).endsWith(CACHE_PROVIDER_FILENAME)
      ? true
      : realExistsSync(candidate),
  );
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("extractImageSettings (shared module)", () => {
  it("returns undefined when no image config is present", () => {
    expect(extractImageSettings({})).toBeUndefined();
    expect(extractImageSettings({ image: undefined })).toBeUndefined();
    expect(extractImageSettings(null)).toBeUndefined();
  });

  it("returns undefined for passthrough image service", () => {
    const config = {
      image: {
        service: { entrypoint: "astro/assets/services/passthrough" },
      },
    };
    expect(extractImageSettings(config)).toBeUndefined();
  });

  it("returns undefined for noop image service", () => {
    const config = {
      image: {
        service: { entrypoint: "astro/assets/services/noop" },
      },
    };
    expect(extractImageSettings(config)).toBeUndefined();
  });

  it("returns image settings for sharp service", () => {
    const config = {
      image: {
        service: { entrypoint: "astro/assets/services/sharp" },
        domains: ["cdn.example.com"],
        remotePatterns: [{ hostname: "*.example.com" }],
      },
    };
    const result = extractImageSettings(config);
    expect(result).toBeDefined();
    expect(result!.domains).toContain("cdn.example.com");
    expect(result!.remotePatterns).toHaveLength(1);
    expect(result!.remotePatterns[0].hostname).toBe("*.example.com");
  });

  it("defaults to the widths Astro's responsive images request", () => {
    // Astro's DEFAULT_RESOLUTIONS. This used to be Next's `deviceSizes`, which
    // omits 960/1280/1668/2560/3200/4480/5120/6016 — a real deployment returned
    // `width 960 is not a valid size for this image` for those srcset entries.
    const config = {
      image: {
        service: { entrypoint: "sharp" },
      },
    };
    const result = extractImageSettings(config);
    expect(result!.sizes).toEqual([
      640, 750, 828, 960, 1080, 1280, 1668, 1920, 2048, 2560, 3200, 3840, 4480,
      5120, 6016,
    ]);
  });

  it("respects image.breakpoints, sorted and deduped", () => {
    const config = {
      image: {
        service: { entrypoint: "sharp" },
        breakpoints: [1280, 320, 640, 320],
      },
    };
    const result = extractImageSettings(config);
    expect(result!.sizes).toEqual([320, 640, 1280]);
  });

  it("ignores Next-only keys and falls back for an unusable breakpoints list", () => {
    // `deviceSizes` and `sizes` are Next config; Astro has neither, so honouring
    // them advertised an allowlist the app would never request. An empty or
    // all-invalid `breakpoints` would advertise a list that rejects every width.
    const nextKeys = extractImageSettings({
      image: {
        service: { entrypoint: "sharp" },
        deviceSizes: [100, 200],
        sizes: [300, 400],
      },
    });
    expect(nextKeys!.sizes).not.toContain(100);
    expect(nextKeys!.sizes).toContain(640);

    for (const breakpoints of [[], [0, -5, 1.5]]) {
      const result = extractImageSettings({
        image: { service: { entrypoint: "sharp" }, breakpoints },
      });
      expect(result!.sizes).toContain(640);
      expect(result!.sizes.length).toBeGreaterThan(1);
    }
  });

  it("returns correct defaults for formats, minimumCacheTTL, dangerouslyAllowSVG", () => {
    const config = {
      image: { service: { entrypoint: "sharp" } },
    };
    const result = extractImageSettings(config);
    expect(result!.formats).toEqual(["image/webp"]);
    expect(result!.minimumCacheTTL).toBe(60);
    expect(result!.dangerouslyAllowSVG).toBe(false);
  });

  it("handles string service entrypoint", () => {
    const config = {
      image: { service: "sharp" },
    };
    const result = extractImageSettings(config);
    expect(result).toBeDefined();
  });

  it("remotePatterns only include provided fields", () => {
    const config = {
      image: {
        service: { entrypoint: "sharp" },
        remotePatterns: [
          {
            protocol: "https",
            hostname: "img.example.com",
            port: "443",
            pathname: "/images/**",
          },
          { hostname: "cdn.other.com" },
        ],
      },
    };
    const result = extractImageSettings(config);
    expect(result!.remotePatterns[0]).toEqual({
      protocol: "https",
      hostname: "img.example.com",
      port: "443",
      pathname: "/images/**",
    });
    // Second pattern only has hostname
    expect(result!.remotePatterns[1]).toEqual({ hostname: "cdn.other.com" });
  });
});

// ─── Hook data → AstroBuildOutput translation (via generateManifest shim) ─────

describe("buildOutputFromHookData translation (via generateManifest shim)", () => {
  describe("route classification", () => {
    it("classifies prerendered routes as static pages", () => {
      const manifest = generateManifest({
        routes: [
          {
            pathname: "/about",
            patternRegex: /^\/about$/,
            isPrerendered: true,
            type: "page",
          },
        ],
        pages: [{ pathname: "/about" }],
        computeName: "default",
        basePath: "",
        trailingSlash: "ignore",
        hasSSR: true,
      });

      const staticRoute = manifest.routes.find(
        (r) => r.target.kind === "static" && r.source.includes("about"),
      );
      expect(staticRoute).toBeDefined();
    });

    it("classifies non-prerendered routes as SSR compute routes", () => {
      const manifest = generateManifest({
        routes: [
          {
            pathname: "/api/data",
            patternRegex: /^\/api\/data$/,
            isPrerendered: false,
            type: "endpoint",
          },
        ],
        pages: [],
        computeName: "default",
        basePath: "",
        trailingSlash: "ignore",
        hasSSR: true,
      });

      const computeRoute = manifest.routes.find(
        (r) => r.target.kind === "compute" && r.source.includes("api"),
      );
      expect(computeRoute).toBeDefined();
    });

    it("skips redirect-type routes from page/SSR maps", () => {
      const manifest = generateManifest({
        routes: [
          {
            pathname: "/old",
            patternRegex: /^\/old$/,
            isPrerendered: false,
            type: "redirect",
            redirect: "/new",
          },
        ],
        pages: [],
        computeName: "default",
        basePath: "",
        trailingSlash: "ignore",
        hasSSR: true,
      });

      // Should be a redirect, not a compute route
      const redirectRoute = manifest.routes.find(
        (r) => r.target.kind === "redirect" && r.source.includes("old"),
      );
      expect(redirectRoute).toBeDefined();

      const computeRoute = manifest.routes.find(
        (r) => r.target.kind === "compute" && r.source.includes("old"),
      );
      expect(computeRoute).toBeUndefined();
    });

    it("skips fallback-type routes entirely", () => {
      const manifest = generateManifest({
        routes: [
          {
            pathname: "/",
            patternRegex: /^\/$/,
            isPrerendered: false,
            type: "fallback",
          },
        ],
        pages: [],
        computeName: "default",
        basePath: "",
        trailingSlash: "ignore",
        hasSSR: true,
      });

      // Should only have _astro and catch-all, no explicit / compute route
      const rootComputeRoute = manifest.routes.find(
        (r) => r.target.kind === "compute" && r.source === "^/$",
      );
      expect(rootComputeRoute).toBeUndefined();
    });
  });

  describe("error page exclusion", () => {
    it("excludes /404 from static page routes", () => {
      const manifest = generateManifest({
        routes: [
          {
            pathname: "/404",
            patternRegex: /^\/404$/,
            isPrerendered: true,
            type: "page",
          },
          {
            pathname: "/about",
            patternRegex: /^\/about$/,
            isPrerendered: true,
            type: "page",
          },
        ],
        pages: [{ pathname: "/404" }, { pathname: "/about" }],
        computeName: "default",
        basePath: "",
        trailingSlash: "always",
        hasSSR: true,
      });

      // /about should be a static content route
      const aboutRoute = manifest.routes.find(
        (r) => r.target.kind === "static" && r.source.includes("about"),
      );
      expect(aboutRoute).toBeDefined();

      // /404 should NOT appear as a static content route with cache-control
      const notFoundContent = manifest.routes.find(
        (r) =>
          r.target.kind === "static" &&
          r.source.includes("404") &&
          !r.source.includes(".html") &&
          (r.target as any).cacheControl,
      );
      expect(notFoundContent).toBeUndefined();

      // But it should appear as an error page route with statusCode
      const errorRoute = manifest.routes.find((r) => r.statusCode === 404);
      expect(errorRoute).toBeDefined();
    });

    it("excludes /500 from static page routes", () => {
      const manifest = generateManifest({
        routes: [
          {
            pathname: "/500",
            patternRegex: /^\/500$/,
            isPrerendered: true,
            type: "page",
          },
        ],
        pages: [{ pathname: "/500" }],
        computeName: "default",
        basePath: "",
        trailingSlash: "ignore",
        hasSSR: true,
      });

      const errorRoute = manifest.routes.find((r) => r.statusCode === 500);
      expect(errorRoute).toBeDefined();
    });

    it("excludes /404 and /500 from SSR routes", () => {
      const manifest = generateManifest({
        routes: [
          {
            pathname: "/404",
            patternRegex: /^\/404$/,
            isPrerendered: false,
            type: "page",
          },
          {
            pathname: "/500",
            patternRegex: /^\/500$/,
            isPrerendered: false,
            type: "page",
          },
          {
            pathname: "/real",
            patternRegex: /^\/real$/,
            isPrerendered: false,
            type: "page",
          },
        ],
        pages: [{ pathname: "/404" }, { pathname: "/500" }],
        computeName: "default",
        basePath: "",
        trailingSlash: "ignore",
        hasSSR: true,
      });

      // /real should be a compute route
      const realRoute = manifest.routes.find(
        (r) => r.target.kind === "compute" && r.source.includes("real"),
      );
      expect(realRoute).toBeDefined();

      // /404 and /500 should NOT be compute routes
      const errorComputeRoutes = manifest.routes.filter(
        (r) =>
          r.target.kind === "compute" &&
          (r.source.includes("404") || r.source.includes("500")),
      );
      expect(errorComputeRoutes).toHaveLength(0);
    });
  });

  describe("/_image endpoint deduplication", () => {
    it("excludes /_image from SSR routes (handled by imageOptimization)", () => {
      const manifest = generateManifest({
        routes: [
          {
            pathname: "/_image",
            patternRegex: /^\/_image$/,
            isPrerendered: false,
            type: "endpoint",
          },
          {
            pathname: "/page",
            patternRegex: /^\/page$/,
            isPrerendered: false,
            type: "page",
          },
        ],
        pages: [],
        computeName: "default",
        basePath: "",
        trailingSlash: "ignore",
        hasSSR: true,
        imageSettings: {
          sizes: [640],
          domains: [],
          remotePatterns: [],
          formats: ["image/webp"],
          minimumCacheTTL: 60,
          dangerouslyAllowSVG: false,
        },
      });

      // Should have imageOptimization route
      const imageOpt = manifest.routes.find(
        (r) => r.target.kind === "imageOptimization",
      );
      expect(imageOpt).toBeDefined();

      // Should NOT have a compute route for /_image
      const imageCompute = manifest.routes.find(
        (r) => r.target.kind === "compute" && r.source.includes("_image"),
      );
      expect(imageCompute).toBeUndefined();

      // /page should still be a compute route
      const pageRoute = manifest.routes.find(
        (r) => r.target.kind === "compute" && r.source.includes("page"),
      );
      expect(pageRoute).toBeDefined();
    });
  });

  describe("dynamic route handling", () => {
    it("passes patternRegex for dynamic SSR routes (no pathname)", () => {
      const manifest = generateManifest({
        routes: [
          {
            // Dynamic route: no pathname, has patternRegex
            patternRegex: /^\/blog\/([^/]+)$/,
            isPrerendered: false,
            type: "page",
          },
        ],
        pages: [],
        computeName: "default",
        basePath: "",
        trailingSlash: "ignore",
        hasSSR: true,
      });

      const blogRoute = manifest.routes.find(
        (r) => r.target.kind === "compute" && r.source.includes("blog"),
      );
      expect(blogRoute).toBeDefined();
      // Pattern should contain the capture group from patternRegex
      expect(blogRoute!.source).toContain("([^/]+)");
    });

    it("does not pass patternRegex for static-pathname SSR routes", () => {
      // When a route has pathname, the shim should NOT pass patternRegex
      // so that ManifestGenerator uses convertRoutePattern with trailing slash
      const manifest = generateManifest({
        routes: [
          {
            pathname: "/dashboard",
            patternRegex: /^\/dashboard$/,
            isPrerendered: false,
            type: "page",
          },
        ],
        pages: [],
        computeName: "default",
        basePath: "",
        trailingSlash: "always",
        hasSSR: true,
      });

      const dashboardRoute = manifest.routes.find(
        (r) => r.target.kind === "compute" && r.source.includes("dashboard"),
      );
      expect(dashboardRoute).toBeDefined();

      // With trailingSlash: always, pattern should require trailing slash
      const re = new RegExp(dashboardRoute!.source);
      expect(re.test("/dashboard/")).toBe(true);
      expect(re.test("/dashboard")).toBe(false);
    });

    it("marks routes without pathname as isDynamic", () => {
      // This is tested indirectly: dynamic routes don't get slash redirects
      const manifest = generateManifest({
        routes: [
          {
            patternRegex: /^\/users\/([^/]+)$/,
            isPrerendered: false,
            type: "page",
          },
        ],
        pages: [],
        computeName: "default",
        basePath: "",
        trailingSlash: "always",
        hasSSR: true,
      });

      // No 308 redirect for dynamic routes
      const redirects = manifest.routes.filter(
        (r) =>
          r.target.kind === "redirect" &&
          (r.target as any).statusCode === 308 &&
          r.source.includes("users"),
      );
      expect(redirects).toHaveLength(0);
    });
  });

  describe("routes without identifiable path", () => {
    it("skips prerendered routes with no pathname, no route, no patternRegex", () => {
      const manifest = generateManifest({
        routes: [
          {
            isPrerendered: true,
            type: "page",
            // no pathname, no route, no patternRegex
          },
        ],
        pages: [],
        computeName: "default",
        basePath: "",
        trailingSlash: "ignore",
        hasSSR: true,
      });

      // Should only have _astro and catch-all
      expect(manifest.routes).toHaveLength(2);
    });

    it("skips SSR routes with no pathname, no route, no patternRegex", () => {
      const manifest = generateManifest({
        routes: [
          {
            isPrerendered: false,
            type: "page",
            // no pathname, no route, no patternRegex
          },
        ],
        pages: [],
        computeName: "default",
        basePath: "",
        trailingSlash: "ignore",
        hasSSR: true,
      });

      // No compute routes for unidentifiable paths
      const computeRoutes = manifest.routes.filter(
        (r) => r.target.kind === "compute" && r.source !== "^/.*$",
      );
      expect(computeRoutes).toHaveLength(0);
    });
  });

  describe("buildMode determination", () => {
    it("sets buildMode to static when hasSSR is false", () => {
      const manifest = generateManifest({
        routes: [
          {
            pathname: "/about",
            patternRegex: /^\/about$/,
            isPrerendered: true,
            type: "page",
          },
        ],
        pages: [{ pathname: "/about" }],
        computeName: "default",
        basePath: "",
        trailingSlash: "ignore",
        hasSSR: false,
      });

      // In static mode, no SSR routes should be generated
      const computeRoutes = manifest.routes.filter(
        (r) => r.target.kind === "compute",
      );
      expect(computeRoutes).toHaveLength(0);
    });

    it("sets buildMode to hybrid when hasSSR is true", () => {
      const manifest = generateManifest({
        routes: [
          {
            pathname: "/api",
            patternRegex: /^\/api$/,
            isPrerendered: false,
            type: "endpoint",
          },
        ],
        pages: [],
        computeName: "default",
        basePath: "",
        trailingSlash: "ignore",
        hasSSR: true,
      });

      const computeRoutes = manifest.routes.filter(
        (r) => r.target.kind === "compute" && r.source.includes("api"),
      );
      expect(computeRoutes).toHaveLength(1);
    });
  });
});

// ─── Redirect rule extraction ──────────────────────────────────────────────────

describe("redirect rule extraction (via generateManifest shim)", () => {
  it("extracts string redirect with default 301 status", () => {
    const manifest = generateManifest({
      routes: [
        {
          pathname: "/old",
          patternRegex: /^\/old$/,
          isPrerendered: false,
          type: "redirect",
          redirect: "/new",
        },
      ],
      pages: [],
      computeName: "default",
      basePath: "",
      trailingSlash: "ignore",
      hasSSR: true,
    });

    const redirect = manifest.routes.find(
      (r) => r.target.kind === "redirect" && r.source.includes("old"),
    );
    expect(redirect).toBeDefined();
    expect((redirect!.target as any).statusCode).toBe(301);
    expect((redirect!.target as any).targetUri).toBe("/new");
  });

  it("extracts object redirect with custom status", () => {
    const manifest = generateManifest({
      routes: [
        {
          pathname: "/moved",
          patternRegex: /^\/moved$/,
          isPrerendered: false,
          type: "redirect",
          redirect: { destination: "/target", status: 302 },
        },
      ],
      pages: [],
      computeName: "default",
      basePath: "",
      trailingSlash: "ignore",
      hasSSR: true,
    });

    const redirect = manifest.routes.find(
      (r) => r.target.kind === "redirect" && r.source.includes("moved"),
    );
    expect(redirect).toBeDefined();
    expect((redirect!.target as any).statusCode).toBe(302);
    expect((redirect!.target as any).targetUri).toBe("/target");
  });

  it("uses patternRegex.source as redirect source when available", () => {
    const manifest = generateManifest({
      routes: [
        {
          pathname: "/legacy",
          patternRegex: /^\/legacy$/,
          isPrerendered: false,
          type: "redirect",
          redirect: "/modern",
        },
      ],
      pages: [],
      computeName: "default",
      basePath: "",
      trailingSlash: "ignore",
      hasSSR: true,
    });

    const redirect = manifest.routes.find((r) => r.target.kind === "redirect");
    // The source regex from patternRegex.source gets passed through
    // the ManifestGenerator's convertRoutePatternStandalone which escapes it
    expect(redirect).toBeDefined();
    // Verify the redirect matches /legacy
    const re = new RegExp(redirect!.source);
    expect(re.test("/legacy")).toBe(true);
  });

  it("falls back to escaped pathname when no patternRegex", () => {
    const manifest = generateManifest({
      routes: [
        {
          pathname: "/old.page",
          // no patternRegex
          isPrerendered: false,
          type: "redirect",
          redirect: "/new",
        },
      ],
      pages: [],
      computeName: "default",
      basePath: "",
      trailingSlash: "ignore",
      hasSSR: true,
    });

    const redirect = manifest.routes.find((r) => r.target.kind === "redirect");
    expect(redirect).toBeDefined();
    // Dot should be escaped
    expect(redirect!.source).toContain("\\.");
  });

  it("skips redirect routes without redirect property", () => {
    const manifest = generateManifest({
      routes: [
        {
          pathname: "/broken",
          patternRegex: /^\/broken$/,
          isPrerendered: false,
          type: "redirect",
          // no redirect property
        },
      ],
      pages: [],
      computeName: "default",
      basePath: "",
      trailingSlash: "ignore",
      hasSSR: true,
    });

    const redirect = manifest.routes.find(
      (r) => r.target.kind === "redirect" && r.source.includes("broken"),
    );
    expect(redirect).toBeUndefined();
  });

  it("handles multiple redirects in correct order", () => {
    const manifest = generateManifest({
      routes: [
        {
          pathname: "/a",
          patternRegex: /^\/a$/,
          isPrerendered: false,
          type: "redirect",
          redirect: "/b",
        },
        {
          pathname: "/c",
          patternRegex: /^\/c$/,
          isPrerendered: false,
          type: "redirect",
          redirect: { destination: "/d", status: 307 },
        },
      ],
      pages: [],
      computeName: "default",
      basePath: "",
      trailingSlash: "ignore",
      hasSSR: true,
    });

    const redirects = manifest.routes.filter(
      (r) => r.target.kind === "redirect",
    );
    expect(redirects).toHaveLength(2);
  });
});

// ─── amplifyAdapter integration structure ────────────────────────────────────────

describe("amplifyAdapter integration structure", () => {
  it("returns an AstroIntegration with correct name", () => {
    const adapter = amplifyAdapter();
    expect(adapter.name).toBe("@aws-amplifygen3/adapter-astro");
  });

  it("has all required hooks", () => {
    const adapter = amplifyAdapter();
    expect(adapter.hooks).toHaveProperty("astro:config:done");
    expect(adapter.hooks).toHaveProperty("astro:build:ssr");
    expect(adapter.hooks).toHaveProperty("astro:build:done");
  });

  it("accepts custom computeName option", () => {
    const adapter = amplifyAdapter({ computeName: "my-compute" });
    expect(adapter.name).toBe("@aws-amplifygen3/adapter-astro");
    // computeName is used internally in the hooks, verified by manifest tests
  });

  it("defaults computeName to 'default'", () => {
    const adapter = amplifyAdapter();
    // Exercise the config:done hook to verify adapter is configured
    let adapterConfig: any;
    (adapter.hooks["astro:config:done"] as any)({
      config: { root: new URL("file:///tmp/") },
      setAdapter: (config: any) => {
        adapterConfig = config;
      },
    });
    expect(adapterConfig.name).toBe("@aws-amplifygen3/adapter-astro");
    expect(adapterConfig.supportedAstroFeatures.staticOutput).toBe("stable");
    expect(adapterConfig.supportedAstroFeatures.hybridOutput).toBe("stable");
    expect(adapterConfig.supportedAstroFeatures.serverOutput).toBe("stable");
    // Astro's default mode, declared in both the old and new spelling.
    expect(adapterConfig.adapterFeatures.edgeMiddleware).toBe(false);
    expect(adapterConfig.adapterFeatures.middlewareMode).toBe("classic");
    expect(adapterConfig.adapterFeatures.buildOutput).toBe("server");
  });

  it("astro:build:ssr hook captures entryPoints when available", () => {
    const adapter = amplifyAdapter();
    // This should not throw
    const ssrHook = adapter.hooks["astro:build:ssr"] as any;
    ssrHook({ entryPoints: new Map() });
    ssrHook({}); // Astro 5 doesn't provide entryPoints
  });
});

// ─── Static fallback behavior ──────────────────────────────────────────────────

describe("static fallback behavior", () => {
  it("static page routes have fallback kind: static", () => {
    const manifest = generateManifest({
      routes: [
        {
          pathname: "/about",
          patternRegex: /^\/about$/,
          isPrerendered: true,
          type: "page",
        },
      ],
      pages: [{ pathname: "/about" }],
      computeName: "default",
      basePath: "",
      trailingSlash: "ignore",
      hasSSR: true,
    });

    const aboutRoute = manifest.routes.find(
      (r) => r.target.kind === "static" && r.source.includes("about"),
    );
    expect(aboutRoute).toBeDefined();
    expect(aboutRoute!.fallback).toEqual({ kind: "static" });
  });

  it("_astro asset route has fallback kind: static", () => {
    const manifest = generateManifest({
      routes: [],
      pages: [],
      computeName: "default",
      basePath: "",
      trailingSlash: "ignore",
      hasSSR: true,
    });

    const astroRoute = manifest.routes.find((r) => r.source.includes("_astro"));
    expect(astroRoute).toBeDefined();
    expect(astroRoute!.fallback).toEqual({ kind: "static" });
  });

  it("catch-all fallback has kind: compute", () => {
    const manifest = generateManifest({
      routes: [],
      pages: [],
      computeName: "default",
      basePath: "",
      trailingSlash: "ignore",
      hasSSR: true,
    });

    const catchAll = manifest.routes[manifest.routes.length - 1];
    expect(catchAll.source).toBe("^/.*$");
    expect(catchAll.fallback).toEqual({
      kind: "compute",
      computeName: "default",
    });
  });

  it("SSR routes have fallback kind: compute", () => {
    const manifest = generateManifest({
      routes: [
        {
          pathname: "/api",
          patternRegex: /^\/api$/,
          isPrerendered: false,
          type: "endpoint",
        },
      ],
      pages: [],
      computeName: "default",
      basePath: "",
      trailingSlash: "ignore",
      hasSSR: true,
    });

    const apiRoute = manifest.routes.find(
      (r) => r.target.kind === "compute" && r.source.includes("api"),
    );
    expect(apiRoute).toBeDefined();
    expect(apiRoute!.fallback).toEqual({
      kind: "compute",
      computeName: "default",
    });
  });
});

// ─── Trailing slash behavior parity ────────────────────────────────────────────

describe("trailing slash behavior", () => {
  it("always: static route requires trailing slash", () => {
    const manifest = generateManifest({
      routes: [
        {
          pathname: "/blog",
          patternRegex: /^\/blog$/,
          isPrerendered: true,
          type: "page",
        },
      ],
      pages: [{ pathname: "/blog" }],
      computeName: "default",
      basePath: "",
      trailingSlash: "always",
      hasSSR: true,
    });

    const blogRoute = manifest.routes.find(
      (r) => r.target.kind === "static" && r.source.includes("blog"),
    );
    const re = new RegExp(blogRoute!.source);
    expect(re.test("/blog/")).toBe(true);
    expect(re.test("/blog")).toBe(false);
  });

  it("never: static route does not allow trailing slash", () => {
    const manifest = generateManifest({
      routes: [
        {
          pathname: "/blog",
          patternRegex: /^\/blog$/,
          isPrerendered: true,
          type: "page",
        },
      ],
      pages: [{ pathname: "/blog" }],
      computeName: "default",
      basePath: "",
      trailingSlash: "never",
      hasSSR: true,
    });

    const blogRoute = manifest.routes.find(
      (r) => r.target.kind === "static" && r.source.includes("blog"),
    );
    const re = new RegExp(blogRoute!.source);
    expect(re.test("/blog")).toBe(true);
    expect(re.test("/blog/")).toBe(false);
  });

  it("ignore: static route allows optional trailing slash", () => {
    const manifest = generateManifest({
      routes: [
        {
          pathname: "/blog",
          patternRegex: /^\/blog$/,
          isPrerendered: true,
          type: "page",
        },
      ],
      pages: [{ pathname: "/blog" }],
      computeName: "default",
      basePath: "",
      trailingSlash: "ignore",
      hasSSR: true,
    });

    const blogRoute = manifest.routes.find(
      (r) => r.target.kind === "static" && r.source.includes("blog"),
    );
    const re = new RegExp(blogRoute!.source);
    expect(re.test("/blog")).toBe(true);
    expect(re.test("/blog/")).toBe(true);
  });

  it("always: SSR route requires trailing slash", () => {
    const manifest = generateManifest({
      routes: [
        {
          pathname: "/app",
          patternRegex: /^\/app$/,
          isPrerendered: false,
          type: "page",
        },
      ],
      pages: [],
      computeName: "default",
      basePath: "",
      trailingSlash: "always",
      hasSSR: true,
    });

    const appRoute = manifest.routes.find(
      (r) => r.target.kind === "compute" && r.source.includes("app"),
    );
    const re = new RegExp(appRoute!.source);
    expect(re.test("/app/")).toBe(true);
    expect(re.test("/app")).toBe(false);
  });

  it("always: emits 308 redirect for static pages", () => {
    const manifest = generateManifest({
      routes: [
        {
          pathname: "/about",
          patternRegex: /^\/about$/,
          isPrerendered: true,
          type: "page",
        },
      ],
      pages: [{ pathname: "/about" }],
      computeName: "default",
      basePath: "",
      trailingSlash: "always",
      hasSSR: true,
    });

    const redirect = manifest.routes.find(
      (r) =>
        r.target.kind === "redirect" &&
        (r.target as any).statusCode === 308 &&
        r.source.includes("about"),
    );
    expect(redirect).toBeDefined();
    expect((redirect!.target as any).targetUri).toBe("/about/");
  });

  it("never: emits 308 redirect for SSR pages with trailing slash", () => {
    const manifest = generateManifest({
      routes: [
        {
          pathname: "/dashboard",
          patternRegex: /^\/dashboard$/,
          isPrerendered: false,
          type: "page",
        },
      ],
      pages: [],
      computeName: "default",
      basePath: "",
      trailingSlash: "never",
      hasSSR: true,
    });

    const redirect = manifest.routes.find(
      (r) =>
        r.target.kind === "redirect" &&
        (r.target as any).statusCode === 308 &&
        r.source.includes("dashboard"),
    );
    expect(redirect).toBeDefined();
    expect((redirect!.target as any).targetUri).toBe("/dashboard");
  });
});

// ─── Compute directory naming fix ──────────────────────────────────────────────

describe("compute directory naming (bug fix)", () => {
  it("uses computeName in manifest compute directory", () => {
    const manifest = generateManifest({
      routes: [],
      pages: [],
      computeName: "my-server",
      basePath: "",
      trailingSlash: "ignore",
      hasSSR: true,
    });

    expect(manifest.compute).toHaveProperty("my-server");
    expect((manifest.compute["my-server"] as any).directory).toBe(
      "compute/my-server",
    );
  });

  it("default computeName produces compute/default directory", () => {
    const manifest = generateManifest({
      routes: [],
      pages: [],
      computeName: "default",
      basePath: "",
      trailingSlash: "ignore",
      hasSSR: true,
    });

    expect((manifest.compute["default"] as any).directory).toBe(
      "compute/default",
    );
  });
});

// ─── Redirect double-escaping fix ──────────────────────────────────────────────

describe("redirect source regex not double-escaped", () => {
  it("patternRegex.source is used directly without re-escaping", () => {
    const manifest = generateManifest({
      routes: [
        {
          pathname: "/old-blog",
          patternRegex: /^\/old-blog$/,
          isPrerendered: false,
          type: "redirect",
          redirect: "/blog/",
        },
      ],
      pages: [],
      computeName: "default",
      basePath: "",
      trailingSlash: "ignore",
      hasSSR: true,
    });

    const redirect = manifest.routes.find(
      (r) => r.target.kind === "redirect" && r.source.includes("old-blog"),
    );
    expect(redirect).toBeDefined();
    // Should be a valid regex that matches /old-blog (not double-escaped)
    expect(redirect!.source).toBe("^/old-blog$");
    const re = new RegExp(redirect!.source);
    expect(re.test("/old-blog")).toBe(true);
    expect(re.test("/old-blogg")).toBe(false);
  });

  it("pathname with special chars is correctly escaped once", () => {
    const manifest = generateManifest({
      routes: [
        {
          pathname: "/old.page",
          isPrerendered: false,
          type: "redirect",
          redirect: "/new-page",
        },
      ],
      pages: [],
      computeName: "default",
      basePath: "",
      trailingSlash: "ignore",
      hasSSR: true,
    });

    const redirect = manifest.routes.find((r) => r.target.kind === "redirect");
    expect(redirect).toBeDefined();
    // The dot should be escaped exactly once
    const re = new RegExp(redirect!.source);
    expect(re.test("/old.page")).toBe(true);
    expect(re.test("/oldXpage")).toBe(false);
  });

  it("dynamic redirect pattern with capture groups works", () => {
    const manifest = generateManifest({
      routes: [
        {
          route: "/legacy/[...slug]",
          patternRegex: /^\/legacy\/(.*)$/,
          isPrerendered: false,
          type: "redirect",
          redirect: { destination: "/archive/[...slug]", status: 301 },
        },
      ],
      pages: [],
      computeName: "default",
      basePath: "",
      trailingSlash: "ignore",
      hasSSR: true,
    });

    const redirect = manifest.routes.find((r) => r.target.kind === "redirect");
    expect(redirect).toBeDefined();
    // Dynamic route pattern should be converted via convertRoutePattern
    const re = new RegExp(redirect!.source);
    expect(re.test("/legacy/some/path")).toBe(true);
    expect(re.test("/legacy/")).toBe(true);
    expect(re.test("/other/path")).toBe(false);
  });

  it("redirect with basePath prepends correctly", () => {
    const manifest = generateManifest({
      routes: [
        {
          pathname: "/old",
          patternRegex: /^\/old$/,
          isPrerendered: false,
          type: "redirect",
          redirect: "/new",
        },
      ],
      pages: [],
      computeName: "default",
      basePath: "/app",
      trailingSlash: "ignore",
      hasSSR: true,
    });

    const redirect = manifest.routes.find((r) => r.target.kind === "redirect");
    expect(redirect).toBeDefined();
    const re = new RegExp(redirect!.source);
    expect(re.test("/app/old")).toBe(true);
    expect(re.test("/old")).toBe(false);
  });
});
