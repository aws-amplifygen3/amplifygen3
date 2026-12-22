import { describe, it, expect } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import {
  validateComputeBundleSize,
  validateStaticAssetSizes,
  COMPUTE_BUNDLE_SIZE_LIMIT,
  STATIC_ASSET_SIZE_LIMIT,
} from "../src/adapter/size_validator";
import { detectErrorPages } from "../src/adapter/astro_build_analyzer";
import { generateErrorPageRoutes } from "../src/adapter/manifest_generator";

// --- Helpers ---

function createTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "astro-test-"));
}

function cleanupDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}

function writeFileWithSize(filePath: string, sizeBytes: number): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const fd = fs.openSync(filePath, "w");
  if (sizeBytes > 0) {
    // Write a single byte at the desired offset to create a sparse file of the right size
    fs.writeSync(fd, Buffer.alloc(1), 0, 1, sizeBytes - 1);
  }
  fs.closeSync(fd);
}

// --- Unit Tests ---

describe("build robustness", () => {
  describe("output directory cleanup removes stale files", () => {
    it("rmSync + mkdirSync pattern removes stale files and creates fresh directory", () => {
      const tmpDir = createTmpDir();
      try {
        const outputDir = path.join(tmpDir, "output");
        fs.mkdirSync(outputDir, { recursive: true });

        // Create stale files
        fs.writeFileSync(path.join(outputDir, "stale.txt"), "old content");
        fs.mkdirSync(path.join(outputDir, "subdir"));
        fs.writeFileSync(
          path.join(outputDir, "subdir", "nested.txt"),
          "nested",
        );

        // Simulate cleanup pattern from the integration's astro:build:done hook
        fs.rmSync(outputDir, { recursive: true, force: true });
        fs.mkdirSync(outputDir, { recursive: true });

        // Verify stale files are gone
        const entries = fs.readdirSync(outputDir);
        expect(entries).toHaveLength(0);
        expect(fs.existsSync(path.join(outputDir, "stale.txt"))).toBe(false);
        expect(fs.existsSync(path.join(outputDir, "subdir"))).toBe(false);
      } finally {
        cleanupDir(tmpDir);
      }
    });

    it("rmSync with force: true does not throw when directory does not exist", () => {
      const nonExistent = path.join(
        os.tmpdir(),
        "astro-test-nonexistent-" + Date.now(),
      );
      expect(() => {
        fs.rmSync(nonExistent, { recursive: true, force: true });
      }).not.toThrow();
    });
  });

  describe("validateComputeBundleSize", () => {
    it("should pass when total size is below the limit", () => {
      const tmpDir = createTmpDir();
      try {
        // Create files totaling less than the limit (use a small custom limit for testing)
        writeFileWithSize(path.join(tmpDir, "file1.js"), 1024);
        writeFileWithSize(path.join(tmpDir, "file2.js"), 2048);

        expect(() => validateComputeBundleSize(tmpDir, 10000)).not.toThrow();
      } finally {
        cleanupDir(tmpDir);
      }
    });

    it("should pass when total size equals the limit", () => {
      const tmpDir = createTmpDir();
      try {
        writeFileWithSize(path.join(tmpDir, "file.js"), 5000);

        expect(() => validateComputeBundleSize(tmpDir, 5000)).not.toThrow();
      } finally {
        cleanupDir(tmpDir);
      }
    });

    it("should throw when total size exceeds the limit", () => {
      const tmpDir = createTmpDir();
      try {
        writeFileWithSize(path.join(tmpDir, "file1.js"), 3000);
        writeFileWithSize(path.join(tmpDir, "file2.js"), 3000);

        expect(() => validateComputeBundleSize(tmpDir, 5000)).toThrow(
          /Compute bundle size validation failed/,
        );
      } finally {
        cleanupDir(tmpDir);
      }
    });

    it("passes a 300 MB bundle under the default limit", () => {
      const tmpDir = createTmpDir();
      try {
        writeFileWithSize(path.join(tmpDir, "big.js"), 300 * 1024 * 1024);

        expect(() => validateComputeBundleSize(tmpDir)).not.toThrow();
      } finally {
        cleanupDir(tmpDir);
      }
    });

    it("should include actual size and limit in error message", () => {
      const tmpDir = createTmpDir();
      try {
        writeFileWithSize(path.join(tmpDir, "big.js"), 600 * 1024 * 1024);

        expect(() => validateComputeBundleSize(tmpDir)).toThrow(/512 MB limit/);
      } finally {
        cleanupDir(tmpDir);
      }
    });

    it("should recursively sum sizes in subdirectories", () => {
      const tmpDir = createTmpDir();
      try {
        writeFileWithSize(path.join(tmpDir, "a", "file1.js"), 3000);
        writeFileWithSize(path.join(tmpDir, "b", "file2.js"), 3000);

        // Total is 6000, limit is 5000 → should throw
        expect(() => validateComputeBundleSize(tmpDir, 5000)).toThrow(
          /Compute bundle size validation failed/,
        );
      } finally {
        cleanupDir(tmpDir);
      }
    });
  });

  describe("validateStaticAssetSizes", () => {
    it("should pass when all files are below the limit", () => {
      const tmpDir = createTmpDir();
      try {
        writeFileWithSize(path.join(tmpDir, "image.png"), 1024);
        writeFileWithSize(path.join(tmpDir, "style.css"), 2048);

        expect(() => validateStaticAssetSizes(tmpDir, 10000)).not.toThrow();
      } finally {
        cleanupDir(tmpDir);
      }
    });

    it("should throw for individual files exceeding the limit", () => {
      const tmpDir = createTmpDir();
      try {
        writeFileWithSize(path.join(tmpDir, "small.png"), 1024);
        writeFileWithSize(path.join(tmpDir, "huge.bin"), 15000);

        expect(() => validateStaticAssetSizes(tmpDir, 10000)).toThrow(
          /Static asset size validation failed/,
        );
      } finally {
        cleanupDir(tmpDir);
      }
    });

    it("should include file path in error message", () => {
      const tmpDir = createTmpDir();
      try {
        const bigFile = path.join(tmpDir, "oversized.bin");
        writeFileWithSize(bigFile, 15000);

        try {
          validateStaticAssetSizes(tmpDir, 10000);
          expect.fail("Should have thrown");
        } catch (err) {
          expect((err as Error).message).toContain("oversized.bin");
        }
      } finally {
        cleanupDir(tmpDir);
      }
    });

    it("should recursively check files in subdirectories", () => {
      const tmpDir = createTmpDir();
      try {
        writeFileWithSize(path.join(tmpDir, "sub", "deep", "big.bin"), 15000);

        expect(() => validateStaticAssetSizes(tmpDir, 10000)).toThrow(
          /Static asset size validation failed/,
        );
      } finally {
        cleanupDir(tmpDir);
      }
    });

    it("should pass when file size equals the limit", () => {
      const tmpDir = createTmpDir();
      try {
        writeFileWithSize(path.join(tmpDir, "exact.bin"), 10000);

        expect(() => validateStaticAssetSizes(tmpDir, 10000)).not.toThrow();
      } finally {
        cleanupDir(tmpDir);
      }
    });
  });

  describe("detectErrorPages", () => {
    it("should return 404 entry when 404.html exists", () => {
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

    it("should return 500 entry when 500.html exists", () => {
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

    it("should return both entries when both 404.html and 500.html exist", () => {
      const tmpDir = createTmpDir();
      try {
        fs.writeFileSync(path.join(tmpDir, "404.html"), "<h1>Not Found</h1>");
        fs.writeFileSync(
          path.join(tmpDir, "500.html"),
          "<h1>Server Error</h1>",
        );

        const pages = detectErrorPages(tmpDir);
        expect(pages).toHaveLength(2);
        expect(pages.find((p) => p.statusCode === 404)).toBeDefined();
        expect(pages.find((p) => p.statusCode === 500)).toBeDefined();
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
  });

  describe("error page route generation", () => {
    it("should generate route with correct source regex for 404", () => {
      const routes = generateErrorPageRoutes(
        [
          {
            sourcePath: "/dist/404.html",
            destFilename: "404.html",
            statusCode: 404,
          },
        ],
        "default",
      );

      expect(routes).toHaveLength(1);
      expect(routes[0].source).toBe("^/404\\.html$");
    });

    it("should generate route with correct source regex for 500", () => {
      const routes = generateErrorPageRoutes(
        [
          {
            sourcePath: "/dist/500.html",
            destFilename: "500.html",
            statusCode: 500,
          },
        ],
        "default",
      );

      expect(routes).toHaveLength(1);
      expect(routes[0].source).toBe("^/500\\.html$");
    });

    it("should set target to static", () => {
      const routes = generateErrorPageRoutes(
        [
          {
            sourcePath: "/dist/404.html",
            destFilename: "404.html",
            statusCode: 404,
          },
        ],
        "default",
      );

      expect(routes[0].target).toEqual({ kind: "static" });
    });

    it("should set correct statusCode on the route", () => {
      const routes = generateErrorPageRoutes(
        [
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
        "default",
      );

      expect(routes[0].statusCode).toBe(404);
      expect(routes[1].statusCode).toBe(500);
    });

    it("should set fallback to compute with correct computeName", () => {
      const routes = generateErrorPageRoutes(
        [
          {
            sourcePath: "/dist/404.html",
            destFilename: "404.html",
            statusCode: 404,
          },
        ],
        "my-compute",
      );

      expect(routes[0].fallback).toEqual({
        kind: "compute",
        computeName: "my-compute",
      });
    });
  });

  describe("proxy-entrypoint resolution paths", () => {
    it("should resolve proxy-entrypoint.ts from dist/bundle/runtime/", () => {
      const tmpDir = createTmpDir();
      try {
        // Simulate published package layout: dist/adapter/ is __dirname,
        // dist/bundle/runtime/ has the .ts source file
        const adapterDir = path.join(tmpDir, "dist", "adapter");
        const bundleRuntime = path.join(tmpDir, "dist", "bundle", "runtime");
        fs.mkdirSync(adapterDir, { recursive: true });
        fs.mkdirSync(bundleRuntime, { recursive: true });

        fs.writeFileSync(
          path.join(bundleRuntime, "proxy-entrypoint.ts"),
          'startProxy({ serverEntry: "./server.js" });\n',
        );

        // Replicate the searchPaths from createEntrypoint
        const searchPaths = [
          path.join("runtime"),
          path.join("..", "src", "runtime"),
          path.join("..", "runtime"),
          path.join("..", "bundle", "runtime"),
          path.join("..", "..", "src", "runtime"),
        ];

        const candidates = searchPaths.map((rel) =>
          path.join(adapterDir, rel, "proxy-entrypoint.ts"),
        );
        const found = candidates.find((c) => fs.existsSync(c));

        expect(found).toBeDefined();
        expect(found).toBe(path.join(bundleRuntime, "proxy-entrypoint.ts"));
      } finally {
        cleanupDir(tmpDir);
      }
    });

    it("should resolve proxy-entrypoint.ts from src/runtime/ (workspace layout)", () => {
      const tmpDir = createTmpDir();
      try {
        // Simulate workspace layout: dist/adapter/ is __dirname,
        // src/runtime/ has the .ts source (two levels up)
        const adapterDir = path.join(tmpDir, "dist", "adapter");
        const srcRuntime = path.join(tmpDir, "src", "runtime");
        fs.mkdirSync(adapterDir, { recursive: true });
        fs.mkdirSync(srcRuntime, { recursive: true });

        fs.writeFileSync(
          path.join(srcRuntime, "proxy-entrypoint.ts"),
          'startProxy({ serverEntry: "./server.js" });\n',
        );

        const searchPaths = [
          path.join("runtime"),
          path.join("..", "src", "runtime"),
          path.join("..", "runtime"),
          path.join("..", "bundle", "runtime"),
          path.join("..", "..", "src", "runtime"),
        ];

        const candidates = searchPaths.map((rel) =>
          path.join(adapterDir, rel, "proxy-entrypoint.ts"),
        );
        const found = candidates.find((c) => fs.existsSync(c));

        expect(found).toBeDefined();
        expect(found).toBe(path.join(srcRuntime, "proxy-entrypoint.ts"));
      } finally {
        cleanupDir(tmpDir);
      }
    });

    it("should not resolve when only .js files exist (old broken state)", () => {
      const tmpDir = createTmpDir();
      try {
        const adapterDir = path.join(tmpDir, "dist", "adapter");
        const distRuntime = path.join(tmpDir, "dist", "runtime");
        fs.mkdirSync(adapterDir, { recursive: true });
        fs.mkdirSync(distRuntime, { recursive: true });

        // Only .js — no .ts source
        fs.writeFileSync(
          path.join(distRuntime, "proxy-entrypoint.js"),
          "// compiled JS only",
        );

        const searchPaths = [
          path.join("runtime"),
          path.join("..", "src", "runtime"),
          path.join("..", "runtime"),
          path.join("..", "bundle", "runtime"),
          path.join("..", "..", "src", "runtime"),
        ];

        const candidates = searchPaths.map((rel) =>
          path.join(adapterDir, rel, "proxy-entrypoint.ts"),
        );
        const found = candidates.find((c) => fs.existsSync(c));

        expect(found).toBeUndefined();
      } finally {
        cleanupDir(tmpDir);
      }
    });
  });
});
