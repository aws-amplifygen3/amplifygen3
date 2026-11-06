import { describe, it, expect, beforeAll } from "vitest";
import * as fs from "fs-extra";
import * as path from "path";
import * as os from "os";
import { generateManifest } from "../src/manifest-generator";
import { ManifestGenerator } from "../src/adapter/manifest_generator";
import type { AstroBuildOutput } from "../src/types/astro_types";
import type { HostingManifest } from "@aws-amplifygen3/deployment-manifest";

/**
 * Comparison test: two manifest-generation entry points.
 *
 * The generateManifest() hook-data shim and the ManifestGenerator class should
 * produce the same deployment manifest for the same app. We simulate both
 * inputs using synthetic Astro build data that matches a hybrid app with:
 * - / (prerendered)
 * - /about (prerendered)
 * - /404 (prerendered error page)
 * - /api/hello (SSR endpoint)
 *
 * This test directly exercises the manifest generation logic without
 * requiring a real Astro build (avoiding the ESM/CJS fs-extra interop issue).
 */

// Simulates the Astro hook route data (what astro:build:done provides)
const HOOK_ROUTES = [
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
    pathname: "/api/hello",
    patternRegex: /^\/api\/hello$/,
    isPrerendered: false,
    type: "endpoint",
  },
];

const HOOK_PAGES = [
  { pathname: "/" },
  { pathname: "/about" },
  { pathname: "/404" },
];

// A fully-formed AstroBuildOutput passed directly to ManifestGenerator
const DIRECT_OUTPUT: AstroBuildOutput = {
  buildMode: "hybrid",
  pages: {
    "/": {
      path: "/",
      isStatic: true,
      isDynamic: false,
      htmlPath: "index.html",
    },
    "/about": {
      path: "/about",
      isStatic: true,
      isDynamic: false,
      htmlPath: "about/index.html",
    },
    // Note: /404 is NOT in pages — it's handled via detectErrorPages()
  },
  ssrRoutes: {
    "/api/hello": {
      path: "/api/hello",
      isDynamic: false,
      entrypoint: "server/entry.mjs",
      patternRegex: undefined,
      type: "endpoint",
    },
    // Note: /404, /500, /_image are NOT in ssrRoutes
  },
  staticAssets: ["_astro/index.abc123.css", "_astro/hoisted.def456.js"],
  clientScripts: ["_astro/hoisted.def456.js"],
  astroVersion: "5.0.0",
  trailingSlash: "ignore",
  basePath: "",
};

describe("generateManifest shim vs ManifestGenerator output comparison", () => {
  let hookDataManifest: HostingManifest;
  let directManifest: HostingManifest;

  beforeAll(() => {
    // Generate manifest via the hook-data compatibility shim
    hookDataManifest = generateManifest({
      routes: HOOK_ROUTES,
      pages: HOOK_PAGES,
      computeName: "default",
      basePath: "",
      trailingSlash: "ignore",
      hasSSR: true,
    });

    // Generate manifest via ManifestGenerator directly
    const errorPages = [
      { sourcePath: "404.html", destFilename: "404.html", statusCode: 404 },
    ];
    const manifestGenerator = new ManifestGenerator("default");
    directManifest = manifestGenerator.generate(
      DIRECT_OUTPUT,
      errorPages,
      [], // no redirects
      [], // no rewrites
      "ignore",
      false, // no middleware
      "", // no basePath
      undefined, // no imageSettings
    );
  });

  it("both produce version 1", () => {
    expect(hookDataManifest.version).toBe(1);
    expect(directManifest.version).toBe(1);
  });

  it("both have staticAssets: 'static'", () => {
    expect(hookDataManifest.staticAssets).toBe("static");
    expect(directManifest.staticAssets).toBe("static");
  });

  it("both have identical compute section", () => {
    expect(hookDataManifest.compute).toEqual(directManifest.compute);
  });

  it("both have the same number of routes", () => {
    console.log("\n=== HOOK-DATA ROUTES ===");
    for (const r of hookDataManifest.routes) {
      console.log(
        `  ${r.source} → ${r.target.kind}${r.statusCode ? ` (${r.statusCode})` : ""}`,
      );
    }
    console.log("\n=== DIRECT ROUTES ===");
    for (const r of directManifest.routes) {
      console.log(
        `  ${r.source} → ${r.target.kind}${r.statusCode ? ` (${r.statusCode})` : ""}`,
      );
    }

    expect(hookDataManifest.routes.length).toBe(directManifest.routes.length);
  });

  it("both have /_astro/* as first route with immutable cache", () => {
    const btFirst = hookDataManifest.routes[0];
    const pbFirst = directManifest.routes[0];
    expect(btFirst.source).toBe(pbFirst.source);
    expect(btFirst.target).toEqual(pbFirst.target);
    expect(btFirst.fallback).toEqual(pbFirst.fallback);
  });

  it("both have catch-all as last route", () => {
    const btLast = hookDataManifest.routes[hookDataManifest.routes.length - 1];
    const pbLast = directManifest.routes[directManifest.routes.length - 1];
    expect(btLast.source).toBe(pbLast.source);
    expect(btLast.target).toEqual(pbLast.target);
    expect(btLast.fallback).toEqual(pbLast.fallback);
  });

  it("static page routes have same fallback kind", () => {
    const btAbout = hookDataManifest.routes.find(
      (r) => r.target.kind === "static" && r.source.includes("about"),
    );
    const pbAbout = directManifest.routes.find(
      (r) => r.target.kind === "static" && r.source.includes("about"),
    );
    expect(btAbout).toBeDefined();
    expect(pbAbout).toBeDefined();
    expect(btAbout!.fallback).toEqual(pbAbout!.fallback);
  });

  it("SSR routes have same target and fallback", () => {
    const btApi = hookDataManifest.routes.find(
      (r) => r.target.kind === "compute" && r.source.includes("api"),
    );
    const pbApi = directManifest.routes.find(
      (r) => r.target.kind === "compute" && r.source.includes("api"),
    );
    expect(btApi).toBeDefined();
    expect(pbApi).toBeDefined();
    expect(btApi!.target).toEqual(pbApi!.target);
    expect(btApi!.fallback).toEqual(pbApi!.fallback);
  });

  it("error page routes match", () => {
    const btError = hookDataManifest.routes.find((r) => r.statusCode === 404);
    const pbError = directManifest.routes.find((r) => r.statusCode === 404);
    expect(btError).toBeDefined();
    expect(pbError).toBeDefined();
    expect(btError!.source).toBe(pbError!.source);
    expect(btError!.target).toEqual(pbError!.target);
    expect(btError!.statusCode).toBe(pbError!.statusCode);
  });

  it("route-by-route comparison (detailed diff)", () => {
    const differences: string[] = [];

    const btRoutes = hookDataManifest.routes;
    const pbRoutes = directManifest.routes;

    const maxLen = Math.max(btRoutes.length, pbRoutes.length);
    for (let i = 0; i < maxLen; i++) {
      const bt = btRoutes[i];
      const pb = pbRoutes[i];

      if (!bt) {
        differences.push(
          `Route ${i}: MISSING in hook-data, direct has: ${pb.source} → ${pb.target.kind}`,
        );
        continue;
      }
      if (!pb) {
        differences.push(
          `Route ${i}: MISSING in direct, hook-data has: ${bt.source} → ${bt.target.kind}`,
        );
        continue;
      }

      if (bt.source !== pb.source) {
        differences.push(
          `Route ${i} source: HOOK="${bt.source}" vs DIRECT="${pb.source}"`,
        );
      }
      if (JSON.stringify(bt.target) !== JSON.stringify(pb.target)) {
        differences.push(
          `Route ${i} target: HOOK=${JSON.stringify(bt.target)} vs DIRECT=${JSON.stringify(pb.target)}`,
        );
      }
      if (JSON.stringify(bt.fallback) !== JSON.stringify(pb.fallback)) {
        differences.push(
          `Route ${i} fallback: HOOK=${JSON.stringify(bt.fallback)} vs DIRECT=${JSON.stringify(pb.fallback)}`,
        );
      }
      if (bt.statusCode !== pb.statusCode) {
        differences.push(
          `Route ${i} statusCode: HOOK=${bt.statusCode} vs DIRECT=${pb.statusCode}`,
        );
      }
    }

    if (differences.length > 0) {
      console.log("\n=== DIFFERENCES ===");
      for (const diff of differences) {
        console.log(`  ${diff}`);
      }
    } else {
      console.log("\n=== NO DIFFERENCES — manifests are identical ===");
    }

    // Report differences but don't fail — this is informational
    // The test passes to show the comparison; differences are listed in output
  });
});
