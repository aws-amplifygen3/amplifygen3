import { describe, it, expect, vi, beforeEach } from "vitest";
import { validateHostingManifest } from "@aws-amplifygen3/deployment-manifest";

vi.mock("node:fs");
vi.mock("fs-extra");
vi.mock("@opennextjs/aws/logger.js", () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import fs from "node:fs";
import type * as buildHelper from "@opennextjs/aws/build/helper.js";
import {
  detectErrorPages,
  generateHostingManifest,
} from "../../../src/opennext/createAmplifyBundle.js";

interface FilePresenceConfig {
  pages404: boolean;
  pages500: boolean;
  appNotFound: boolean;
}

const allFilePresenceCombinations: {
  name: string;
  config: FilePresenceConfig;
}[] = [
  {
    name: "none present",
    config: { pages404: false, pages500: false, appNotFound: false },
  },
  {
    name: "pages/404 only",
    config: { pages404: true, pages500: false, appNotFound: false },
  },
  {
    name: "pages/500 only",
    config: { pages404: false, pages500: true, appNotFound: false },
  },
  {
    name: "app/_not-found only",
    config: { pages404: false, pages500: false, appNotFound: true },
  },
  {
    name: "pages/404 + pages/500",
    config: { pages404: true, pages500: true, appNotFound: false },
  },
  {
    name: "pages/404 + app/_not-found",
    config: { pages404: true, pages500: false, appNotFound: true },
  },
  {
    name: "pages/500 + app/_not-found",
    config: { pages404: false, pages500: true, appNotFound: true },
  },
  {
    name: "all present",
    config: { pages404: true, pages500: true, appNotFound: true },
  },
];

const basePaths = ["", "/app", "/docs", "/v2", "/deep/nested/path"];

function mockFilePresence(
  appBuildOutputPath: string,
  config: FilePresenceConfig,
) {
  vi.mocked(fs.existsSync).mockImplementation((p: fs.PathLike) => {
    const filePath = String(p);
    if (filePath === `${appBuildOutputPath}/.next/server/app/_not-found.html`)
      return config.appNotFound;
    if (filePath === `${appBuildOutputPath}/.next/server/pages/404.html`)
      return config.pages404;
    if (filePath === `${appBuildOutputPath}/.next/server/pages/500.html`)
      return config.pages500;
    return false;
  });
}

describe("Error page detection correctness", () => {
  /**
   *
   * For any build output configuration (any combination of pages/404.html,
   * pages/500.html, and app/_not-found.html existing or not), detectErrorPages
   * shall return exactly one entry per error type that exists, with correct
   * statusCode, destFilename, and sourcePath. basePath does not affect detection.
   */
  beforeEach(() => {
    vi.resetAllMocks();
  });

  for (const { name, config } of allFilePresenceCombinations) {
    it(`[${name}] — returns correct entries`, () => {
      const appBuildOutputPath = "/app";
      mockFilePresence(appBuildOutputPath, config);

      const result = detectErrorPages(appBuildOutputPath);

      const has404Source = config.appNotFound || config.pages404;
      const has500Source = config.pages500;
      const expectedCount = (has404Source ? 1 : 0) + (has500Source ? 1 : 0);
      expect(result).toHaveLength(expectedCount);

      if (has404Source) {
        const entry404 = result.find((e) => e.statusCode === 404);
        expect(entry404).toBeDefined();
        expect(entry404!.destFilename).toBe("404.html");
        expect(entry404!.statusCode).toBe(404);

        if (config.appNotFound) {
          expect(entry404!.sourcePath).toBe(
            `${appBuildOutputPath}/.next/server/app/_not-found.html`,
          );
        } else {
          expect(entry404!.sourcePath).toBe(
            `${appBuildOutputPath}/.next/server/pages/404.html`,
          );
        }
      } else {
        expect(result.find((e) => e.statusCode === 404)).toBeUndefined();
      }

      if (has500Source) {
        const entry500 = result.find((e) => e.statusCode === 500);
        expect(entry500).toBeDefined();
        expect(entry500!.destFilename).toBe("500.html");
        expect(entry500!.statusCode).toBe(500);
        expect(entry500!.sourcePath).toBe(
          `${appBuildOutputPath}/.next/server/pages/500.html`,
        );
      } else {
        expect(result.find((e) => e.statusCode === 500)).toBeUndefined();
      }

      expect(
        result.filter((e) => e.statusCode === 404).length,
      ).toBeLessThanOrEqual(1);
      expect(
        result.filter((e) => e.statusCode === 500).length,
      ).toBeLessThanOrEqual(1);
    });
  }
});

describe("App Router preference for 404", () => {
  /**
   *
   * For any build output where both pages/404.html and app/_not-found.html exist,
   * detectErrorPages shall return exactly one 404 entry whose sourcePath ends
   * with app/_not-found.html.
   */
  beforeEach(() => {
    vi.resetAllMocks();
  });

  const configsWithBothPresent = allFilePresenceCombinations.filter(
    ({ config }) => config.pages404 && config.appNotFound,
  );

  for (const { name, config } of configsWithBothPresent) {
    it(`[${name}] — prefers app/_not-found.html`, () => {
      const appBuildOutputPath = "/app";
      mockFilePresence(appBuildOutputPath, config);

      const result = detectErrorPages(appBuildOutputPath);

      const entries404 = result.filter((e) => e.statusCode === 404);
      expect(entries404).toHaveLength(1);
      expect(entries404[0].sourcePath).toMatch(/app\/_not-found\.html$/);
    });
  }
});

function makeMockOptions(
  overrides?: Partial<buildHelper.BuildOptions>,
): buildHelper.BuildOptions {
  return {
    appPath: "/app",
    outputDir: "/app/.open-next",
    appBuildOutputPath: "/app",
    monorepoRoot: "/app",
    ...overrides,
  } as buildHelper.BuildOptions;
}

function mockManifestFs(config: FilePresenceConfig, basePath?: string) {
  vi.mocked(fs.existsSync).mockImplementation((p: fs.PathLike) => {
    const filePath = String(p);
    if (filePath.includes("app/_not-found.html")) return config.appNotFound;
    if (filePath.includes("pages/404.html")) return config.pages404;
    if (filePath.includes("pages/500.html")) return config.pages500;
    if (filePath.includes("required-server-files.json")) return !!basePath;
    if (filePath.includes("app-path-routes-manifest.json")) return false;
    return false;
  });
  if (basePath) {
    vi.mocked(fs.readFileSync).mockReturnValue(
      JSON.stringify({ config: { basePath } }),
    );
  }
}

describe("Error route generation correctness", () => {
  /**
   *
   * For any detected error page and any basePath, the generated RouteConfiguration
   * shall have: source matching ^{basePath}/{destFilename}$ with dot escaped,
   * target of { kind: "static" }, correct statusCode, and fallback of
   * { kind: "compute", computeName: "default" }.
   */
  beforeEach(() => {
    vi.resetAllMocks();
  });

  for (const { name, config } of allFilePresenceCombinations) {
    for (const basePath of basePaths) {
      it(`[${name}] basePath="${basePath}" — error routes have correct fields`, () => {
        mockManifestFs(config, basePath || undefined);

        const options = makeMockOptions();
        const manifest = generateHostingManifest(
          options,
          "default",
          detectErrorPages(options.appBuildOutputPath),
        );
        const errorRoutes = manifest.routes.filter(
          (r) => r.statusCode === 404 || r.statusCode === 500,
        );

        const has404 = config.appNotFound || config.pages404;
        const has500 = config.pages500;
        const expectedCount = (has404 ? 1 : 0) + (has500 ? 1 : 0);
        expect(errorRoutes).toHaveLength(expectedCount);

        for (const route of errorRoutes) {
          const destFilename =
            route.statusCode === 404 ? "404\\.html" : "500\\.html";
          expect(route.source).toBe(`^${basePath}/${destFilename}$`);
          expect(route.target).toEqual({ kind: "static" });
          expect(route.fallback).toEqual({
            kind: "compute",
            computeName: "default",
          });
        }
      });
    }
  }
});

describe("Error routes precede catch-all fallback", () => {
  /**
   *
   * For any hosting manifest that contains error page routes, all error page
   * routes shall appear at a lower index than the catch-all route.
   */
  beforeEach(() => {
    vi.resetAllMocks();
  });

  const configsWithErrorPages = allFilePresenceCombinations.filter(
    ({ config }) => config.appNotFound || config.pages404 || config.pages500,
  );

  for (const { name, config } of configsWithErrorPages) {
    for (const basePath of basePaths) {
      it(`[${name}] basePath="${basePath}" — error routes before catch-all`, () => {
        mockManifestFs(config, basePath || undefined);

        const options = makeMockOptions();
        const manifest = generateHostingManifest(
          options,
          "default",
          detectErrorPages(options.appBuildOutputPath),
        );

        const catchAllIndex = manifest.routes.findIndex(
          (r) => r.source === "^/.*$",
        );
        expect(catchAllIndex).toBeGreaterThan(-1);

        const errorRoutes = manifest.routes.filter(
          (r) => r.statusCode === 404 || r.statusCode === 500,
        );
        for (const route of errorRoutes) {
          const idx = manifest.routes.indexOf(route);
          expect(idx).toBeLessThan(catchAllIndex);
        }
      });
    }
  }
});

describe("Manifest validation with error routes", () => {
  /**
   *
   * For any combination of error page presence and basePath, the manifest
   * produced by generateHostingManifest shall pass validateHostingManifest
   * without throwing, and all error route source fields shall be valid regex.
   */
  beforeEach(() => {
    vi.resetAllMocks();
  });

  for (const { name, config } of allFilePresenceCombinations) {
    for (const basePath of basePaths) {
      it(`[${name}] basePath="${basePath}" — manifest validates and sources are valid regex`, () => {
        mockManifestFs(config, basePath || undefined);

        const options = makeMockOptions();
        const manifest = generateHostingManifest(
          options,
          "default",
          detectErrorPages(options.appBuildOutputPath),
        );

        expect(() => validateHostingManifest(manifest)).not.toThrow();

        const errorRoutes = manifest.routes.filter(
          (r) => r.statusCode === 404 || r.statusCode === 500,
        );
        for (const route of errorRoutes) {
          expect(() => new RegExp(route.source)).not.toThrow();
        }
      });
    }
  }
});

describe("Existing routes unaffected by error page addition", () => {
  /**
   *
   * For any basePath, the non-error routes in the manifest shall be identical
   * in content and order regardless of whether error pages are detected.
   */
  beforeEach(() => {
    vi.resetAllMocks();
  });

  const noErrorConfig: FilePresenceConfig = {
    pages404: false,
    pages500: false,
    appNotFound: false,
  };
  const allErrorConfig: FilePresenceConfig = {
    pages404: true,
    pages500: true,
    appNotFound: true,
  };

  for (const basePath of basePaths) {
    it(`basePath="${basePath}" — non-error routes identical with and without error pages`, () => {
      mockManifestFs(noErrorConfig, basePath || undefined);
      const options = makeMockOptions();
      const manifestWithout = generateHostingManifest(
        options,
        "default",
        detectErrorPages(options.appBuildOutputPath),
      );

      vi.resetAllMocks();
      mockManifestFs(allErrorConfig, basePath || undefined);
      const manifestWith = generateHostingManifest(
        options,
        "default",
        detectErrorPages(options.appBuildOutputPath),
      );

      const nonErrorWithout = manifestWithout.routes.filter(
        (r) => !r.statusCode,
      );
      const nonErrorWith = manifestWith.routes.filter((r) => !r.statusCode);

      expect(nonErrorWith).toEqual(nonErrorWithout);
    });
  }
});
