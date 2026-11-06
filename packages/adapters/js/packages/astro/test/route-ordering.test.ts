import { describe, it, expect } from "vitest";
import { ManifestGenerator } from "../src/adapter/manifest_generator";
import type { AstroBuildOutput } from "../src/types/astro_types";
import type { ErrorPageInfo } from "../src/adapter/astro_build_analyzer";
import type { RouteConfiguration } from "@aws-amplifygen3/deployment-manifest";

// --- Helpers ---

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
    staticAssets: ["_astro/chunk.abc123.js"],
    clientScripts: [],
    astroVersion: "4.0.0",
  };
}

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

/**
 * Categorize a route based on its source pattern and properties.
 * Returns a category index for ordering verification:
 *   0 = static assets (/_astro/*)
 *   1 = redirects
 *   2 = content routes (static pages)
 *   3 = SSR/compute routes
 *   4 = error pages (statusCode present)
 *   5 = catch-all (^/.*$)
 */
function categorizeRoute(route: RouteConfiguration): number {
  // Catch-all: source is ^/.*$
  if (route.source === "^/.*$") return 5;
  // Static assets: /_astro/*
  if (route.source.includes("_astro")) return 0;
  // Error pages: have statusCode
  if (route.statusCode !== undefined) return 4;
  // Redirects: target kind is "redirect"
  if (route.target?.kind === "redirect") return 1;
  // SSR/compute routes: target kind is "compute"
  if (route.target?.kind === "compute") return 3;
  // Content routes: target kind is "static" (non-asset, non-error)
  if (route.target?.kind === "static") return 2;
  // Fallback: if no target, it's likely the catch-all (already handled above)
  return 5;
}

// --- Unit Tests ---

describe("Route ordering", () => {
  const generator = new ManifestGenerator("default");

  describe("routes appear in correct category order", () => {
    it("should order: static assets → redirects → content → SSR → error pages → catch-all", () => {
      // Build output with all route types: static pages + SSR routes
      const buildOutput = makeHybridBuildOutput(
        {
          "/about": { path: "/about", htmlPath: "about/index.html" },
          "/contact": { path: "/contact", htmlPath: "contact/index.html" },
        },
        {
          "/api/users": { path: "/api/users", entrypoint: "entry.mjs" },
          "/api/data": { path: "/api/data", entrypoint: "entry.mjs" },
        },
      );

      const errorPages: ErrorPageInfo[] = [
        {
          sourcePath: "/dist/404.html",
          destFilename: "404.html",
          statusCode: 404,
        },
        {
          sourcePath: "/dist/500.html",
          destFilename: "500.html",
          statusCode: 500,
        },
      ];

      const manifest = generator.generate(buildOutput, errorPages);
      const routes = manifest.routes;

      // Verify we have routes from multiple categories
      expect(routes.length).toBeGreaterThan(4);

      // Verify ordering: each route's category should be >= the previous route's category
      for (let i = 1; i < routes.length; i++) {
        const prevCategory = categorizeRoute(routes[i - 1]);
        const currCategory = categorizeRoute(routes[i]);
        expect(currCategory).toBeGreaterThanOrEqual(prevCategory);
      }

      // Verify specific categories are present
      const categories = routes.map(categorizeRoute);
      expect(categories).toContain(0); // static assets
      expect(categories).toContain(2); // content routes
      expect(categories).toContain(3); // SSR routes
      expect(categories).toContain(4); // error pages
      expect(categories).toContain(5); // catch-all
    });
  });

  describe("catch-all is always last", () => {
    it("catch-all should be the last route in a hybrid build with all route types", () => {
      const buildOutput = makeHybridBuildOutput(
        {
          "/about": { path: "/about", htmlPath: "about/index.html" },
        },
        {
          "/api/hello": { path: "/api/hello", entrypoint: "entry.mjs" },
        },
      );

      const errorPages: ErrorPageInfo[] = [
        {
          sourcePath: "/dist/404.html",
          destFilename: "404.html",
          statusCode: 404,
        },
      ];

      const manifest = generator.generate(buildOutput, errorPages);
      const routes = manifest.routes;
      const lastRoute = routes[routes.length - 1];

      expect(lastRoute.source).toBe("^/.*$");
    });

    it("catch-all should be the last route in a static-only build", () => {
      const buildOutput = makeStaticBuildOutput({
        "/": { path: "/", htmlPath: "index.html" },
        "/about": { path: "/about", htmlPath: "about/index.html" },
      });

      const manifest = generator.generate(buildOutput);
      const routes = manifest.routes;
      const lastRoute = routes[routes.length - 1];

      expect(lastRoute.source).toBe("^/.*$");
    });

    it("catch-all should be the last route even with error pages", () => {
      const buildOutput = makeStaticBuildOutput({
        "/about": { path: "/about", htmlPath: "about/index.html" },
      });

      const errorPages: ErrorPageInfo[] = [
        {
          sourcePath: "/dist/404.html",
          destFilename: "404.html",
          statusCode: 404,
        },
        {
          sourcePath: "/dist/500.html",
          destFilename: "500.html",
          statusCode: 500,
        },
      ];

      const manifest = generator.generate(buildOutput, errorPages);
      const routes = manifest.routes;
      const lastRoute = routes[routes.length - 1];

      expect(lastRoute.source).toBe("^/.*$");
      // Error pages should be before catch-all
      const errorRoutes = routes.filter((r) => r.statusCode !== undefined);
      const catchAllIndex = routes.indexOf(lastRoute);
      for (const errorRoute of errorRoutes) {
        expect(routes.indexOf(errorRoute)).toBeLessThan(catchAllIndex);
      }
    });
  });

  describe("relative order within categories is preserved", () => {
    it("multiple content routes preserve their input order", () => {
      // Use ordered page keys to verify relative ordering is maintained
      const buildOutput = makeStaticBuildOutput({
        "/first": { path: "/first", htmlPath: "first/index.html" },
        "/second": { path: "/second", htmlPath: "second/index.html" },
        "/third": { path: "/third", htmlPath: "third/index.html" },
      });

      const manifest = generator.generate(buildOutput);
      const contentRoutes = manifest.routes.filter(
        (r) =>
          r.target?.kind === "static" &&
          !r.source.includes("_astro") &&
          r.source !== "^/.*$" &&
          r.statusCode === undefined,
      );

      // Verify we got all content routes
      expect(contentRoutes.length).toBe(3);

      // Verify relative order matches input order
      const sources = contentRoutes.map((r) => r.source);
      const firstIdx = sources.findIndex((s) => s.includes("first"));
      const secondIdx = sources.findIndex((s) => s.includes("second"));
      const thirdIdx = sources.findIndex((s) => s.includes("third"));

      expect(firstIdx).toBeLessThan(secondIdx);
      expect(secondIdx).toBeLessThan(thirdIdx);
    });

    it("multiple SSR routes preserve their input order", () => {
      const buildOutput = makeHybridBuildOutput(
        {},
        {
          "/api/first": { path: "/api/first", entrypoint: "entry.mjs" },
          "/api/second": { path: "/api/second", entrypoint: "entry.mjs" },
          "/api/third": { path: "/api/third", entrypoint: "entry.mjs" },
        },
      );

      const manifest = generator.generate(buildOutput);
      const ssrRoutes = manifest.routes.filter(
        (r) => r.target?.kind === "compute" && r.source !== "^/.*$",
      );

      // Verify we got all SSR routes
      expect(ssrRoutes.length).toBe(3);

      // Verify relative order matches input order
      const sources = ssrRoutes.map((r) => r.source);
      const firstIdx = sources.findIndex((s) => s.includes("first"));
      const secondIdx = sources.findIndex((s) => s.includes("second"));
      const thirdIdx = sources.findIndex((s) => s.includes("third"));

      expect(firstIdx).toBeLessThan(secondIdx);
      expect(secondIdx).toBeLessThan(thirdIdx);
    });

    it("multiple error page routes preserve their input order", () => {
      const buildOutput = makeStaticBuildOutput({
        "/about": { path: "/about", htmlPath: "about/index.html" },
      });

      const errorPages: ErrorPageInfo[] = [
        {
          sourcePath: "/dist/404.html",
          destFilename: "404.html",
          statusCode: 404,
        },
        {
          sourcePath: "/dist/500.html",
          destFilename: "500.html",
          statusCode: 500,
        },
      ];

      const manifest = generator.generate(buildOutput, errorPages);
      const errorRoutes = manifest.routes.filter(
        (r) => r.statusCode !== undefined,
      );

      expect(errorRoutes.length).toBe(2);
      expect(errorRoutes[0].statusCode).toBe(404);
      expect(errorRoutes[1].statusCode).toBe(500);
    });
  });
});

// --- Property-Based Tests (migrated from fast-check to explicit cases) ---

/** Representative build outputs with error pages for route ordering verification */
const routeOrderingTestCases: Array<{
  buildOutput: AstroBuildOutput;
  errorPages: ErrorPageInfo[];
}> = [
  // Static only, no errors
  {
    buildOutput: makeStaticBuildOutput({
      "/about": { path: "/about", htmlPath: "about/index.html" },
    }),
    errorPages: [],
  },
  // Static with errors
  {
    buildOutput: makeStaticBuildOutput({
      "/about": { path: "/about", htmlPath: "about/index.html" },
      "/blog": { path: "/blog", htmlPath: "blog/index.html" },
    }),
    errorPages: [
      {
        sourcePath: "/dist/404.html",
        destFilename: "404.html",
        statusCode: 404,
      },
      {
        sourcePath: "/dist/500.html",
        destFilename: "500.html",
        statusCode: 500,
      },
    ],
  },
  // Hybrid with SSR and errors
  {
    buildOutput: makeHybridBuildOutput(
      {
        "/about": { path: "/about", htmlPath: "about/index.html" },
        "/contact": { path: "/contact", htmlPath: "contact/index.html" },
      },
      {
        "/api/hello": { path: "/api/hello", entrypoint: "entry.mjs" },
        "/api/users": { path: "/api/users", entrypoint: "entry.mjs" },
      },
    ),
    errorPages: [
      {
        sourcePath: "/dist/404.html",
        destFilename: "404.html",
        statusCode: 404,
      },
    ],
  },
  // Hybrid with many pages and SSR, both errors
  {
    buildOutput: makeHybridBuildOutput(
      {
        "/about": { path: "/about", htmlPath: "about/index.html" },
        "/pricing": { path: "/pricing", htmlPath: "pricing/index.html" },
        "/docs": { path: "/docs", htmlPath: "docs/index.html" },
        "/team": { path: "/team", htmlPath: "team/index.html" },
      },
      {
        "/api/hello": { path: "/api/hello", entrypoint: "entry.mjs" },
        "/api/data": { path: "/api/data", entrypoint: "entry.mjs" },
        "/dashboard": { path: "/dashboard", entrypoint: "entry.mjs" },
        "/api/auth": { path: "/api/auth", entrypoint: "entry.mjs" },
      },
    ),
    errorPages: [
      {
        sourcePath: "/dist/404.html",
        destFilename: "404.html",
        statusCode: 404,
      },
      {
        sourcePath: "/dist/500.html",
        destFilename: "500.html",
        statusCode: 500,
      },
    ],
  },
  // Hybrid with no pages, only SSR
  {
    buildOutput: makeHybridBuildOutput(
      {},
      { "/api/data": { path: "/api/data", entrypoint: "entry.mjs" } },
    ),
    errorPages: [],
  },
  // Static with many pages, 500 error only
  {
    buildOutput: makeStaticBuildOutput({
      "/about": { path: "/about", htmlPath: "about/index.html" },
      "/contact": { path: "/contact", htmlPath: "contact/index.html" },
      "/blog": { path: "/blog", htmlPath: "blog/index.html" },
      "/faq": { path: "/faq", htmlPath: "faq/index.html" },
    }),
    errorPages: [
      {
        sourcePath: "/dist/500.html",
        destFilename: "500.html",
        statusCode: 500,
      },
    ],
  },
  // Hybrid empty pages, empty SSR
  {
    buildOutput: makeHybridBuildOutput(),
    errorPages: [],
  },
  // Static empty
  {
    buildOutput: makeStaticBuildOutput(),
    errorPages: [],
  },
];

describe("Route ordering", () => {
  /**
   *
   * For any generated HostingManifest containing any combination of static asset routes,
   * redirect rules, content routes, SSR routes, error page routes, and a catch-all route,
   * the routes SHALL appear in this order: static asset routes → redirect rules →
   * content routes → SSR/compute routes → error page routes → catch-all.
   * The catch-all route SHALL always be the last route.
   * Within each category, the relative order of routes SHALL match the input order.
   */
  it("routes always appear in correct category order with catch-all last", () => {
    for (const { buildOutput, errorPages } of routeOrderingTestCases) {
      const generator = new ManifestGenerator("default");
      const manifest = generator.generate(buildOutput, errorPages);
      const routes = manifest.routes;

      // Catch-all must be last
      const lastRoute = routes[routes.length - 1];
      expect(lastRoute.source).toBe("^/.*$");

      // Category order must be non-decreasing
      for (let i = 1; i < routes.length; i++) {
        const prevCategory = categorizeRoute(routes[i - 1]);
        const currCategory = categorizeRoute(routes[i]);
        expect(currCategory).toBeGreaterThanOrEqual(prevCategory);
      }
    }
  });
});
