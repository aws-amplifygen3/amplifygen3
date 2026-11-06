import { describe, it, expect } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  generateMiddlewareSection,
  ManifestGenerator,
} from "../src/adapter/manifest_generator";
import type { AstroBuildOutput } from "../src/types/astro_types";
import { assertValidRegex } from "@aws-amplifygen3/deployment-manifest/regex";

/**
 * The catch-all the middleware section emits: every path EXCEPT the hashed build
 * output and anything whose last segment looks like a file, which is a `public/`
 * asset rather than an app route. Routes that legitimately look like files are
 * matched by name, so they are unaffected.
 */
const CATCH_ALL = "^(?!/_astro/)(?!.*\\.[^/]*$).*$";

// --- Helpers ---

function createTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "astro-mw-test-"));
}

function cleanupDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}

function makeHybridBuildOutput(
  pages: Record<string, { path: string; htmlPath: string }> = {},
  ssrRoutes: Record<string, { path: string; entrypoint: string }> = {},
): AstroBuildOutput {
  const pagesRecord: AstroBuildOutput["pages"] = {};
  for (const [route, info] of Object.entries(pages)) {
    pagesRecord[route] = {
      path: info.path,
      isStatic: true,
      isDynamic: false,
      htmlPath: info.htmlPath,
    };
  }
  const ssrRecord: AstroBuildOutput["ssrRoutes"] = {};
  for (const [route, info] of Object.entries(ssrRoutes)) {
    ssrRecord[route] = {
      path: info.path,
      isDynamic: route.includes("["),
      entrypoint: info.entrypoint,
    };
  }
  return {
    buildMode: "hybrid",
    pages: pagesRecord,
    ssrRoutes: ssrRecord,
    staticAssets: [],
    clientScripts: [],
    astroVersion: "5.x",
  };
}

// --- Unit Tests ---

describe("middleware detection, bundling, and manifest", () => {
  // --- generateMiddlewareSection ---

  describe("generateMiddlewareSection", () => {
    it("should emit middleware section with correct structure when hasMiddleware=true", () => {
      const section = generateMiddlewareSection(
        true,
        undefined,
        undefined,
        "routes",
      );

      expect(section).toBeDefined();
      expect(section!.preCache).toBeDefined();
      expect(section!.preCache.computeName).toBe("middleware");
      expect(section!.preCache.includeBody).toBe(true);
      expect(section!.preCache.matcher).toHaveLength(1);
      expect(section!.preCache.matcher[0].source).toBe(CATCH_ALL);
    });

    it("should return undefined when hasMiddleware=false", () => {
      const section = generateMiddlewareSection(false);

      expect(section).toBeUndefined();
    });

    it("should have catch-all matcher that passes fancy-regex validation", () => {
      const section = generateMiddlewareSection(
        true,
        undefined,
        undefined,
        "routes",
      );

      // The catch-all ^/.*$ should pass fancy-regex validation
      expect(() =>
        assertValidRegex(section!.preCache.matcher[0].source),
      ).not.toThrow();
    });
  });

  // --- Middleware compute entry in manifest ---

  describe("middleware compute entry in manifest", () => {
    it("should add middleware compute entry when hasMiddleware=true", () => {
      const generator = new ManifestGenerator("default");
      const buildOutput = makeHybridBuildOutput();
      const manifest = generator.generate(
        buildOutput,
        [],
        [],
        [],
        "ignore",
        true,
      );

      expect(manifest.compute["middleware"]).toBeDefined();
      expect(manifest.compute["middleware"]).toEqual({
        runtime: "NodeJs-24.x",
        directory: "compute/middleware",
        entrypoint: "index.js",
      });
    });

    it("should NOT have middleware compute entry when hasMiddleware=false", () => {
      const generator = new ManifestGenerator("default");
      const buildOutput = makeHybridBuildOutput();
      const manifest = generator.generate(
        buildOutput,
        [],
        [],
        [],
        "ignore",
        false,
      );

      expect(manifest.compute["middleware"]).toBeUndefined();
    });

    it("should still have default compute entry when middleware is present", () => {
      const generator = new ManifestGenerator("default");
      const buildOutput = makeHybridBuildOutput();
      const manifest = generator.generate(
        buildOutput,
        [],
        [],
        [],
        "ignore",
        true,
      );

      expect(manifest.compute["default"]).toBeDefined();
      expect((manifest.compute["default"] as any).runtime).toBe("NodeJs-24.x");
    });

    it("should include middleware section in manifest when hasMiddleware=true", () => {
      const generator = new ManifestGenerator("default");
      const buildOutput = makeHybridBuildOutput();
      const manifest = generator.generate(
        buildOutput,
        [],
        [],
        [],
        "ignore",
        true,
      );

      expect(manifest.middleware).toBeDefined();
      expect(manifest.middleware!.preCache.computeName).toBe("middleware");
    });

    it("should omit middleware section from manifest when hasMiddleware=false", () => {
      const generator = new ManifestGenerator("default");
      const buildOutput = makeHybridBuildOutput();
      const manifest = generator.generate(
        buildOutput,
        [],
        [],
        [],
        "ignore",
        false,
      );

      expect(manifest.middleware).toBeUndefined();
    });
  });
});

// --- Property-Based Tests (migrated from fast-check to explicit cases) ---

/** Representative build outputs for middleware testing */
const middlewareBuildOutputs: AstroBuildOutput[] = [
  // Static, no pages
  {
    buildMode: "static",
    pages: {},
    ssrRoutes: {},
    staticAssets: [],
    clientScripts: [],
    astroVersion: "5.x",
  },
  // Static with pages
  {
    buildMode: "static",
    pages: {
      "/about": {
        path: "/about",
        isStatic: true,
        isDynamic: false,
        htmlPath: "about/index.html",
      },
    },
    ssrRoutes: {},
    staticAssets: [],
    clientScripts: [],
    astroVersion: "5.x",
  },
  // Hybrid, no pages
  {
    buildMode: "hybrid",
    pages: {},
    ssrRoutes: {
      "/*": { path: "/*", isDynamic: true, entrypoint: "server/entry.mjs" },
    },
    staticAssets: [],
    clientScripts: [],
    astroVersion: "5.x",
  },
  // Hybrid with pages
  {
    buildMode: "hybrid",
    pages: {
      "/about": {
        path: "/about",
        isStatic: true,
        isDynamic: false,
        htmlPath: "about/index.html",
      },
      "/contact": {
        path: "/contact",
        isStatic: true,
        isDynamic: false,
        htmlPath: "contact/index.html",
      },
    },
    ssrRoutes: {
      "/*": { path: "/*", isDynamic: true, entrypoint: "server/entry.mjs" },
    },
    staticAssets: [],
    clientScripts: [],
    astroVersion: "5.x",
  },
  // Hybrid with many pages
  {
    buildMode: "hybrid",
    pages: {
      "/about": {
        path: "/about",
        isStatic: true,
        isDynamic: false,
        htmlPath: "about/index.html",
      },
      "/contact": {
        path: "/contact",
        isStatic: true,
        isDynamic: false,
        htmlPath: "contact/index.html",
      },
      "/blog": {
        path: "/blog",
        isStatic: true,
        isDynamic: false,
        htmlPath: "blog/index.html",
      },
    },
    ssrRoutes: {
      "/*": { path: "/*", isDynamic: true, entrypoint: "server/entry.mjs" },
    },
    staticAssets: [],
    clientScripts: [],
    astroVersion: "5.x",
  },
  // Static with many pages
  {
    buildMode: "static",
    pages: {
      "/about": {
        path: "/about",
        isStatic: true,
        isDynamic: false,
        htmlPath: "about/index.html",
      },
      "/pricing": {
        path: "/pricing",
        isStatic: true,
        isDynamic: false,
        htmlPath: "pricing/index.html",
      },
    },
    ssrRoutes: {},
    staticAssets: [],
    clientScripts: [],
    astroVersion: "5.x",
  },
];

describe("Middleware manifest section", () => {
  /**
   *
   * For any build where hasMiddleware is true, the generated HostingManifest
   * SHALL contain a middleware section with preCache.computeName of "middleware",
   * preCache.includeBody of true, and at least one MatcherStatement with a
   * source regex that passes fancy-regex validation. The compute record SHALL
   * contain a "middleware" entry with runtime "NodeJs-24.x". For any build
   * where hasMiddleware is false, the middleware field SHALL be undefined.
   */
  it("middleware section present/absent based on hasMiddleware flag", () => {
    for (const buildOutput of middlewareBuildOutputs) {
      for (const hasMiddleware of [true, false]) {
        const generator = new ManifestGenerator("default");
        const manifest = generator.generate(
          buildOutput,
          [],
          [],
          [],
          "ignore",
          hasMiddleware,
          "",
          undefined,
          undefined,
          // The narrowed coverage, which is what this property describes; the default
          // is a single every-request matcher (see middleware-matchers.test.ts).
          "routes",
        );

        // `hasMiddleware` means the build produced a middleware compute, which only
        // happens in edge mode — so it holds for a static build too: that app has no
        // server of its own but did ask for request-time interception. The invariant
        // that matters is the one asserted below, that the section never names a
        // compute the manifest omits.
        const middlewareRuns = hasMiddleware;

        if (middlewareRuns) {
          // Middleware section must be present
          expect(manifest.middleware).toBeDefined();
          expect(manifest.middleware!.preCache.computeName).toBe("middleware");
          expect(manifest.middleware!.preCache.includeBody).toBe(true);

          // At least one matcher with valid regex
          expect(
            manifest.middleware!.preCache.matcher.length,
          ).toBeGreaterThanOrEqual(1);
          for (const matcher of manifest.middleware!.preCache.matcher) {
            expect(() => assertValidRegex(matcher.source)).not.toThrow();
          }

          // Catch-all matcher present for global middleware
          const hasCatchAll = manifest.middleware!.preCache.matcher.some(
            (m) => m.source === CATCH_ALL,
          );
          expect(hasCatchAll).toBe(true);

          // Middleware compute entry present
          expect(manifest.compute["middleware"]).toBeDefined();
          expect((manifest.compute["middleware"] as any).runtime).toBe(
            "NodeJs-24.x",
          );
          expect((manifest.compute["middleware"] as any).directory).toBe(
            "compute/middleware",
          );
          expect((manifest.compute["middleware"] as any).entrypoint).toBe(
            "index.js",
          );
        } else {
          // Middleware section must be absent
          expect(manifest.middleware).toBeUndefined();

          // No middleware compute entry
          expect(manifest.compute["middleware"]).toBeUndefined();
        }
      }
    }
  });
});
