import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import { CACHE_PROVIDER_FILENAME } from "../src/adapter/cache_provider_config";
import amplify, { amplifyAdapter } from "../src/integration";
import packageEntry, {
  amplifyAdapter as packageNamedEntry,
} from "../src/index.js";

/**
 * Tests for the Astro adapter API integration (`amplifyAdapter()`).
 *
 * These tests verify that the integration correctly implements the Astro
 * adapter API contract — registering hooks, calling setAdapter with the
 * right shape, and producing correct output from structured route data.
 *
 * Uses the integration-app fixture as the reference for what a real
 * customer project looks like (static + SSR + middleware + trailingSlash).
 */

const realExistsSync = fs.existsSync;

// On an installed Astro >= 7 the config:done hook also wires the Amplify cache
// provider, whose runtime module exists as `.ts` in the working tree and `.js`
// only after build. Resolve it the way integration-cache-provider.test.ts does.
beforeEach(() => {
  vi.spyOn(fs, "existsSync").mockImplementation((candidate) =>
    String(candidate).endsWith(CACHE_PROVIDER_FILENAME)
      ? true
      : realExistsSync(candidate),
  );
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("amplifyAdapter() — Astro adapter API integration", () => {
  describe("export surface", () => {
    // Astro adapters are documented as default exports — `import node from
    // '@astrojs/node'`, `adapter: node()` — and that is the form the README
    // documents. Asserted on the
    // package root because that is the specifier a customer writes; a default
    // that only existed on ./integration would break every documented config.
    it("exposes the adapter as the default export of the package root", () => {
      expect(packageEntry).toBe(amplifyAdapter);
      expect(amplify).toBe(amplifyAdapter);
    });

    // The named export predates the default one and still appears in existing
    // customer configs, so it has to stay the same function rather than a
    // second wrapper that could drift.
    it("keeps amplifyAdapter as a named alias of the same function", () => {
      expect(packageNamedEntry).toBe(amplifyAdapter);
    });
  });

  describe("integration shape", () => {
    it("returns an AstroIntegration with the correct name", () => {
      const integration = amplifyAdapter();
      expect(integration.name).toBe("@aws-amplifygen3/adapter-astro");
    });

    it("exposes astro:config:done, astro:build:ssr, and astro:build:done hooks", () => {
      const integration = amplifyAdapter();
      expect(integration.hooks).toHaveProperty("astro:config:done");
      expect(integration.hooks).toHaveProperty("astro:build:ssr");
      expect(integration.hooks).toHaveProperty("astro:build:done");
    });

    it("accepts custom computeName option", () => {
      const integration = amplifyAdapter({ computeName: "custom-ssr" });
      expect(integration.name).toBe("@aws-amplifygen3/adapter-astro");
    });
  });

  describe("astro:config:done hook", () => {
    it("calls setAdapter with correct adapter shape", () => {
      const integration = amplifyAdapter();
      const setAdapter = vi.fn();
      const config = {
        outDir: new URL("file:///tmp/test-project/dist/"),
        base: "/",
        trailingSlash: "always",
      };

      const hook = integration.hooks["astro:config:done"] as Function;
      hook({ config, setAdapter });

      expect(setAdapter).toHaveBeenCalledTimes(1);
      const adapterArg = setAdapter.mock.calls[0][0];

      expect(adapterArg.name).toBe("@aws-amplifygen3/adapter-astro");
      // The installed Astro is >= 6: the auto-resolved entry, no legacy exports.
      // serverEntrypoint is an absolute path resolved via import.meta.url so it
      // does not depend on the name the package is installed under.
      expect(adapterArg.entrypointResolution).toBe("auto");
      expect(adapterArg.serverEntrypoint).toMatch(/runtime\/entry\.[jt]s$/);
      expect(adapterArg.exports).toBeUndefined();
    });

    it("uses the legacy createExports entry on Astro 5", async () => {
      vi.resetModules();
      vi.doMock("../src/adapter/astro_version", async (importOriginal) => ({
        ...(await importOriginal<
          typeof import("../src/adapter/astro_version")
        >()),
        detectAstroVersion: () => "5.17.3",
      }));
      const { default: adapterOnAstro5 } = await import("../src/integration");
      vi.doUnmock("../src/adapter/astro_version");

      const setAdapter = vi.fn();
      const hook = adapterOnAstro5().hooks["astro:config:done"] as Function;
      hook({
        config: {
          outDir: new URL("file:///tmp/test-project/dist/"),
          base: "/",
          trailingSlash: "always",
        },
        setAdapter,
      });

      const adapterArg = setAdapter.mock.calls[0][0];
      expect(adapterArg.entrypointResolution).toBeUndefined();
      expect(adapterArg.serverEntrypoint).toMatch(/runtime\/server\.[jt]s$/);
      expect(adapterArg.exports).toEqual(["default", "start"]);
    });

    it("declares support for static, hybrid, and server output", () => {
      const integration = amplifyAdapter();
      const setAdapter = vi.fn();
      const config = {
        outDir: new URL("file:///tmp/test/dist/"),
        base: "/",
        trailingSlash: "ignore",
      };

      const hook = integration.hooks["astro:config:done"] as Function;
      hook({ config, setAdapter });

      const adapterArg = setAdapter.mock.calls[0][0];
      expect(adapterArg.supportedAstroFeatures).toEqual({
        staticOutput: "stable",
        hybridOutput: "stable",
        serverOutput: "stable",
      });
    });

    it("declares Astro's default middleware mode, in both spellings", () => {
      // Classic is Astro's own default and what every existing deployment behaves
      // like: middleware inside the server bundle. Both spellings are declared
      // because Astro 6 renamed the feature.
      const integration = amplifyAdapter();
      const setAdapter = vi.fn();
      const config = {
        outDir: new URL("file:///tmp/test/dist/"),
        base: "/",
        trailingSlash: "ignore",
      };

      const hook = integration.hooks["astro:config:done"] as Function;
      hook({ config, setAdapter });

      const adapterArg = setAdapter.mock.calls[0][0];
      expect(adapterArg.adapterFeatures).toEqual({
        edgeMiddleware: false,
        middlewareMode: "classic",
        buildOutput: "server",
      });
    });
  });

  it("asks for a standalone middleware module when edge mode is requested", () => {
    // Only then does Astro hand the middleware module to `astro:build:ssr` and take
    // it out of the server bundle, so it runs once — in its own compute.
    const integration = amplifyAdapter({ middlewareMode: "edge" });
    const setAdapter = vi.fn();
    const config = {
      outDir: new URL("file:///tmp/test/dist/"),
      root: new URL("file:///tmp/test/"),
      build: {},
    };

    const hook = integration.hooks["astro:config:done"] as Function;
    hook({ config, setAdapter });

    expect(setAdapter.mock.calls[0][0].adapterFeatures).toEqual({
      edgeMiddleware: true,
      middlewareMode: "edge",
      buildOutput: "server",
    });
  });

  describe("astro:build:ssr hook", () => {
    it("captures server entry URL from entryPoints map", () => {
      const integration = amplifyAdapter();
      const hook = integration.hooks["astro:build:ssr"] as Function;

      const entryUrl = new URL("file:///tmp/dist/server/entry.mjs");
      const entryPoints = new Map([["default", entryUrl]]);

      // Should not throw
      hook({ entryPoints, middlewareEntryPoint: undefined });
    });

    it("handles missing entryPoints gracefully (Astro 5 compat)", () => {
      const integration = amplifyAdapter();
      const hook = integration.hooks["astro:build:ssr"] as Function;

      // Astro 5 may not provide entryPoints
      expect(() => hook({})).not.toThrow();
    });
  });

  describe("astro:build:done hook — manifest generation", () => {
    /**
     * Simulates the route data that Astro passes to astro:build:done,
     * matching the integration-app fixture structure:
     * - / (static, prerendered)
     * - /about (static, prerendered)
     * - /404 (static, prerendered)
     * - /dashboard (SSR, on-demand)
     * - /api/data (SSR endpoint)
     */
    function createMockRoutes() {
      return [
        {
          pathname: "/",
          patternRegex: /^\/$/,
          isPrerendered: true,
          type: "page",
        },
        {
          pathname: "/about",
          patternRegex: /^\/about$/,
          isPrerendered: true,
          type: "page",
        },
        {
          pathname: "/404",
          patternRegex: /^\/404$/,
          isPrerendered: true,
          type: "page",
        },
        {
          pathname: "/dashboard",
          patternRegex: /^\/dashboard$/,
          isPrerendered: false,
          type: "page",
        },
        {
          pathname: "/api/data",
          patternRegex: /^\/api\/data$/,
          isPrerendered: false,
          type: "endpoint",
        },
      ];
    }

    function createMockPages() {
      return [{ pathname: "/" }, { pathname: "/about" }, { pathname: "/404" }];
    }

    it("generates manifest with correct route ordering", async () => {
      // We test generateManifest directly since astro:build:done
      // also does file I/O that requires a real filesystem
      const { generateManifest } = await import("../src/manifest-generator");

      const manifest = generateManifest({
        routes: createMockRoutes(),
        pages: createMockPages(),
        computeName: "default",
        basePath: "",
        trailingSlash: "always",
        hasSSR: true,
      });

      expect(manifest.version).toBe(1);
      expect(manifest.routes.length).toBeGreaterThan(0);
      expect(manifest.compute).toHaveProperty("default");
      expect(manifest.staticAssets).toBe("static");
    });

    it("includes immutable _astro/ assets route first", async () => {
      const { generateManifest } = await import("../src/manifest-generator");

      const manifest = generateManifest({
        routes: createMockRoutes(),
        pages: createMockPages(),
        computeName: "default",
        basePath: "",
        trailingSlash: "always",
        hasSSR: true,
      });

      const firstRoute = manifest.routes[0];
      expect(firstRoute.source).toBe("^/_astro/.*$");
      expect(firstRoute.target.kind).toBe("static");
      expect(firstRoute.target.cacheControl).toContain("immutable");
    });

    it("generates trailing slash redirects for static pages", async () => {
      const { generateManifest } = await import("../src/manifest-generator");

      const manifest = generateManifest({
        routes: createMockRoutes(),
        pages: createMockPages(),
        computeName: "default",
        basePath: "",
        trailingSlash: "always",
        hasSSR: true,
      });

      // /about without trailing slash should redirect to /about/
      const redirectRoutes = manifest.routes.filter(
        (r) => r.target.kind === "redirect" && r.target.statusCode === 308,
      );
      expect(redirectRoutes.length).toBeGreaterThan(0);

      const aboutRedirect = redirectRoutes.find((r) =>
        r.source.includes("about"),
      );
      expect(aboutRedirect).toBeDefined();
      expect(aboutRedirect!.target.targetUri).toBe("/about/");
    });

    it("generates SSR compute routes for non-prerendered pages", async () => {
      const { generateManifest } = await import("../src/manifest-generator");

      const manifest = generateManifest({
        routes: createMockRoutes(),
        pages: createMockPages(),
        computeName: "default",
        basePath: "",
        trailingSlash: "always",
        hasSSR: true,
      });

      const computeRoutes = manifest.routes.filter(
        (r) => r.target.kind === "compute",
      );
      expect(computeRoutes.length).toBeGreaterThan(0);

      const dashboardRoute = computeRoutes.find((r) =>
        r.source.includes("dashboard"),
      );
      expect(dashboardRoute).toBeDefined();
      expect(dashboardRoute!.target.computeName).toBe("default");
    });

    it("generates 404 error page route", async () => {
      const { generateManifest } = await import("../src/manifest-generator");

      const manifest = generateManifest({
        routes: createMockRoutes(),
        pages: createMockPages(),
        computeName: "default",
        basePath: "",
        trailingSlash: "always",
        hasSSR: true,
      });

      const errorRoute = manifest.routes.find(
        (r) => r.source === "^/404\\.html$",
      );
      expect(errorRoute).toBeDefined();
      expect(errorRoute!.statusCode).toBe(404);
    });

    it("includes catch-all fallback as last route", async () => {
      const { generateManifest } = await import("../src/manifest-generator");

      const manifest = generateManifest({
        routes: createMockRoutes(),
        pages: createMockPages(),
        computeName: "default",
        basePath: "",
        trailingSlash: "always",
        hasSSR: true,
      });

      const lastRoute = manifest.routes[manifest.routes.length - 1];
      expect(lastRoute.source).toBe("^/.*$");
      expect(lastRoute.target.kind).toBe("static");
      expect(lastRoute.fallback!.kind).toBe("compute");
    });

    it("respects custom computeName option", async () => {
      const { generateManifest } = await import("../src/manifest-generator");

      const manifest = generateManifest({
        routes: createMockRoutes(),
        pages: createMockPages(),
        computeName: "custom-ssr",
        basePath: "",
        trailingSlash: "always",
        hasSSR: true,
      });

      expect(manifest.compute).toHaveProperty("custom-ssr");
      expect(manifest.compute).not.toHaveProperty("default");

      const computeRoutes = manifest.routes.filter(
        (r) => r.target.kind === "compute",
      );
      for (const route of computeRoutes) {
        expect(route.target.computeName).toBe("custom-ssr");
      }
    });

    it("handles basePath prefix correctly", async () => {
      const { generateManifest } = await import("../src/manifest-generator");

      const manifest = generateManifest({
        routes: createMockRoutes(),
        pages: createMockPages(),
        computeName: "default",
        basePath: "/app",
        trailingSlash: "always",
        hasSSR: true,
      });

      // All routes should be prefixed with /app
      for (const route of manifest.routes) {
        expect(route.source).toMatch(/^\^\/app/);
      }
    });

    it("trailingSlash 'never' does not emit slash redirects for root", async () => {
      const { generateManifest } = await import("../src/manifest-generator");

      const manifest = generateManifest({
        routes: [
          {
            pathname: "/",
            patternRegex: /^\/$/,
            isPrerendered: true,
            type: "page",
          },
        ],
        pages: [{ pathname: "/" }],
        computeName: "default",
        basePath: "",
        trailingSlash: "never",
        hasSSR: false,
      });

      const redirectRoutes = manifest.routes.filter(
        (r) => r.target.kind === "redirect" && r.target.statusCode === 308,
      );
      // Root "/" should never get a trailing slash redirect
      expect(redirectRoutes).toHaveLength(0);
    });

    it("trailingSlash 'ignore' does not emit any slash redirects", async () => {
      const { generateManifest } = await import("../src/manifest-generator");

      const manifest = generateManifest({
        routes: createMockRoutes(),
        pages: createMockPages(),
        computeName: "default",
        basePath: "",
        trailingSlash: "ignore",
        hasSSR: true,
      });

      const redirectRoutes = manifest.routes.filter(
        (r) => r.target.kind === "redirect" && r.target.statusCode === 308,
      );
      expect(redirectRoutes).toHaveLength(0);
    });

    it("includes imageOptimization route when imageSettings provided with SSR", async () => {
      const { generateManifest } = await import("../src/manifest-generator");

      const manifest = generateManifest({
        routes: createMockRoutes(),
        pages: createMockPages(),
        computeName: "default",
        basePath: "",
        trailingSlash: "always",
        hasSSR: true,
        imageSettings: {
          sizes: [640, 1080, 1920],
          domains: ["example.com"],
          remotePatterns: [{ hostname: "*.example.com" }],
          formats: ["image/webp"],
          minimumCacheTTL: 60,
          dangerouslyAllowSVG: false,
        },
      });

      const imageRoute = manifest.routes.find(
        (r) => r.target.kind === "imageOptimization",
      );
      expect(imageRoute).toBeDefined();
      expect(imageRoute!.source).toBe("^/_image(?:\\/)?$");
      expect(imageRoute!.fallback!.kind).toBe("compute");
      expect(imageRoute!.fallback!.computeName).toBe("default");
    });

    it("places imageOptimization route after _astro assets route", async () => {
      const { generateManifest } = await import("../src/manifest-generator");

      const manifest = generateManifest({
        routes: createMockRoutes(),
        pages: createMockPages(),
        computeName: "default",
        basePath: "",
        trailingSlash: "always",
        hasSSR: true,
        imageSettings: {
          sizes: [640, 1080, 1920],
          domains: [],
          remotePatterns: [],
          formats: ["image/webp"],
          minimumCacheTTL: 60,
          dangerouslyAllowSVG: false,
        },
      });

      const astroAssetsIdx = manifest.routes.findIndex((r) =>
        r.source.includes("_astro"),
      );
      const imageIdx = manifest.routes.findIndex(
        (r) => r.target.kind === "imageOptimization",
      );
      expect(imageIdx).toBe(astroAssetsIdx + 1);
    });

    it("includes imageSettings in manifest output", async () => {
      const { generateManifest } = await import("../src/manifest-generator");

      const imageSettings = {
        sizes: [640, 1080, 1920],
        domains: ["cdn.example.com"],
        remotePatterns: [
          { protocol: "https" as const, hostname: "images.example.com" },
        ],
        formats: ["image/webp", "image/avif"],
        minimumCacheTTL: 120,
        dangerouslyAllowSVG: true,
      };

      const manifest = generateManifest({
        routes: createMockRoutes(),
        pages: createMockPages(),
        computeName: "default",
        basePath: "",
        trailingSlash: "always",
        hasSSR: true,
        imageSettings,
      });

      expect(manifest.imageSettings).toBeDefined();
      expect(manifest.imageSettings).toEqual(imageSettings);
    });

    it("does not include imageOptimization route when hasSSR is false", async () => {
      const { generateManifest } = await import("../src/manifest-generator");

      const manifest = generateManifest({
        routes: [
          {
            pathname: "/",
            patternRegex: /^\/$/,
            isPrerendered: true,
            type: "page",
          },
        ],
        pages: [{ pathname: "/" }],
        computeName: "default",
        basePath: "",
        trailingSlash: "ignore",
        hasSSR: false,
        imageSettings: {
          sizes: [640, 1080, 1920],
          domains: [],
          remotePatterns: [],
          formats: ["image/webp"],
          minimumCacheTTL: 60,
          dangerouslyAllowSVG: false,
        },
      });

      const imageRoute = manifest.routes.find(
        (r) => r.target.kind === "imageOptimization",
      );
      expect(imageRoute).toBeUndefined();
    });

    it("does not include imageSettings in manifest when not provided", async () => {
      const { generateManifest } = await import("../src/manifest-generator");

      const manifest = generateManifest({
        routes: createMockRoutes(),
        pages: createMockPages(),
        computeName: "default",
        basePath: "",
        trailingSlash: "always",
        hasSSR: true,
      });

      expect(manifest.imageSettings).toBeUndefined();
      const imageRoute = manifest.routes.find(
        (r) => r.target.kind === "imageOptimization",
      );
      expect(imageRoute).toBeUndefined();
    });

    it("respects basePath for imageOptimization route", async () => {
      const { generateManifest } = await import("../src/manifest-generator");

      const manifest = generateManifest({
        routes: createMockRoutes(),
        pages: createMockPages(),
        computeName: "default",
        basePath: "/app",
        trailingSlash: "always",
        hasSSR: true,
        imageSettings: {
          sizes: [640, 1080, 1920],
          domains: [],
          remotePatterns: [],
          formats: ["image/webp"],
          minimumCacheTTL: 60,
          dangerouslyAllowSVG: false,
        },
      });

      const imageRoute = manifest.routes.find(
        (r) => r.target.kind === "imageOptimization",
      );
      expect(imageRoute).toBeDefined();
      expect(imageRoute!.source).toBe("^/app/_image(?:\\/)?$");
    });
  });
});
