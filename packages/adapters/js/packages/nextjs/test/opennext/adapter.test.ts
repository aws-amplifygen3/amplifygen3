import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "fs-extra";
import * as path from "path";
import * as os from "os";
import type { HostingManifest } from "@aws-amplifygen3/deployment-manifest";
import { validateHostingManifest } from "@aws-amplifygen3/deployment-manifest";
import { build } from "../../src/opennext";
import { scaffoldFixture, cleanFixture } from "./helpers/scaffold-fixture";

const TIMEOUT = 180_000;

interface FixtureContext {
  appRoot: string;
  outputDir: string;
  manifest: HostingManifest;
}

function defineAdapterTests(
  suiteName: string,
  scaffoldOptions: { nextVersion: string; reactVersion: string },
) {
  describe(suiteName, () => {
    let ctx: FixtureContext;
    let tempDir: string;

    beforeAll(async () => {
      tempDir = await fs.mkdtemp(
        path.join(os.tmpdir(), `opennext-${suiteName}-`),
      );
      const appRoot = await scaffoldFixture(tempDir, scaffoldOptions);
      const outputDir = path.join(appRoot, ".amplify");
      await fs.remove(outputDir);
      await build(appRoot);
      const manifestPath = path.join(outputDir, "deployment-manifest.json");
      const manifest = await fs.readJson(manifestPath);
      ctx = { appRoot, outputDir, manifest };
    }, TIMEOUT);

    afterAll(async () => {
      if (tempDir) await cleanFixture(tempDir);
    });

    it("produces a valid hosting manifest", () => {
      expect(() => validateHostingManifest(ctx.manifest)).not.toThrow();
      expect(ctx.manifest.version).toBe(1);
    });

    it("has static assets route with immutable cache", () => {
      const staticRoute = ctx.manifest.routes.find((r) =>
        r.source.includes("_next/static"),
      );
      expect(staticRoute).toBeDefined();
      expect(staticRoute!.target).toEqual({
        kind: "static",
        cacheControl: "public, max-age=31536000, immutable",
      });
      expect(staticRoute!.headers).toEqual({
        "cache-control": "public, max-age=31536000, immutable",
      });
    });

    it("has API route pointing to compute", () => {
      const apiRoute = ctx.manifest.routes.find(
        (r) => r.target?.kind === "compute" && r.source.includes("api"),
      );
      expect(apiRoute).toBeDefined();
      expect(apiRoute!.target).toMatchObject({
        kind: "compute",
        computeName: "default",
      });
    });

    it("has a catch-all fallback route", () => {
      const catchAll = ctx.manifest.routes[ctx.manifest.routes.length - 1];
      expect(catchAll.source).toBe("^/.*$");
      expect(catchAll.fallback).toMatchObject({
        kind: "compute",
        computeName: "default",
      });
    });

    it("defines compute resource with NodeJs-24.x runtime", () => {
      const compute = ctx.manifest.compute["default"];
      expect(compute).toBeDefined();
      expect(compute).toMatchObject({
        runtime: "NodeJs-24.x",
        entrypoint: "index.js",
      });
    });

    it("creates amplify output directory", async () => {
      expect(await fs.pathExists(ctx.outputDir)).toBe(true);
    });

    it("copies static assets to output", async () => {
      const staticDir = path.join(ctx.outputDir, "static", "_next", "static");
      expect(await fs.pathExists(staticDir)).toBe(true);
    });

    it("copies public files to output", async () => {
      const faviconPath = path.join(ctx.outputDir, "static", "favicon.ico");
      expect(await fs.pathExists(faviconPath)).toBe(true);
    });

    it("copies server bundle to compute dir", async () => {
      const entryPath = path.join(
        ctx.outputDir,
        "compute",
        "default",
        "index.js",
      );
      expect(await fs.pathExists(entryPath)).toBe(true);
    });

    it("has server.js alongside index.js in compute dir", async () => {
      const serverJsPath = path.join(
        ctx.outputDir,
        "compute",
        "default",
        "server.js",
      );
      expect(await fs.pathExists(serverJsPath)).toBe(true);
    });

    it("has dynamic routes in manifest", () => {
      const dynamicRoute = ctx.manifest.routes.find(
        (r) => r.source.includes("slug") || r.source.includes("blog"),
      );
      expect(dynamicRoute).toBeDefined();
      expect(dynamicRoute!.target).toMatchObject({
        kind: "compute",
        computeName: "default",
      });
    });

    it("has open-next config in compute dir", async () => {
      const configPath = path.join(
        ctx.outputDir,
        "compute",
        "default",
        "open-next.config.mjs",
      );
      expect(await fs.pathExists(configPath)).toBe(true);
    });

    it("includes imageSettings in manifest", () => {
      expect(ctx.manifest.imageSettings).toBeDefined();
      expect(ctx.manifest.imageSettings!.sizes.length).toBeGreaterThan(0);
      expect(ctx.manifest.imageSettings!.formats).toContain("image/webp");
      expect(
        ctx.manifest.imageSettings!.minimumCacheTTL,
      ).toBeGreaterThanOrEqual(0);
      expect(typeof ctx.manifest.imageSettings!.dangerouslyAllowSVG).toBe(
        "boolean",
      );
      expect(Array.isArray(ctx.manifest.imageSettings!.domains)).toBe(true);
      expect(Array.isArray(ctx.manifest.imageSettings!.remotePatterns)).toBe(
        true,
      );
    });

    it("has /_next/image route with imageOptimization target", () => {
      const imageRoute = ctx.manifest.routes.find(
        (r) => r.target?.kind === "imageOptimization",
      );
      expect(imageRoute).toBeDefined();
      expect(imageRoute!.source).toBe("^/_next/image$");
      expect(imageRoute!.fallback).toMatchObject({
        kind: "compute",
        computeName: "default",
      });
    });

    // Next.js generates default 404/500 pages in .next/server/pages/ for any app,
    // even without custom error pages. The scaffold fixture produces these automatically.
    it("has 404.html in static output", async () => {
      // Verify the fixture's Next.js build produced the source error page
      expect(
        await fs.pathExists(
          path.join(ctx.appRoot, ".next", "server", "pages", "404.html"),
        ),
        "Fixture build did not produce .next/server/pages/404.html — Next.js version may have changed error page output",
      ).toBe(true);
      const path404 = path.join(ctx.outputDir, "static", "404.html");
      expect(await fs.pathExists(path404)).toBe(true);
    });

    it("has 500.html in static output", async () => {
      expect(
        await fs.pathExists(
          path.join(ctx.appRoot, ".next", "server", "pages", "500.html"),
        ),
        "Fixture build did not produce .next/server/pages/500.html — Next.js version may have changed error page output",
      ).toBe(true);
      const path500 = path.join(ctx.outputDir, "static", "500.html");
      expect(await fs.pathExists(path500)).toBe(true);
    });

    it("has 404 error route in manifest", () => {
      const route404 = ctx.manifest.routes.find((r) => r.statusCode === 404);
      expect(route404).toBeDefined();
      expect(route404!.target).toEqual({ kind: "static" });
    });

    it("has 500 error route in manifest", () => {
      const route500 = ctx.manifest.routes.find((r) => r.statusCode === 500);
      expect(route500).toBeDefined();
      expect(route500!.target).toEqual({ kind: "static" });
    });

    it("places error routes before catch-all fallback", () => {
      const catchAllIdx = ctx.manifest.routes.findIndex(
        (r) => r.source === "^/.*$",
      );
      const errorRoutes = ctx.manifest.routes.filter(
        (r) => r.statusCode === 404 || r.statusCode === 500,
      );
      for (const route of errorRoutes) {
        expect(ctx.manifest.routes.indexOf(route)).toBeLessThan(catchAllIdx);
      }
    });
  });
}

const TRAILING_SLASH_CONFIG = `/** @type {import('next').NextConfig} */
module.exports = {
  output: "standalone",
  generateBuildId: () => "build-id",
  outputFileTracingRoot: __dirname,
  trailingSlash: true,
};
`;

function defineTrailingSlashTests(
  suiteName: string,
  scaffoldOptions: { nextVersion: string; reactVersion: string },
) {
  describe(suiteName, () => {
    let ctx: FixtureContext;
    let tempDir: string;

    beforeAll(async () => {
      tempDir = await fs.mkdtemp(
        path.join(os.tmpdir(), `opennext-${suiteName}-`),
      );
      const appRoot = await scaffoldFixture(tempDir, {
        ...scaffoldOptions,
        nextConfigOverride: TRAILING_SLASH_CONFIG,
      });
      const outputDir = path.join(appRoot, ".amplify");
      await fs.remove(outputDir);
      await build(appRoot);
      const manifestPath = path.join(outputDir, "deployment-manifest.json");
      const manifest = await fs.readJson(manifestPath);
      ctx = { appRoot, outputDir, manifest };
    }, TIMEOUT);

    afterAll(async () => {
      if (tempDir) await cleanFixture(tempDir);
    });

    it("produces a valid hosting manifest", () => {
      expect(() => validateHostingManifest(ctx.manifest)).not.toThrow();
      expect(ctx.manifest.version).toBe(1);
    });

    it("dynamic route patterns require trailing slash", () => {
      const dynamicRoute = ctx.manifest.routes.find(
        (r) =>
          r.target?.kind === "compute" &&
          (r.source.includes("slug") || r.source.includes("blog")),
      );
      expect(dynamicRoute).toBeDefined();
      expect(dynamicRoute!.source).toMatch(/\\\/\$$/);
    });

    it("API route patterns require trailing slash", () => {
      const apiRoutes = ctx.manifest.routes.filter(
        (r) => r.target?.kind === "compute" && r.source.includes("api"),
      );
      expect(apiRoutes.length).toBeGreaterThan(0);
      for (const route of apiRoutes) {
        expect(route.source).toMatch(/\\\/\$$/);
      }
    });

    it("static routes have companion 308 redirect routes", () => {
      const aboutRedirect = ctx.manifest.routes.find(
        (r) => r.target?.kind === "redirect" && r.source.includes("about"),
      );
      expect(aboutRedirect).toBeDefined();
      expect(aboutRedirect!.target).toMatchObject({
        kind: "redirect",
        statusCode: 308,
        targetUri: expect.stringMatching(/\/about\/$/),
      });
    });

    it("redirect routes appear before their content routes", () => {
      const aboutRedirectIdx = ctx.manifest.routes.findIndex(
        (r) => r.target?.kind === "redirect" && r.source.includes("about"),
      );
      const aboutContentIdx = ctx.manifest.routes.findIndex(
        (r) =>
          (r.target?.kind === "compute" ||
            r.target?.kind === "static" ||
            r.target?.kind === "rewrite") &&
          r.source.includes("about"),
      );
      expect(aboutRedirectIdx).toBeGreaterThanOrEqual(0);
      expect(aboutContentIdx).toBeGreaterThanOrEqual(0);
      expect(aboutRedirectIdx).toBeLessThan(aboutContentIdx);
    });

    it("no redirect routes for dynamic routes", () => {
      const dynamicRedirect = ctx.manifest.routes.find(
        (r) =>
          r.target?.kind === "redirect" &&
          (r.source.includes("slug") || r.source.includes("blog\\/[")),
      );
      expect(dynamicRedirect).toBeUndefined();
    });

    it("static asset route is unchanged", () => {
      const staticRoute = ctx.manifest.routes.find((r) =>
        r.source.includes("_next/static"),
      );
      expect(staticRoute).toBeDefined();
      expect(staticRoute!.source).toBe("^/_next/static/.*$");
      expect(staticRoute!.target).toEqual({
        kind: "static",
        cacheControl: "public, max-age=31536000, immutable",
      });
    });

    it("image optimization route is unchanged", () => {
      const imageRoute = ctx.manifest.routes.find(
        (r) => r.target?.kind === "imageOptimization",
      );
      expect(imageRoute).toBeDefined();
      expect(imageRoute!.source).toBe("^/_next/image$");
    });

    it("catch-all route is unchanged", () => {
      const catchAll = ctx.manifest.routes[ctx.manifest.routes.length - 1];
      expect(catchAll.source).toBe("^/.*$");
    });
  });
}

// @opennextjs/aws supports Next.js 15.x and 16.x
// We test against both major versions to catch compatibility regressions.
defineAdapterTests("app-router (Next.js 16)", {
  nextVersion: "^16.0.0",
  reactVersion: "^19.0.0",
});

defineAdapterTests("app-router (Next.js 15)", {
  nextVersion: "^15.0.0",
  reactVersion: "^18.0.0 || ^19.0.0",
});

defineTrailingSlashTests("trailing-slash (Next.js 16)", {
  nextVersion: "^16.0.0",
  reactVersion: "^19.0.0",
});

defineTrailingSlashTests("trailing-slash (Next.js 15)", {
  nextVersion: "^15.0.0",
  reactVersion: "^18.0.0 || ^19.0.0",
});
