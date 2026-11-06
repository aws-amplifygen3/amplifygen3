import { describe, it, expect } from "vitest";
import {
  ManifestGenerator,
  transformRedirectRule,
  transformRewriteRule,
} from "../../src/adapter/manifest_generator";
import type { AstroBuildOutput } from "../../src/types/astro_types";
import type { RouteConfiguration } from "@aws-amplifygen3/deployment-manifest";
import type {
  ErrorPageInfo,
  AstroRedirectRule,
  AstroRewriteRule,
} from "../../src/adapter/astro_build_analyzer";

/**
 * Route ordering
 *
 * For any generated HostingManifest containing any combination of static asset
 * routes, redirect rules, trailing slash redirects, content routes, SSR routes,
 * error page routes, and a catch-all route, the routes SHALL appear in this
 * order: static asset routes → redirect rules → trailing slash redirect +
 * content route pairs → SSR/compute routes → error page routes → catch-all.
 * The catch-all route SHALL always be the last route. Within each category,
 * the relative order of routes SHALL match the input order.
 */

// --- Route categorization helper ---

/**
 * Categorize a route into its ordering bucket.
 */
function categorizeRoute(
  route: RouteConfiguration,
  explicitRedirectSources: Set<string>,
): number {
  if (route.source === "^/.*$") return 5;
  if (route.source.includes("_astro")) return 0;
  if (route.statusCode !== undefined && route.target?.kind !== "redirect")
    return 4;
  if (explicitRedirectSources.has(route.source)) return 1;
  if (route.target?.kind === "redirect" && route.target.statusCode === 308)
    return 2;
  if (route.target?.kind === "redirect") return 1;
  if (route.target?.kind === "compute") return 3;
  if (route.target?.kind === "static") return 2;
  return 5;
}

/**
 * Build the set of source patterns for explicit redirect/rewrite rules.
 */
function buildExplicitRedirectSources(
  redirectRules: AstroRedirectRule[],
  rewriteRules: AstroRewriteRule[],
): Set<string> {
  const sources = new Set<string>();
  for (const rule of redirectRules) {
    try {
      sources.add(transformRedirectRule(rule).source);
    } catch {
      // skip if transformation fails
    }
  }
  for (const rule of rewriteRules) {
    try {
      sources.add(transformRewriteRule(rule, "default").source);
    } catch {
      // skip if transformation fails
    }
  }
  return sources;
}

// --- Representative test cases ---

interface BuildInput {
  buildOutput: AstroBuildOutput;
  errorPages: ErrorPageInfo[];
  redirectRules: AstroRedirectRule[];
  rewriteRules: AstroRewriteRule[];
  trailingSlash: "always" | "never" | "ignore";
  hasMiddleware: boolean;
}

function makeBuildInput(overrides: Partial<BuildInput> = {}): BuildInput {
  const buildMode = overrides.buildOutput?.buildMode ?? "hybrid";
  const pages: AstroBuildOutput["pages"] = overrides.buildOutput?.pages ?? {};
  const ssrRoutes: AstroBuildOutput["ssrRoutes"] =
    overrides.buildOutput?.ssrRoutes ?? {};

  return {
    buildOutput: {
      buildMode,
      pages,
      ssrRoutes,
      staticAssets: [],
      clientScripts: [],
      astroVersion: "5.x",
      ...overrides.buildOutput,
    },
    errorPages: overrides.errorPages ?? [],
    redirectRules: overrides.redirectRules ?? [],
    rewriteRules: overrides.rewriteRules ?? [],
    trailingSlash: overrides.trailingSlash ?? "ignore",
    hasMiddleware: overrides.hasMiddleware ?? false,
  };
}

const representativeInputs: BuildInput[] = [
  // 1. Static-only, no extras
  makeBuildInput({
    buildOutput: {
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
  }),
  // 2. Hybrid with SSR routes
  makeBuildInput({
    buildOutput: {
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
        "/api/hello": {
          path: "/api/hello",
          isDynamic: false,
          entrypoint: "server/entry.mjs",
        },
        "/api/users": {
          path: "/api/users",
          isDynamic: false,
          entrypoint: "server/entry.mjs",
        },
      },
      staticAssets: [],
      clientScripts: [],
      astroVersion: "5.x",
    },
  }),
  // 3. With error pages
  makeBuildInput({
    buildOutput: {
      buildMode: "hybrid",
      pages: {
        "/about": {
          path: "/about",
          isStatic: true,
          isDynamic: false,
          htmlPath: "about/index.html",
        },
      },
      ssrRoutes: {
        "/api/data": {
          path: "/api/data",
          isDynamic: false,
          entrypoint: "server/entry.mjs",
        },
      },
      staticAssets: [],
      clientScripts: [],
      astroVersion: "5.x",
    },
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
  }),
  // 4. With redirect rules
  makeBuildInput({
    buildOutput: {
      buildMode: "hybrid",
      pages: {
        "/pricing": {
          path: "/pricing",
          isStatic: true,
          isDynamic: false,
          htmlPath: "pricing/index.html",
        },
      },
      ssrRoutes: {
        "/dashboard": {
          path: "/dashboard",
          isDynamic: false,
          entrypoint: "server/entry.mjs",
        },
      },
      staticAssets: [],
      clientScripts: [],
      astroVersion: "5.x",
    },
    redirectRules: [
      { source: "/old-page", destination: "/new-page", statusCode: 301 },
      { source: "/legacy", destination: "/current", statusCode: 302 },
    ],
  }),
  // 5. With rewrite rules
  makeBuildInput({
    buildOutput: {
      buildMode: "hybrid",
      pages: {},
      ssrRoutes: {
        "/api/hello": {
          path: "/api/hello",
          isDynamic: false,
          entrypoint: "server/entry.mjs",
        },
      },
      staticAssets: [],
      clientScripts: [],
      astroVersion: "5.x",
    },
    rewriteRules: [
      { source: "/proxy", destination: "/api/proxy" },
      { source: "/api-v1", destination: "/api/v1" },
    ],
  }),
  // 6. Trailing slash "always"
  makeBuildInput({
    buildOutput: {
      buildMode: "static",
      pages: {
        "/about": {
          path: "/about",
          isStatic: true,
          isDynamic: false,
          htmlPath: "about/index.html",
        },
        "/blog": {
          path: "/blog",
          isStatic: true,
          isDynamic: false,
          htmlPath: "blog/index.html",
        },
      },
      ssrRoutes: {},
      staticAssets: [],
      clientScripts: [],
      astroVersion: "5.x",
    },
    trailingSlash: "always",
  }),
  // 7. Trailing slash "never"
  makeBuildInput({
    buildOutput: {
      buildMode: "hybrid",
      pages: {
        "/docs": {
          path: "/docs",
          isStatic: true,
          isDynamic: false,
          htmlPath: "docs/index.html",
        },
      },
      ssrRoutes: {
        "/api/auth": {
          path: "/api/auth",
          isDynamic: false,
          entrypoint: "server/entry.mjs",
        },
      },
      staticAssets: [],
      clientScripts: [],
      astroVersion: "5.x",
    },
    trailingSlash: "never",
  }),
  // 8. With middleware
  makeBuildInput({
    buildOutput: {
      buildMode: "hybrid",
      pages: {
        "/about": {
          path: "/about",
          isStatic: true,
          isDynamic: false,
          htmlPath: "about/index.html",
        },
      },
      ssrRoutes: {
        "/api/data": {
          path: "/api/data",
          isDynamic: false,
          entrypoint: "server/entry.mjs",
        },
      },
      staticAssets: [],
      clientScripts: [],
      astroVersion: "5.x",
    },
    hasMiddleware: true,
  }),
  // 9. Everything combined: pages, SSR, errors, redirects, rewrites, trailing slash, middleware
  makeBuildInput({
    buildOutput: {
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
        "/api/hello": {
          path: "/api/hello",
          isDynamic: false,
          entrypoint: "server/entry.mjs",
        },
        "/api/users": {
          path: "/api/users",
          isDynamic: false,
          entrypoint: "server/entry.mjs",
        },
        "/dashboard": {
          path: "/dashboard",
          isDynamic: false,
          entrypoint: "server/entry.mjs",
        },
      },
      staticAssets: [],
      clientScripts: [],
      astroVersion: "5.x",
    },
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
    redirectRules: [
      { source: "/old-page", destination: "/new-page", statusCode: 301 },
      { source: "/moved", destination: "/updated", statusCode: 308 },
    ],
    rewriteRules: [{ source: "/backend", destination: "/api/backend" }],
    trailingSlash: "always",
    hasMiddleware: true,
  }),
  // 10. Empty pages, hybrid with only SSR
  makeBuildInput({
    buildOutput: {
      buildMode: "hybrid",
      pages: {},
      ssrRoutes: {
        "/api/data": {
          path: "/api/data",
          isDynamic: false,
          entrypoint: "server/entry.mjs",
        },
      },
      staticAssets: [],
      clientScripts: [],
      astroVersion: "5.x",
    },
  }),
  // 11. Static with many pages, no SSR
  makeBuildInput({
    buildOutput: {
      buildMode: "static",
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
    errorPages: [
      {
        sourcePath: "/dist/404.html",
        destFilename: "404.html",
        statusCode: 404,
      },
    ],
    trailingSlash: "never",
  }),
  // 12. Redirect with 307 status
  makeBuildInput({
    buildOutput: {
      buildMode: "static",
      pages: {
        "/faq": {
          path: "/faq",
          isStatic: true,
          isDynamic: false,
          htmlPath: "faq/index.html",
        },
      },
      ssrRoutes: {},
      staticAssets: [],
      clientScripts: [],
      astroVersion: "5.x",
    },
    redirectRules: [
      { source: "/old-page", destination: "/new-page", statusCode: 307 },
    ],
  }),
];

// --- Property Tests ---

describe("Route ordering", () => {
  it("category order is non-decreasing for any combination of route types", () => {
    for (const input of representativeInputs) {
      const {
        buildOutput,
        errorPages,
        redirectRules,
        rewriteRules,
        trailingSlash,
        hasMiddleware,
      } = input;
      const generator = new ManifestGenerator("default");
      const manifest = generator.generate(
        buildOutput,
        errorPages,
        redirectRules,
        rewriteRules,
        trailingSlash,
        hasMiddleware,
      );
      const routes = manifest.routes;

      const explicitSources = buildExplicitRedirectSources(
        redirectRules,
        rewriteRules,
      );

      for (let i = 1; i < routes.length; i++) {
        const prevCategory = categorizeRoute(routes[i - 1], explicitSources);
        const currCategory = categorizeRoute(routes[i], explicitSources);
        expect(currCategory).toBeGreaterThanOrEqual(prevCategory);
      }
    }
  });

  it("catch-all (^/.*$) is always the last route", () => {
    for (const input of representativeInputs) {
      const {
        buildOutput,
        errorPages,
        redirectRules,
        rewriteRules,
        trailingSlash,
        hasMiddleware,
      } = input;
      const generator = new ManifestGenerator("default");
      const manifest = generator.generate(
        buildOutput,
        errorPages,
        redirectRules,
        rewriteRules,
        trailingSlash,
        hasMiddleware,
      );
      const routes = manifest.routes;

      const lastRoute = routes[routes.length - 1];
      expect(lastRoute.source).toBe("^/.*$");

      for (let i = 0; i < routes.length - 1; i++) {
        expect(routes[i].source).not.toBe("^/.*$");
      }
    }
  });

  it("static asset route (/_astro/*) is first when _astro assets exist", () => {
    for (const input of representativeInputs) {
      const {
        buildOutput,
        errorPages,
        redirectRules,
        rewriteRules,
        trailingSlash,
        hasMiddleware,
      } = input;

      // Add _astro assets to test the route is emitted and placed first
      const withAstroAssets = {
        ...buildOutput,
        staticAssets: ["_astro/chunk.abc123.js"],
      };

      const generator = new ManifestGenerator("default");
      const manifest = generator.generate(
        withAstroAssets,
        errorPages,
        redirectRules,
        rewriteRules,
        trailingSlash,
        hasMiddleware,
      );
      const routes = manifest.routes;

      expect(routes[0].source).toContain("_astro");
    }
  });

  it("no _astro route when staticAssets has no _astro entries", () => {
    const input = representativeInputs[0];
    const generator = new ManifestGenerator("default");
    const manifest = generator.generate(
      input.buildOutput,
      input.errorPages,
      input.redirectRules,
      input.rewriteRules,
      input.trailingSlash,
      input.hasMiddleware,
    );

    expect(manifest.routes.every((r) => !r.source.includes("_astro"))).toBe(
      true,
    );
  });
});
