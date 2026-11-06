import { describe, it, expect } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { detectErrorPages } from "../src/adapter/astro_build_analyzer";
import {
  generateErrorPageRoutes,
  ManifestGenerator,
} from "../src/adapter/manifest_generator";
import type { AstroBuildOutput } from "../src/types/astro_types";
import type { ErrorPageInfo } from "../src/adapter/astro_build_analyzer";
import { assertValidRegex } from "@aws-amplifygen3/deployment-manifest/regex";

// --- Helpers ---

function createTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "astro-error-pages-test-"));
}

function cleanupDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}

// --- Unit Tests ---

describe("error page detection across dist layouts", () => {
  /**
   */

  describe("detectErrorPages with various dist layouts", () => {
    it("should detect only 404.html when only 404.html exists", () => {
      const tmpDir = createTmpDir();
      try {
        fs.writeFileSync(path.join(tmpDir, "404.html"), "<h1>Not Found</h1>");

        const pages = detectErrorPages(tmpDir);

        expect(pages).toHaveLength(1);
        expect(pages[0].statusCode).toBe(404);
        expect(pages[0].destFilename).toBe("404.html");
        expect(pages[0].sourcePath).toBe(path.join(tmpDir, "404.html"));
      } finally {
        cleanupDir(tmpDir);
      }
    });

    it("should detect only 500.html when only 500.html exists", () => {
      const tmpDir = createTmpDir();
      try {
        fs.writeFileSync(
          path.join(tmpDir, "500.html"),
          "<h1>Server Error</h1>",
        );

        const pages = detectErrorPages(tmpDir);

        expect(pages).toHaveLength(1);
        expect(pages[0].statusCode).toBe(500);
        expect(pages[0].destFilename).toBe("500.html");
        expect(pages[0].sourcePath).toBe(path.join(tmpDir, "500.html"));
      } finally {
        cleanupDir(tmpDir);
      }
    });

    it("should detect both when both 404.html and 500.html exist", () => {
      const tmpDir = createTmpDir();
      try {
        fs.writeFileSync(path.join(tmpDir, "404.html"), "<h1>Not Found</h1>");
        fs.writeFileSync(
          path.join(tmpDir, "500.html"),
          "<h1>Server Error</h1>",
        );

        const pages = detectErrorPages(tmpDir);

        expect(pages).toHaveLength(2);
        const codes = pages.map((p) => p.statusCode).sort();
        expect(codes).toEqual([404, 500]);
      } finally {
        cleanupDir(tmpDir);
      }
    });

    it("should return empty array when neither error page exists", () => {
      const tmpDir = createTmpDir();
      try {
        fs.writeFileSync(path.join(tmpDir, "index.html"), "<h1>Home</h1>");

        const pages = detectErrorPages(tmpDir);

        expect(pages).toHaveLength(0);
      } finally {
        cleanupDir(tmpDir);
      }
    });

    it("should return empty array for an empty directory", () => {
      const tmpDir = createTmpDir();
      try {
        const pages = detectErrorPages(tmpDir);

        expect(pages).toHaveLength(0);
      } finally {
        cleanupDir(tmpDir);
      }
    });

    it("should not detect error pages in nested directories", () => {
      const tmpDir = createTmpDir();
      try {
        const nestedDir = path.join(tmpDir, "pages", "errors");
        fs.mkdirSync(nestedDir, { recursive: true });
        fs.writeFileSync(
          path.join(nestedDir, "404.html"),
          "<h1>Nested 404</h1>",
        );
        fs.writeFileSync(
          path.join(nestedDir, "500.html"),
          "<h1>Nested 500</h1>",
        );

        const pages = detectErrorPages(tmpDir);

        // detectErrorPages only checks the dist root, not nested dirs
        expect(pages).toHaveLength(0);
      } finally {
        cleanupDir(tmpDir);
      }
    });

    it("should not detect non-error HTML files as error pages", () => {
      const tmpDir = createTmpDir();
      try {
        fs.writeFileSync(path.join(tmpDir, "index.html"), "<h1>Home</h1>");
        fs.writeFileSync(path.join(tmpDir, "about.html"), "<h1>About</h1>");
        fs.writeFileSync(path.join(tmpDir, "403.html"), "<h1>Forbidden</h1>");

        const pages = detectErrorPages(tmpDir);

        expect(pages).toHaveLength(0);
      } finally {
        cleanupDir(tmpDir);
      }
    });

    it("should detect error pages alongside other files in dist root", () => {
      const tmpDir = createTmpDir();
      try {
        fs.writeFileSync(path.join(tmpDir, "index.html"), "<h1>Home</h1>");
        fs.writeFileSync(path.join(tmpDir, "404.html"), "<h1>Not Found</h1>");
        fs.writeFileSync(path.join(tmpDir, "about.html"), "<h1>About</h1>");
        fs.mkdirSync(path.join(tmpDir, "_astro"));
        fs.writeFileSync(path.join(tmpDir, "_astro", "chunk.js"), "// js");

        const pages = detectErrorPages(tmpDir);

        expect(pages).toHaveLength(1);
        expect(pages[0].statusCode).toBe(404);
      } finally {
        cleanupDir(tmpDir);
      }
    });
  });

  describe("error page route generation in manifest", () => {
    it("should generate route with correct source regex for 404.html", () => {
      const errorPages: ErrorPageInfo[] = [
        {
          sourcePath: "/dist/404.html",
          destFilename: "404.html",
          statusCode: 404,
        },
      ];
      const routes = generateErrorPageRoutes(errorPages, "default");

      expect(routes).toHaveLength(1);
      expect(routes[0].source).toBe("^/404\\.html$");
    });

    it("should generate route with correct source regex for 500.html", () => {
      const errorPages: ErrorPageInfo[] = [
        {
          sourcePath: "/dist/500.html",
          destFilename: "500.html",
          statusCode: 500,
        },
      ];
      const routes = generateErrorPageRoutes(errorPages, "default");

      expect(routes).toHaveLength(1);
      expect(routes[0].source).toBe("^/500\\.html$");
    });

    it("should set target to static for error page routes", () => {
      const errorPages: ErrorPageInfo[] = [
        {
          sourcePath: "/dist/404.html",
          destFilename: "404.html",
          statusCode: 404,
        },
      ];
      const routes = generateErrorPageRoutes(errorPages, "default");

      expect(routes[0].target).toEqual({ kind: "static" });
    });

    it("should set correct statusCode on each route", () => {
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
      const routes = generateErrorPageRoutes(errorPages, "default");

      expect(routes[0].statusCode).toBe(404);
      expect(routes[1].statusCode).toBe(500);
    });

    it("should set fallback to compute with correct computeName", () => {
      const errorPages: ErrorPageInfo[] = [
        {
          sourcePath: "/dist/404.html",
          destFilename: "404.html",
          statusCode: 404,
        },
      ];
      const routes = generateErrorPageRoutes(errorPages, "my-compute");

      expect(routes[0].fallback).toEqual({
        kind: "compute",
        computeName: "my-compute",
      });
    });

    it("should return empty array when no error pages provided", () => {
      const routes = generateErrorPageRoutes([], "default");

      expect(routes).toHaveLength(0);
    });

    it("should produce regex that passes fancy-regex validation", () => {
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
      const routes = generateErrorPageRoutes(errorPages, "default");

      for (const route of routes) {
        expect(() => assertValidRegex(route.source)).not.toThrow();
      }
    });

    it("should produce regex that matches the error page filename", () => {
      const errorPages: ErrorPageInfo[] = [
        {
          sourcePath: "/dist/404.html",
          destFilename: "404.html",
          statusCode: 404,
        },
      ];
      const routes = generateErrorPageRoutes(errorPages, "default");
      const regex = new RegExp(routes[0].source);

      expect(regex.test("/404.html")).toBe(true);
      expect(regex.test("/404html")).toBe(false);
      expect(regex.test("/path/404.html")).toBe(false);
    });
  });

  describe("error page routes placement in full manifest", () => {
    it("should place error page routes before catch-all but after content routes", () => {
      const generator = new ManifestGenerator("default");
      const buildOutput: AstroBuildOutput = {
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
      };
      const errorPages: ErrorPageInfo[] = [
        {
          sourcePath: "/dist/404.html",
          destFilename: "404.html",
          statusCode: 404,
        },
      ];

      const manifest = generator.generate(
        buildOutput,
        errorPages,
        [],
        [],
        "ignore",
        false,
      );
      const routes = manifest.routes;

      // Find indices
      const catchAllIdx = routes.findIndex((r) => r.source === "^/.*$");
      const errorPageIdx = routes.findIndex((r) => r.statusCode === 404);
      const staticAssetIdx = routes.findIndex(
        (r) => r.source === "^/_astro/.*$",
      );

      // Error page should exist
      expect(errorPageIdx).toBeGreaterThan(-1);
      // Error page should be after static assets
      expect(errorPageIdx).toBeGreaterThan(staticAssetIdx);
      // Error page should be before catch-all
      expect(errorPageIdx).toBeLessThan(catchAllIdx);
    });

    it("should place both error page routes before catch-all", () => {
      const generator = new ManifestGenerator("default");
      const buildOutput: AstroBuildOutput = {
        buildMode: "static",
        pages: {},
        ssrRoutes: {},
        staticAssets: [],
        clientScripts: [],
        astroVersion: "5.x",
      };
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

      const manifest = generator.generate(
        buildOutput,
        errorPages,
        [],
        [],
        "ignore",
        false,
      );
      const routes = manifest.routes;

      const catchAllIdx = routes.findIndex((r) => r.source === "^/.*$");
      const error404Idx = routes.findIndex((r) => r.statusCode === 404);
      const error500Idx = routes.findIndex((r) => r.statusCode === 500);

      expect(error404Idx).toBeLessThan(catchAllIdx);
      expect(error500Idx).toBeLessThan(catchAllIdx);
    });
  });
});
