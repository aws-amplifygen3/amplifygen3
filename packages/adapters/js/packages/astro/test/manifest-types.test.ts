import { describe, it, expect } from "vitest";
import { ManifestGenerator } from "../src/adapter/manifest_generator";
import type { AstroBuildOutput } from "../src/types/astro_types";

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

const STATIC_TARGET_ALLOWED_KEYS = new Set(["kind", "cacheControl"]);
const COMPUTE_TARGET_ALLOWED_KEYS = new Set(["kind", "computeName"]);
const REDIRECT_TARGET_ALLOWED_KEYS = new Set([
  "kind",
  "statusCode",
  "targetUri",
]);

function getAllowedKeys(kind: string): Set<string> {
  switch (kind) {
    case "static":
      return STATIC_TARGET_ALLOWED_KEYS;
    case "compute":
      return COMPUTE_TARGET_ALLOWED_KEYS;
    case "redirect":
      return REDIRECT_TARGET_ALLOWED_KEYS;
    default:
      return new Set(["kind"]);
  }
}

function assertTargetShape(target: any, label: string): void {
  expect(target.kind).toBeDefined();
  const allowed = getAllowedKeys(target.kind);
  for (const key of Object.keys(target)) {
    expect(allowed.has(key)).toBe(true);
  }
}

const SNAKE_CASE_FIELDS = [
  "static_assets",
  "cache_control",
  "compute_name",
  "status_code",
  "target_uri",
];

// --- Unit Tests ---

describe("shared types migration", () => {
  const generator = new ManifestGenerator("default");

  describe("camelCase field names", () => {
    it("should use staticAssets (not static_assets) at the top level", () => {
      const manifest = generator.generate(makeStaticBuildOutput());
      expect(manifest).toHaveProperty("staticAssets", "static");
      expect(manifest).not.toHaveProperty("static_assets");
    });

    it("should use cacheControl (not cache_control) in static route targets", () => {
      const manifest = generator.generate(
        makeStaticBuildOutput({
          "/about": { path: "/about", htmlPath: "about/index.html" },
        }),
      );
      const staticRoute = manifest.routes.find(
        (r) =>
          r.target?.kind === "static" &&
          (r.target as any).cacheControl !== undefined,
      );
      expect(staticRoute).toBeDefined();
      const target = staticRoute!.target as any;
      expect(target).toHaveProperty("cacheControl");
      expect(target).not.toHaveProperty("cache_control");
    });

    it("should use computeName (not compute_name) in compute route targets", () => {
      const manifest = generator.generate(
        makeHybridBuildOutput(
          {},
          { "/api/hello": { path: "/api/hello", entrypoint: "entry.mjs" } },
        ),
      );
      const computeRoute = manifest.routes.find(
        (r) => r.target?.kind === "compute",
      );
      expect(computeRoute).toBeDefined();
      const target = computeRoute!.target as any;
      expect(target).toHaveProperty("computeName", "default");
      expect(target).not.toHaveProperty("compute_name");
    });
  });

  describe("discriminated union route targets", () => {
    it("static targets should only have kind and optional cacheControl", () => {
      const manifest = generator.generate(
        makeStaticBuildOutput({
          "/about": { path: "/about", htmlPath: "about/index.html" },
        }),
      );
      for (const route of manifest.routes) {
        if (route.target?.kind === "static") {
          assertTargetShape(route.target, `target of ${route.source}`);
        }
        if (route.fallback?.kind === "static") {
          assertTargetShape(route.fallback, `fallback of ${route.source}`);
        }
      }
    });

    it("static targets should not have path field", () => {
      const manifest = generator.generate(
        makeStaticBuildOutput({
          "/about": { path: "/about", htmlPath: "about/index.html" },
        }),
      );
      for (const route of manifest.routes) {
        if (route.target?.kind === "static") {
          expect(route.target).not.toHaveProperty("path");
        }
      }
    });

    it("compute targets should only have kind and computeName", () => {
      const manifest = generator.generate(
        makeHybridBuildOutput(
          {},
          { "/api/data": { path: "/api/data", entrypoint: "entry.mjs" } },
        ),
      );
      for (const route of manifest.routes) {
        if (route.target?.kind === "compute") {
          assertTargetShape(route.target, `target of ${route.source}`);
        }
        if (route.fallback?.kind === "compute") {
          assertTargetShape(route.fallback, `fallback of ${route.source}`);
        }
      }
    });
  });

  describe("flat ManagedCompute entries", () => {
    it("compute entries should be flat objects with runtime, directory, entrypoint", () => {
      const manifest = generator.generate(makeHybridBuildOutput());
      const compute = manifest.compute["default"] as any;
      expect(compute).toBeDefined();
      expect(compute).toHaveProperty("runtime", "NodeJs-24.x");
      expect(compute).toHaveProperty("directory", "compute/default");
      expect(compute).toHaveProperty("entrypoint", "index.js");
    });

    it("compute entries should NOT have a Managed wrapper", () => {
      const manifest = generator.generate(makeHybridBuildOutput());
      const compute = manifest.compute["default"] as any;
      expect(compute).not.toHaveProperty("Managed");
    });
  });

  describe("no snake_case in serialized JSON", () => {
    it("serialized manifest should not contain any snake_case field names", () => {
      const manifest = generator.generate(
        makeHybridBuildOutput(
          { "/about": { path: "/about", htmlPath: "about/index.html" } },
          { "/api/data": { path: "/api/data", entrypoint: "entry.mjs" } },
        ),
      );
      const json = JSON.stringify(manifest);
      for (const field of SNAKE_CASE_FIELDS) {
        expect(json).not.toContain(`"${field}"`);
      }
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
  makeStaticBuildOutput({
    "/about": { path: "/about", htmlPath: "about/index.html" },
    "/contact": { path: "/contact", htmlPath: "contact/index.html" },
    "/pricing": { path: "/pricing", htmlPath: "pricing/index.html" },
    "/docs": { path: "/docs", htmlPath: "docs/index.html" },
  }),
];

describe("Route target shape correctness", () => {
  /**
   *
   * For any generated HostingManifest from any valid AstroBuildOutput,
   * every RouteTarget conforms to the discriminated union: StaticRouteTarget
   * contains only kind and optional cacheControl; ComputeRouteTarget contains
   * only kind and computeName; RedirectRouteTarget contains only kind,
   * statusCode, and targetUri. No target contains fields belonging to a
   * different target kind.
   */
  it("every route target should only contain fields allowed for its kind", () => {
    for (const buildOutput of representativeBuildOutputs) {
      const generator = new ManifestGenerator("default");
      const manifest = generator.generate(buildOutput);

      for (const route of manifest.routes) {
        if (route.target) {
          const allowed = getAllowedKeys(route.target.kind);
          for (const key of Object.keys(route.target)) {
            expect(allowed.has(key)).toBe(true);
          }
        }
        if (route.fallback) {
          const allowed = getAllowedKeys(route.fallback.kind);
          for (const key of Object.keys(route.fallback)) {
            expect(allowed.has(key)).toBe(true);
          }
        }
      }
    }
  });
});

describe("Flat compute entries", () => {
  /**
   *
   * For any generated HostingManifest, every entry in the compute record
   * is a flat ManagedCompute object with runtime, directory, and entrypoint
   * at the top level — not wrapped in a { Managed: { ... } } envelope.
   */
  it("every compute entry should be a flat object with runtime, directory, entrypoint", () => {
    for (const buildOutput of representativeBuildOutputs) {
      const generator = new ManifestGenerator("default");
      const manifest = generator.generate(buildOutput);

      for (const [, compute] of Object.entries(manifest.compute)) {
        const entry = compute as any;
        expect(entry).not.toHaveProperty("Managed");
        expect(entry).toHaveProperty("runtime");
        expect(entry).toHaveProperty("directory");
        expect(entry).toHaveProperty("entrypoint");
        expect(typeof entry.runtime).toBe("string");
        expect(typeof entry.directory).toBe("string");
        expect(typeof entry.entrypoint).toBe("string");
      }
    }
  });
});

describe("No snake_case in manifest JSON", () => {
  /**
   *
   * For any generated HostingManifest serialized to JSON, the output string
   * does not contain any of the snake_case field names from the old local types.
   */
  it("serialized manifest JSON should not contain any snake_case field names", () => {
    for (const buildOutput of representativeBuildOutputs) {
      const generator = new ManifestGenerator("default");
      const manifest = generator.generate(buildOutput);
      const json = JSON.stringify(manifest);

      for (const field of SNAKE_CASE_FIELDS) {
        expect(json).not.toContain(`"${field}"`);
      }
    }
  });
});
