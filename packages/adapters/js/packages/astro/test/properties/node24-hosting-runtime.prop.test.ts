import { describe, it, expect } from "vitest";
import { ManifestGenerator as AstroManifestGenerator } from "../../src/adapter/manifest_generator";
import type { AstroBuildOutput } from "../../src/types/astro_types";
import type { ErrorPageInfo } from "../../src/adapter/astro_build_analyzer";
import { ManifestGenerator as NuxtManifestGenerator } from "../../../nuxt/src/manifest-generator";
import type { NuxtBuildInfo } from "../../../nuxt/src/types";
import type {
  HostingManifest,
  ManagedCompute,
} from "@aws-amplifygen3/deployment-manifest";

/**
 * Hosting manifest compute runtime correctness
 *
 * For any valid adapter build output (Astro, Nuxt, or Next.js), when the adapter
 * generates a hosting manifest, every compute entry's `runtime` field SHALL equal
 * `"NodeJs-24.x"` and no compute entry SHALL have a runtime of `"NodeJs-22.x"`.
 */

// --- Assertion helper ---

function assertAllComputeRuntimesAreNode24(manifest: HostingManifest): void {
  const computeEntries = Object.entries(manifest.compute);
  // Deliberately not asserting there IS a compute: a static-output build ships
  // none at all, and "every compute entry runs Node 24" holds vacuously. The
  // static cases assert emptiness explicitly below.
  for (const [name, compute] of computeEntries) {
    const managed = compute as ManagedCompute;
    expect(managed.runtime).toBe("NodeJs-24.x");
    expect(managed.runtime).not.toBe("NodeJs-22.x");
  }
}

// --- Astro test inputs ---

interface AstroTestCase {
  label: string;
  buildOutput: AstroBuildOutput;
  errorPages: ErrorPageInfo[];
  hasMiddleware: boolean;
}

const astroTestCases: AstroTestCase[] = [
  {
    label: "static-only, no middleware",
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
    hasMiddleware: false,
  },
  {
    label: "hybrid with SSR, no middleware",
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
    hasMiddleware: false,
  },
  {
    label: "hybrid with middleware",
    buildOutput: {
      buildMode: "hybrid",
      pages: {
        "/home": {
          path: "/home",
          isStatic: true,
          isDynamic: false,
          htmlPath: "home/index.html",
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
    hasMiddleware: true,
  },
  {
    label: "hybrid with error pages and middleware",
    buildOutput: {
      buildMode: "hybrid",
      pages: {
        "/pricing": {
          path: "/pricing",
          isStatic: true,
          isDynamic: false,
          htmlPath: "pricing/index.html",
        },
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
      staticAssets: ["_astro/main.js"],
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
    hasMiddleware: true,
  },
  {
    label: "static with many pages, no middleware",
    buildOutput: {
      buildMode: "static",
      pages: {
        "/a": {
          path: "/a",
          isStatic: true,
          isDynamic: false,
          htmlPath: "a/index.html",
        },
        "/b": {
          path: "/b",
          isStatic: true,
          isDynamic: false,
          htmlPath: "b/index.html",
        },
        "/c": {
          path: "/c",
          isStatic: true,
          isDynamic: false,
          htmlPath: "c/index.html",
        },
        "/d": {
          path: "/d",
          isStatic: true,
          isDynamic: false,
          htmlPath: "d/index.html",
        },
        "/e": {
          path: "/e",
          isStatic: true,
          isDynamic: false,
          htmlPath: "e/index.html",
        },
      },
      ssrRoutes: {},
      staticAssets: [],
      clientScripts: [],
      astroVersion: "5.x",
    },
    errorPages: [],
    hasMiddleware: false,
  },
  {
    label: "empty pages, hybrid mode",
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
    hasMiddleware: false,
  },
];

// --- Nuxt test inputs ---

interface NuxtTestCase {
  label: string;
  buildInfo: NuxtBuildInfo;
}

const nuxtTestCases: NuxtTestCase[] = [
  {
    label: "SSR with prerendered pages",
    buildInfo: {
      outputDir: "/tmp/.output",
      publicDir: "/tmp/.output/public",
      serverDir: "/tmp/.output/server",
      hasSSR: true,
      nuxtVersion: "3.12.0",
      nitroConfig: {
        routeRules: {},
        baseURL: "/",
        publicAssets: [],
        preset: "node-server",
      },
      prerenderedPages: [{ routePath: "/about", htmlPath: "about/index.html" }],
      hasIPXImageOptimization: false,
    },
  },
  {
    label: "SSR with no prerendered pages",
    buildInfo: {
      outputDir: "/tmp/.output",
      publicDir: "/tmp/.output/public",
      serverDir: "/tmp/.output/server",
      hasSSR: true,
      nuxtVersion: "3.12.0",
      nitroConfig: {
        routeRules: {},
        baseURL: "/",
        publicAssets: [],
        preset: "node-server",
      },
      prerenderedPages: [],
      hasIPXImageOptimization: false,
    },
  },
  {
    label: "SSR with custom baseURL",
    buildInfo: {
      outputDir: "/tmp/.output",
      publicDir: "/tmp/.output/public",
      serverDir: "/tmp/.output/server",
      hasSSR: true,
      nuxtVersion: "3.12.0",
      nitroConfig: {
        routeRules: {},
        baseURL: "/app",
        publicAssets: [],
        preset: "node-server",
      },
      prerenderedPages: [],
      hasIPXImageOptimization: false,
    },
  },
  {
    label: "SSR with IPX image optimization",
    buildInfo: {
      outputDir: "/tmp/.output",
      publicDir: "/tmp/.output/public",
      serverDir: "/tmp/.output/server",
      hasSSR: true,
      nuxtVersion: "3.12.0",
      nitroConfig: {
        routeRules: {},
        baseURL: "/",
        publicAssets: [],
        preset: "node-server",
      },
      prerenderedPages: [],
      hasIPXImageOptimization: true,
      imageConfig: {
        provider: "ipx",
        sizes: [320, 640, 1024],
        formats: ["webp", "avif"],
        remotePatterns: [],
      },
    },
  },
  {
    label: "static-only (no SSR)",
    buildInfo: {
      outputDir: "/tmp/.output",
      publicDir: "/tmp/.output/public",
      serverDir: "/tmp/.output/server",
      hasSSR: false,
      nuxtVersion: "3.12.0",
      nitroConfig: {
        routeRules: {},
        baseURL: "/",
        publicAssets: [],
        preset: "node-server",
      },
      prerenderedPages: [
        { routePath: "/", htmlPath: "index.html" },
        { routePath: "/about", htmlPath: "about/index.html" },
      ],
      hasIPXImageOptimization: false,
    },
  },
  {
    label: "SSR with many prerendered pages",
    buildInfo: {
      outputDir: "/tmp/.output",
      publicDir: "/tmp/.output/public",
      serverDir: "/tmp/.output/server",
      hasSSR: true,
      nuxtVersion: "3.12.0",
      nitroConfig: {
        routeRules: {},
        baseURL: "/",
        publicAssets: [],
        preset: "node-server",
      },
      prerenderedPages: [
        { routePath: "/page-1", htmlPath: "page-1/index.html" },
        { routePath: "/page-2", htmlPath: "page-2/index.html" },
        { routePath: "/page-3", htmlPath: "page-3/index.html" },
        { routePath: "/page-4", htmlPath: "page-4/index.html" },
        { routePath: "/page-5", htmlPath: "page-5/index.html" },
      ],
      hasIPXImageOptimization: false,
    },
  },
];

// --- Next.js test inputs ---
// Next.js adapter (16.2+) uses the native Next.js adapter API and is covered by
// its own package tests in packages/nextjs. The node24 runtime assertion for
// Next.js lives there.

// --- Property Tests ---

describe("Hosting manifest compute runtime correctness", () => {
  /**
   */
  describe("Astro adapter: all compute entries use NodeJs-24.x", () => {
    for (const tc of astroTestCases) {
      it(`${tc.label}`, () => {
        const generator = new AstroManifestGenerator("default");
        const manifest = generator.generate(
          tc.buildOutput,
          tc.errorPages,
          [],
          [],
          "ignore",
          tc.hasMiddleware,
        );
        assertAllComputeRuntimesAreNode24(manifest);

        // A build the app declared static gets no compute; anything else must.
        if (tc.buildOutput.buildMode === "static") {
          expect(Object.keys(manifest.compute)).toEqual([]);
        } else {
          expect(Object.keys(manifest.compute).length).toBeGreaterThan(0);
        }
      });
    }
  });

  /**
   */
  describe("Nuxt adapter: all compute entries use NodeJs-24.x", () => {
    for (const tc of nuxtTestCases) {
      it(`${tc.label}`, () => {
        const generator = new NuxtManifestGenerator(tc.buildInfo);
        const manifest = generator.generate();

        // Static-only Nuxt builds produce no compute entries — skip assertion
        if (Object.keys(manifest.compute).length === 0) {
          expect(tc.buildInfo.hasSSR).toBe(false);
          return;
        }

        assertAllComputeRuntimesAreNode24(manifest);
      });
    }
  });
});
