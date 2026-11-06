import { describe, it, expect } from "vitest";
import {
  ManifestGenerator,
  validateRouteRegex,
} from "../../src/adapter/manifest_generator";
import type {
  AstroBuildOutput,
  TrailingSlashMode,
} from "../../src/types/astro_types";
import type {
  ErrorPageInfo,
  AstroRedirectRule,
  AstroRewriteRule,
} from "../../src/adapter/astro_build_analyzer";
import { assertValidRegex } from "@aws-amplifygen3/deployment-manifest/regex";

const { validateHostingManifest } =
  require("@aws-amplifygen3/deployment-manifest") as {
    validateHostingManifest: (manifest: unknown) => unknown;
  };

/**
 * Generated manifest passes all validations
 *
 * For any valid AstroBuildOutput (static or hybrid mode, with or without error
 * pages, redirects, rewrites, middleware, and any trailing slash setting), the
 * generated HostingManifest SHALL pass validateHostingManifest() from
 * @aws-amplifygen3/deployment-manifest, and every source field in every RouteConfiguration
 * and every MatcherStatement SHALL pass assertValidRegex from @aws-amplifygen3/deployment-manifest/regex.
 */

// --- Representative test cases ---

interface ManifestTestCase {
  label: string;
  buildOutput: AstroBuildOutput;
  errorPages: ErrorPageInfo[];
  redirectRules: AstroRedirectRule[];
  rewriteRules: AstroRewriteRule[];
  trailingSlash: TrailingSlashMode;
  hasMiddleware: boolean;
}

const testCases: ManifestTestCase[] = [
  {
    label: "static-only, no extras",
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
    errorPages: [],
    redirectRules: [],
    rewriteRules: [],
    trailingSlash: "ignore",
    hasMiddleware: false,
  },
  {
    label: "hybrid with SSR",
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
        "/*": { path: "/*", isDynamic: true, entrypoint: "server/entry.mjs" },
      },
      staticAssets: [],
      clientScripts: [],
      astroVersion: "5.x",
    },
    errorPages: [],
    redirectRules: [],
    rewriteRules: [],
    trailingSlash: "ignore",
    hasMiddleware: false,
  },
  {
    label: "static with error pages",
    buildOutput: {
      buildMode: "static",
      pages: {
        "/docs": {
          path: "/docs",
          isStatic: true,
          isDynamic: false,
          htmlPath: "docs/index.html",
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
      {
        sourcePath: "/dist/500.html",
        destFilename: "500.html",
        statusCode: 500,
      },
    ],
    redirectRules: [],
    rewriteRules: [],
    trailingSlash: "ignore",
    hasMiddleware: false,
  },
  {
    label: "hybrid with redirects",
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
        "/*": { path: "/*", isDynamic: true, entrypoint: "server/entry.mjs" },
      },
      staticAssets: [],
      clientScripts: [],
      astroVersion: "5.x",
    },
    errorPages: [],
    redirectRules: [
      { source: "/old-page", destination: "/new-page", statusCode: 301 },
      { source: "/legacy", destination: "/current", statusCode: 302 },
    ],
    rewriteRules: [],
    trailingSlash: "ignore",
    hasMiddleware: false,
  },
  {
    label: "hybrid with rewrites",
    buildOutput: {
      buildMode: "hybrid",
      pages: {},
      ssrRoutes: {
        "/*": { path: "/*", isDynamic: true, entrypoint: "server/entry.mjs" },
      },
      staticAssets: [],
      clientScripts: [],
      astroVersion: "5.x",
    },
    errorPages: [],
    redirectRules: [],
    rewriteRules: [
      { source: "/proxy", destination: "/api/proxy" },
      { source: "/backend", destination: "/api/backend" },
    ],
    trailingSlash: "ignore",
    hasMiddleware: false,
  },
  {
    label: "trailing slash always",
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
    errorPages: [],
    redirectRules: [],
    rewriteRules: [],
    trailingSlash: "always",
    hasMiddleware: false,
  },
  {
    label: "trailing slash never",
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
        "/*": { path: "/*", isDynamic: true, entrypoint: "server/entry.mjs" },
      },
      staticAssets: [],
      clientScripts: [],
      astroVersion: "5.x",
    },
    errorPages: [],
    redirectRules: [],
    rewriteRules: [],
    trailingSlash: "never",
    hasMiddleware: false,
  },
  {
    label: "with middleware",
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
        "/*": { path: "/*", isDynamic: true, entrypoint: "server/entry.mjs" },
      },
      staticAssets: [],
      clientScripts: [],
      astroVersion: "5.x",
    },
    errorPages: [],
    redirectRules: [],
    rewriteRules: [],
    trailingSlash: "ignore",
    hasMiddleware: true,
  },
  {
    label: "everything combined",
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
        "/faq": {
          path: "/faq",
          isStatic: true,
          isDynamic: false,
          htmlPath: "faq/index.html",
        },
        "/terms": {
          path: "/terms",
          isStatic: true,
          isDynamic: false,
          htmlPath: "terms/index.html",
        },
      },
      ssrRoutes: {
        "/*": { path: "/*", isDynamic: true, entrypoint: "server/entry.mjs" },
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
      { source: "/deprecated", destination: "/replacement", statusCode: 308 },
    ],
    rewriteRules: [{ source: "/service", destination: "/api/service" }],
    trailingSlash: "always",
    hasMiddleware: true,
  },
  {
    label: "empty pages static",
    buildOutput: {
      buildMode: "static",
      pages: {},
      ssrRoutes: {},
      staticAssets: [],
      clientScripts: [],
      astroVersion: "5.x",
    },
    errorPages: [],
    redirectRules: [],
    rewriteRules: [],
    trailingSlash: "ignore",
    hasMiddleware: false,
  },
  {
    label: "hybrid no middleware, 404 only",
    buildOutput: {
      buildMode: "hybrid",
      pages: {
        "/privacy": {
          path: "/privacy",
          isStatic: true,
          isDynamic: false,
          htmlPath: "privacy/index.html",
        },
      },
      ssrRoutes: {
        "/*": { path: "/*", isDynamic: true, entrypoint: "server/entry.mjs" },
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
    ],
    redirectRules: [
      { source: "/moved", destination: "/updated", statusCode: 307 },
    ],
    rewriteRules: [],
    trailingSlash: "never",
    hasMiddleware: false,
  },
];

// --- Property Tests ---

describe("Generated manifest passes all validations", () => {
  it("generated manifest passes validateHostingManifest and all route/matcher regexes pass assertValidRegex", () => {
    for (const tc of testCases) {
      const generator = new ManifestGenerator("default");

      const manifest = generator.generate(
        tc.buildOutput,
        tc.errorPages,
        tc.redirectRules,
        tc.rewriteRules,
        tc.trailingSlash,
        tc.hasMiddleware,
      );

      // 1. Manifest passes validateHostingManifest
      expect(() => validateHostingManifest(manifest)).not.toThrow();

      // 2. Every route source passes assertValidRegex
      for (const route of manifest.routes) {
        expect(() => assertValidRegex(route.source)).not.toThrow();
      }

      // 3. Every middleware matcher source passes assertValidRegex (if present)
      if (manifest.middleware) {
        for (const matcher of manifest.middleware.preCache.matcher) {
          expect(() => assertValidRegex(matcher.source)).not.toThrow();
        }
      }
    }
  });
});
