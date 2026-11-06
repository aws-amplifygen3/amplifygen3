import { describe, it, expect } from "vitest";
import {
  ManifestGenerator,
  validateRouteRegex,
  validateCacheControl,
} from "../src/adapter/manifest_generator";
import { validateHostingManifest } from "@aws-amplifygen3/deployment-manifest";
import type { AstroBuildOutput } from "../src/types/astro_types";
import type { HostingManifest } from "@aws-amplifygen3/deployment-manifest";

// --- Helpers ---

function makeStaticBuildOutput(
  pages: Record<string, { path: string; htmlPath: string }> = {},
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
  return {
    buildMode: "static",
    pages: pagesRecord,
    ssrRoutes: {},
    staticAssets: [],
    clientScripts: [],
    astroVersion: "4.0.0",
  };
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
    astroVersion: "4.0.0",
  };
}

// --- Unit Tests: validateHostingManifest error propagation ---

describe("validation", () => {
  describe("validateHostingManifest error propagation stops the build", () => {
    it("should throw when manifest is invalid (missing required fields)", () => {
      const invalidManifest = {
        version: 1,
        routes: [],
        // missing compute and staticAssets
      } as unknown as HostingManifest;

      expect(() => validateHostingManifest(invalidManifest)).toThrow();
    });

    it("should not throw for a valid manifest from ManifestGenerator", () => {
      const generator = new ManifestGenerator("default");
      const manifest = generator.generate(makeStaticBuildOutput());

      expect(() => validateHostingManifest(manifest)).not.toThrow();
    });
  });

  // --- Unit Tests: validateRouteRegex ---

  describe("validateRouteRegex", () => {
    it("should accept valid regex patterns", () => {
      expect(() => validateRouteRegex("^/_astro/.*$")).not.toThrow();
      expect(() => validateRouteRegex("^/about$")).not.toThrow();
      expect(() => validateRouteRegex("^/blog/([^/]+)$")).not.toThrow();
      expect(() => validateRouteRegex("^/.*$")).not.toThrow();
    });

    it("should reject known-bad patterns with descriptive error", () => {
      // Unbalanced parenthesis
      expect(() => validateRouteRegex("^/blog/(($")).toThrow(
        /Regex pattern rejected by Amplify's fancy-regex engine/,
      );
    });

    it("should include the rejected pattern in the error message", () => {
      const badPattern = "^/blog/(($";
      try {
        validateRouteRegex(badPattern);
        expect.fail("Should have thrown");
      } catch (err) {
        expect((err as Error).message).toContain(badPattern);
      }
    });
  });

  // --- Unit Tests: validateCacheControl ---

  describe("validateCacheControl", () => {
    it("should accept valid directives: public, max-age=3600, immutable", () => {
      expect(() =>
        validateCacheControl("public, max-age=3600, immutable", "^/test$"),
      ).not.toThrow();
    });

    it("should accept single valid directives", () => {
      expect(() => validateCacheControl("public", "^/test$")).not.toThrow();
      expect(() => validateCacheControl("private", "^/test$")).not.toThrow();
      expect(() => validateCacheControl("no-cache", "^/test$")).not.toThrow();
      expect(() => validateCacheControl("no-store", "^/test$")).not.toThrow();
      expect(() =>
        validateCacheControl("must-revalidate", "^/test$"),
      ).not.toThrow();
      expect(() => validateCacheControl("immutable", "^/test$")).not.toThrow();
      expect(() => validateCacheControl("max-age=0", "^/test$")).not.toThrow();
      expect(() =>
        validateCacheControl("s-maxage=3600", "^/test$"),
      ).not.toThrow();
      expect(() =>
        validateCacheControl("stale-while-revalidate=60", "^/test$"),
      ).not.toThrow();
    });

    it("should accept the standard immutable static asset cache-control", () => {
      expect(() =>
        validateCacheControl(
          "public, max-age=31536000, immutable",
          "^/_astro/.*$",
        ),
      ).not.toThrow();
    });

    it("should reject invalid directives: max-age=abc", () => {
      expect(() => validateCacheControl("max-age=abc", "^/test$")).toThrow(
        /Invalid cache-control directive "max-age=abc"/,
      );
    });

    it("should reject unknown directives: unknown-directive", () => {
      expect(() =>
        validateCacheControl("unknown-directive", "^/test$"),
      ).toThrow(/Invalid cache-control directive "unknown-directive"/);
    });

    it("should reject empty values", () => {
      expect(() => validateCacheControl("", "^/test$")).toThrow(
        /Empty cache-control value/,
      );
    });

    it("should reject blank/whitespace-only values", () => {
      expect(() => validateCacheControl("   ", "^/test$")).toThrow(
        /Empty cache-control value/,
      );
    });

    it("should include the route source in the error message", () => {
      const routeSource = "^/my-route$";
      try {
        validateCacheControl("bad-directive", routeSource);
        expect.fail("Should have thrown");
      } catch (err) {
        expect((err as Error).message).toContain(routeSource);
      }
    });

    it("should include the invalid directive in the error message", () => {
      try {
        validateCacheControl("public, bad-value, max-age=100", "^/test$");
        expect.fail("Should have thrown");
      } catch (err) {
        expect((err as Error).message).toContain("bad-value");
      }
    });

    it("should reject mixed valid and invalid directives", () => {
      expect(() =>
        validateCacheControl("public, max-age=abc", "^/test$"),
      ).toThrow(/Invalid cache-control directive/);
    });
  });
});

// --- Property-Based Tests (migrated from fast-check to explicit cases) ---

/** Representative build outputs covering static, hybrid, with/without SSR */
const representativeBuildOutputs: AstroBuildOutput[] = [
  makeStaticBuildOutput(),
  makeStaticBuildOutput({
    "/about": { path: "/about", htmlPath: "about/index.html" },
  }),
  makeStaticBuildOutput({
    "/about": { path: "/about", htmlPath: "about/index.html" },
    "/contact": { path: "/contact", htmlPath: "contact/index.html" },
    "/blog": { path: "/blog", htmlPath: "blog/index.html" },
  }),
  makeHybridBuildOutput(),
  makeHybridBuildOutput(
    { "/about": { path: "/about", htmlPath: "about/index.html" } },
    { "/api/hello": { path: "/api/hello", entrypoint: "entry.mjs" } },
  ),
  makeHybridBuildOutput(
    {
      "/about": { path: "/about", htmlPath: "about/index.html" },
      "/pricing": { path: "/pricing", htmlPath: "pricing/index.html" },
      "/docs": { path: "/docs", htmlPath: "docs/index.html" },
    },
    {
      "/api/hello": { path: "/api/hello", entrypoint: "entry.mjs" },
      "/api/users": { path: "/api/users", entrypoint: "entry.mjs" },
      "/dashboard": { path: "/dashboard", entrypoint: "entry.mjs" },
    },
  ),
  makeHybridBuildOutput(
    {},
    { "/api/data": { path: "/api/data", entrypoint: "entry.mjs" } },
  ),
];

describe("Generated manifest passes all validations", () => {
  /**
   *
   * For any valid AstroBuildOutput (static or hybrid mode), the generated
   * HostingManifest passes validateHostingManifest() and every source field
   * in every RouteConfiguration passes validate_regex.
   */
  it("generated manifest should pass validateHostingManifest and all route regexes should be valid", () => {
    for (const buildOutput of representativeBuildOutputs) {
      const generator = new ManifestGenerator("default");
      const manifest = generator.generate(buildOutput);

      const {
        validateHostingManifest,
      } = require("@aws-amplifygen3/deployment-manifest");
      expect(() => validateHostingManifest(manifest)).not.toThrow();

      for (const route of manifest.routes) {
        expect(() => validateRouteRegex(route.source)).not.toThrow();
      }
    }
  });
});

const validCacheControlValues = [
  "public",
  "private",
  "no-cache",
  "no-store",
  "must-revalidate",
  "immutable",
  "max-age=0",
  "max-age=3600",
  "max-age=31536000",
  "max-age=999999",
  "s-maxage=60",
  "s-maxage=999999",
  "stale-while-revalidate=120",
  "public, max-age=3600",
  "public, max-age=31536000, immutable",
  "private, no-cache, must-revalidate",
  "no-store, max-age=0",
  "public, s-maxage=3600, stale-while-revalidate=60",
];

const invalidCacheControlDirectives = [
  "max-age=abc",
  "unknown-directive",
  "pubic",
  "no_cache",
  "max-age",
  "s-maxage=",
  "stale-while-revalidate=abc",
  "proxy-revalidate",
  "no-transform",
];

describe("Cache-control validation", () => {
  /**
   *
   * For any string composed of valid Cache-Control directives,
   * validateCacheControl accepts without throwing. For any string
   * containing an invalid directive, validateCacheControl throws.
   */
  it("should accept any combination of valid cache-control directives", () => {
    for (const value of validCacheControlValues) {
      expect(() => validateCacheControl(value, "^/test$")).not.toThrow();
    }
  });

  it("should reject any invalid cache-control directive", () => {
    for (const invalidDirective of invalidCacheControlDirectives) {
      expect(() => validateCacheControl(invalidDirective, "^/test$")).toThrow(
        /Invalid cache-control directive/,
      );
    }
  });
});
