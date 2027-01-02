import { describe, it, expect, vi, beforeEach } from "vitest";

// Mock dependencies before imports
vi.mock("node:fs");
vi.mock("fs-extra");
vi.mock("@opennextjs/aws/logger.js", () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("@aws-amplifygen3/deployment-manifest", () => ({
  validateHostingManifest: vi.fn((m: any) => m),
}));
vi.mock("@aws-amplifygen3/nodejs-server-runtime/builder", () => ({
  bundleProxyEntrypoint: vi.fn(async () => {}),
}));
vi.mock("esbuild", () => ({
  build: vi.fn(async () => {}),
}));

import fs from "node:fs";
import path from "node:path";
import fsExtra from "fs-extra";
import { build as esbuildBuild } from "esbuild";
import {
  copyErrorPages,
  copyPrerenderedPages,
  createAmplifyBundle,
  detectErrorPages,
  detectPrerenderedPages,
  generateHostingManifest,
  readImageSettings,
  validateCacheControl,
  validateComputeBundleSize,
  validateStaticAssetSizes,
} from "../../src/opennext/createAmplifyBundle.js";
import { makeMockOptions } from "./helpers/mock-options.js";
import type {
  ErrorPageInfo,
  PrerenderedPageInfo,
} from "../../src/opennext/createAmplifyBundle.js";

function setupHappyPathMocks(overrides?: {
  existsSync?: (p: string) => boolean | undefined;
  readFileSync?: (p: string) => string | undefined;
}) {
  vi.mocked(fs.existsSync).mockImplementation((p: fs.PathLike) => {
    const filePath = String(p);
    const custom = overrides?.existsSync?.(filePath);
    if (custom !== undefined) return custom;
    if (filePath.includes(".open-next/assets")) return true;
    if (filePath.includes("server-functions")) return true;
    if (filePath.includes("server.js")) return true;
    if (filePath.includes("proxy.js")) return true;
    if (filePath.includes(".amplify/static")) return true;
    // The server runtime bundler is mocked to a no-op, so the compute entrypoints
    // are never actually written; report them as present so the build-time
    // "compute entrypoint exists" assertion passes on the happy path.
    if (filePath.includes(".amplify/compute/default/index.js")) return true;
    if (filePath.includes(".amplify/compute/middleware/index.js")) return true;
    if (filePath.includes("middleware-adapter.ts")) return true;
    if (filePath.includes("middleware-http-server.ts")) return true;
    if (filePath.includes("middleware-proxy-entrypoint.ts")) return true;
    if (filePath.includes("isr-cache-handler.cjs")) return true;
    if (filePath.includes("app-path-routes-manifest.json")) return false;
    if (filePath.includes("required-server-files.json")) return false;
    return false;
  });

  vi.mocked(fs.readdirSync).mockReturnValue([] as any);
  vi.mocked(fs.statSync).mockReturnValue({ size: 0 } as any);

  const defaultServerJs =
    "const nextConfig = {};\n" +
    "process.env.__NEXT_PRIVATE_STANDALONE_CONFIG = JSON.stringify(nextConfig)\n";
  vi.mocked(fs.readFileSync).mockImplementation((p: any, _encoding?: any) => {
    const filePath = String(p);
    const custom = overrides?.readFileSync?.(filePath);
    if (custom !== undefined) return custom;
    if (filePath.includes("server.js")) return defaultServerJs;
    return "";
  });
}

describe("createAmplifyBundle", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  describe("T1.1 - throws when static assets source dir does not exist", () => {
    it("should throw indicating static assets were not produced", async () => {
      const options = makeMockOptions();

      vi.mocked(fs.existsSync).mockReturnValue(false);

      await expect(createAmplifyBundle(options)).rejects.toThrow(
        "Static asset copy failed",
      );
    });
  });

  describe("T1.2 - copies static assets when source exists", () => {
    it("should call fsExtra.copySync with correct source and destination", async () => {
      const options = makeMockOptions();
      setupHappyPathMocks();

      await createAmplifyBundle(options);

      expect(fsExtra.copySync).toHaveBeenCalledWith(
        "/app/.open-next/assets",
        "/app/.amplify/static",
      );
    });
  });

  describe("throws when computeSource is missing", () => {
    it("should throw a clear error when server-functions directory does not exist", async () => {
      const options = makeMockOptions();
      setupHappyPathMocks({
        existsSync: (p) => {
          if (p.includes("server-functions")) return false;
          return undefined;
        },
      });

      await expect(createAmplifyBundle(options)).rejects.toThrow(
        /Compute bundling failed: server function directory not found/,
      );
    });
  });

  describe("T4.1 - passes when staticAssets dir exists in output", () => {
    it("should complete without error when staticAssets directory exists", async () => {
      const options = makeMockOptions();
      setupHappyPathMocks();

      await expect(createAmplifyBundle(options)).resolves.not.toThrow();
    });
  });

  describe("T4.2 - throws when staticAssets dir missing from output", () => {
    it("should throw identifying the missing static assets path", async () => {
      const options = makeMockOptions();
      setupHappyPathMocks({
        existsSync: (p) => {
          if (p.includes(".amplify/static")) return false;
          return undefined;
        },
      });

      await expect(createAmplifyBundle(options)).rejects.toThrow(
        /declared in manifest does not exist in output/,
      );
    });
  });

  describe("T2.1 - removes stale files from previous build", () => {
    it("should call fs.rmSync on the output directory before writing", async () => {
      const options = makeMockOptions();
      setupHappyPathMocks();

      await createAmplifyBundle(options);

      expect(fs.rmSync).toHaveBeenCalledWith("/app/.amplify", {
        recursive: true,
        force: true,
      });
    });
  });

  describe("T2.2 - creates output directory when it doesn't exist", () => {
    it("should call fs.mkdirSync to create the output directory", async () => {
      const options = makeMockOptions();
      setupHappyPathMocks();

      await createAmplifyBundle(options);

      expect(fs.mkdirSync).toHaveBeenCalledWith("/app/.amplify", {
        recursive: true,
      });
    });
  });

  describe("T2.3 - cleans and recreates output directory", () => {
    it("should call rmSync before mkdirSync", async () => {
      const options = makeMockOptions();
      const callOrder: string[] = [];

      vi.mocked(fs.rmSync).mockImplementation(() => {
        callOrder.push("rmSync");
      });
      vi.mocked(fs.mkdirSync).mockImplementation(() => {
        callOrder.push("mkdirSync");
        return undefined;
      });
      setupHappyPathMocks();

      await createAmplifyBundle(options);

      const rmIdx = callOrder.indexOf("rmSync");
      const mkIdx = callOrder.indexOf("mkdirSync");
      expect(rmIdx).toBeLessThan(mkIdx);
    });
  });

  describe("T5.1 - descriptive error on EACCES copy failure", () => {
    it("should throw error including source, dest, and 'permission denied'", async () => {
      const options = makeMockOptions();

      vi.mocked(fs.existsSync).mockImplementation((p: fs.PathLike) => {
        const filePath = String(p);
        if (filePath.includes(".open-next/assets")) return true;
        return false;
      });

      const err = new Error(
        "EACCES: permission denied, open '/app/.open-next/assets/file.js'",
      );
      (err as any).code = "EACCES";
      vi.mocked(fsExtra.copySync).mockImplementation(() => {
        throw err;
      });

      await expect(createAmplifyBundle(options)).rejects.toThrow(
        /\/app\/\.open-next\/assets/,
      );
      await expect(createAmplifyBundle(options)).rejects.toThrow(
        /\/app\/\.amplify\/static/,
      );
      await expect(createAmplifyBundle(options)).rejects.toThrow(
        /permission denied/,
      );
    });
  });

  describe("T5.2 - descriptive error on ENOSPC copy failure", () => {
    it("should throw error including source, dest, and 'no space'", async () => {
      const options = makeMockOptions();

      vi.mocked(fs.existsSync).mockImplementation((p: fs.PathLike) => {
        const filePath = String(p);
        if (filePath.includes(".open-next/assets")) return true;
        return false;
      });

      const err = new Error("ENOSPC: no space left on device");
      (err as any).code = "ENOSPC";
      vi.mocked(fsExtra.copySync).mockImplementation(() => {
        throw err;
      });

      await expect(createAmplifyBundle(options)).rejects.toThrow(
        /\/app\/\.open-next\/assets/,
      );
      await expect(createAmplifyBundle(options)).rejects.toThrow(
        /\/app\/\.amplify\/static/,
      );
      await expect(createAmplifyBundle(options)).rejects.toThrow(/no space/);
    });
  });

  describe("T5.3 - no manifest written when copy fails", () => {
    it("should not call fs.writeFileSync when copySync throws", async () => {
      const options = makeMockOptions();

      vi.mocked(fs.existsSync).mockImplementation((p: fs.PathLike) => {
        const filePath = String(p);
        if (filePath.includes(".open-next/assets")) return true;
        return false;
      });

      vi.mocked(fsExtra.copySync).mockImplementation(() => {
        throw new Error("generic copy failure");
      });

      await expect(createAmplifyBundle(options)).rejects.toThrow();
      expect(fs.writeFileSync).not.toHaveBeenCalled();
    });
  });

  describe("T6.1 - default route pattern when no basePath", () => {
    it("should use ^/_next/static/.*$ when no basePath configured", async () => {
      const options = makeMockOptions();
      setupHappyPathMocks();

      await createAmplifyBundle(options);

      const writeCall = vi
        .mocked(fs.writeFileSync)
        .mock.calls.find((call) =>
          String(call[0]).includes("deployment-manifest.json"),
        );
      expect(writeCall).toBeDefined();
      const manifest = JSON.parse(String(writeCall![1]));
      const staticRoute = manifest.routes.find((r: any) =>
        r.source.includes("_next/static"),
      );
      expect(staticRoute.source).toBe("^/_next/static/.*$");
    });
  });

  describe("T6.2 - route includes basePath prefix", () => {
    it("should use ^/myapp/_next/static/.*$ when basePath is /myapp", async () => {
      const options = makeMockOptions();
      setupHappyPathMocks({
        existsSync: (p) => {
          if (p.includes("required-server-files.json")) return true;
          return undefined;
        },
        readFileSync: (p) => {
          if (p.includes("required-server-files.json")) {
            return JSON.stringify({ config: { basePath: "/myapp" } });
          }
          return undefined;
        },
      });

      await createAmplifyBundle(options);

      const writeCall = vi
        .mocked(fs.writeFileSync)
        .mock.calls.find((call) =>
          String(call[0]).includes("deployment-manifest.json"),
        );
      expect(writeCall).toBeDefined();
      const manifest = JSON.parse(String(writeCall![1]));
      const staticRoute = manifest.routes.find((r: any) =>
        r.source.includes("_next/static"),
      );
      expect(staticRoute.source).toBe("^/myapp/_next/static/.*$");
    });
  });

  describe("T6.3 - cache-control applied to basePath-prefixed route", () => {
    it("should have correct cache-control on basePath-prefixed static route", async () => {
      const options = makeMockOptions();
      setupHappyPathMocks({
        existsSync: (p) => {
          if (p.includes("required-server-files.json")) return true;
          return undefined;
        },
        readFileSync: (p) => {
          if (p.includes("required-server-files.json")) {
            return JSON.stringify({ config: { basePath: "/myapp" } });
          }
          return undefined;
        },
      });

      await createAmplifyBundle(options);

      const writeCall = vi
        .mocked(fs.writeFileSync)
        .mock.calls.find((call) =>
          String(call[0]).includes("deployment-manifest.json"),
        );
      expect(writeCall).toBeDefined();
      const manifest = JSON.parse(String(writeCall![1]));
      const staticRoute = manifest.routes.find((r: any) =>
        r.source.includes("_next/static"),
      );
      expect(staticRoute.target.cacheControl).toBe(
        "public, max-age=31536000, immutable",
      );
    });
  });
});

describe("validateCacheControl", () => {
  describe("T3.1 - accepts valid cache-control with immutable", () => {
    it("should not throw for 'public, max-age=31536000, immutable'", () => {
      expect(() =>
        validateCacheControl(
          "public, max-age=31536000, immutable",
          "^/_next/static/.*$",
        ),
      ).not.toThrow();
    });
  });

  describe("T3.2 - accepts valid cache-control without immutable", () => {
    it("should not throw for 'public, max-age=3600'", () => {
      expect(() =>
        validateCacheControl("public, max-age=3600", "^/.*$"),
      ).not.toThrow();
    });
  });

  describe("T3.3 - rejects malformed cache-control (typo)", () => {
    it("should throw identifying the invalid directive 'pubic'", () => {
      expect(() =>
        validateCacheControl("pubic, max-age=31536000", "^/_next/static/.*$"),
      ).toThrow(/Invalid cache-control directive "pubic"/);
    });
  });

  describe("T3.4 - rejects empty cache-control string", () => {
    it("should throw indicating empty/invalid value", () => {
      expect(() => validateCacheControl("", "^/_next/static/.*$")).toThrow(
        /Empty cache-control value/,
      );
    });
  });
});

describe("validateComputeBundleSize", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  const MB = 1024 * 1024;

  it("should throw when compute dir exceeds 512 MB", () => {
    vi.mocked(fs.readdirSync).mockReturnValue([
      { name: "big.js", isDirectory: () => false },
    ] as any);
    vi.mocked(fs.statSync).mockReturnValue({ size: 520 * MB } as any);

    expect(() => validateComputeBundleSize("/compute")).toThrow(
      /Compute bundle size validation failed/,
    );
  });

  it("should not throw when compute dir is under 512 MB", () => {
    vi.mocked(fs.readdirSync).mockReturnValue([
      { name: "small.js", isDirectory: () => false },
    ] as any);
    vi.mocked(fs.statSync).mockReturnValue({ size: 100 * MB } as any);

    expect(() => validateComputeBundleSize("/compute")).not.toThrow();
  });

  it("should not throw for a 300 MB compute dir", () => {
    vi.mocked(fs.readdirSync).mockReturnValue([
      { name: "big.js", isDirectory: () => false },
    ] as any);
    vi.mocked(fs.statSync).mockReturnValue({ size: 300 * MB } as any);

    expect(() => validateComputeBundleSize("/compute")).not.toThrow();
  });
});

describe("validateStaticAssetSizes", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  const MB = 1024 * 1024;

  it("should throw when any file exceeds 100 MB", () => {
    vi.mocked(fs.readdirSync).mockReturnValue([
      { name: "huge.bin", isDirectory: () => false },
    ] as any);
    vi.mocked(fs.statSync).mockReturnValue({ size: 150 * MB } as any);

    expect(() => validateStaticAssetSizes("/static")).toThrow(
      /Static asset size validation failed/,
    );
  });

  it("should not throw when all files are under 100 MB", () => {
    vi.mocked(fs.readdirSync).mockReturnValue([
      { name: "ok.js", isDirectory: () => false },
    ] as any);
    vi.mocked(fs.statSync).mockReturnValue({ size: 50 * MB } as any);

    expect(() => validateStaticAssetSizes("/static")).not.toThrow();
  });
});

describe("createAmplifyBundle - schema validation and file copies", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("should call validateHostingManifest before writing manifest", async () => {
    const options = makeMockOptions();
    setupHappyPathMocks();

    await createAmplifyBundle(options);

    const writeCalls = vi.mocked(fs.writeFileSync).mock.calls;
    const manifestWrite = writeCalls.find((call) =>
      String(call[0]).includes("deployment-manifest.json"),
    );
    expect(manifestWrite).toBeDefined();
    const manifest = JSON.parse(String(manifestWrite![1]));
    expect(manifest.version).toBe(1);
    expect(manifest.compute).toBeDefined();
  });

  it("should copy standalone server.js into compute directory as server.js", async () => {
    const options = makeMockOptions();
    setupHappyPathMocks();

    await createAmplifyBundle(options);

    const copyFileCalls = vi.mocked(fs.copyFileSync).mock.calls;
    const serverCopy = copyFileCalls.find(
      (call) =>
        String(call[0]).includes("server.js") &&
        String(call[1]).includes("server.js"),
    );
    expect(serverCopy).toBeDefined();
  });

  it("should bundle runtime proxy entrypoint as proxy-entrypoint.mjs", async () => {
    const options = makeMockOptions();
    setupHappyPathMocks();

    await createAmplifyBundle(options);

    const { bundleProxyEntrypoint } =
      await import("@aws-amplifygen3/nodejs-server-runtime/builder");
    expect(bundleProxyEntrypoint).toHaveBeenCalled();
    const call = vi.mocked(bundleProxyEntrypoint).mock.calls[0][0];
    expect(String(call.outfile)).toContain("proxy-entrypoint.mjs");
  });

  it("should throw when the declared compute entrypoint does not exist on disk", async () => {
    // Regression guard for the monorepo layout bug: a manifest that declares an
    // entrypoint the compute bundle never produced must fail the build rather
    // than deploy "SUCCEEDED" and 404 every request.
    const options = makeMockOptions();
    setupHappyPathMocks({
      existsSync: (p) => {
        if (p.includes(".amplify/compute/default/index.js")) return false;
        return undefined;
      },
    });

    await expect(createAmplifyBundle(options)).rejects.toThrow(
      /Compute validation failed: entrypoint "index\.js"/,
    );
  });

  const monorepoOptions = () =>
    makeMockOptions({
      monorepoRoot: "/repo",
      appBuildOutputPath: "/repo/apps/web",
      appPath: "/repo/apps/web",
      outputDir: "/repo/apps/web/.open-next",
      buildDir: "/repo/apps/web/.open-next/.build",
    });

  // The compute-root index.js "exists" once the adapter has written it.
  const rootShimWritten = () =>
    vi
      .mocked(fs.writeFileSync)
      .mock.calls.some((call) =>
        String(call[0]).endsWith(".amplify/compute/default/index.js"),
      );

  const monorepoExistsSync = (p: string) => {
    if (p.includes(".amplify/compute/default/apps/web/index.js")) return true;
    if (p.endsWith(".amplify/compute/default/index.js"))
      return rootShimWritten();
    return undefined;
  };

  it("writes a compute-root index.js that loads the nested monorepo entrypoint", async () => {
    // The compute runtime starts <directory>/index.js and does not read the
    // manifest entrypoint, so a monorepo bundle needs a root shim.
    setupHappyPathMocks({ existsSync: monorepoExistsSync });

    await createAmplifyBundle(monorepoOptions());

    const shim = vi
      .mocked(fs.writeFileSync)
      .mock.calls.find((call) =>
        String(call[0]).endsWith(".amplify/compute/default/index.js"),
      );
    expect(shim).toBeDefined();
    expect(String(shim![1])).toContain('import("./apps/web/index.js")');
  });

  it("fails rather than overwrite a repo-root index.js copied into the bundle", async () => {
    setupHappyPathMocks({
      existsSync: (p) => {
        if (p.includes(".amplify/compute/default/apps/web/index.js"))
          return true;
        if (p.endsWith(".amplify/compute/default/index.js")) return true;
        return undefined;
      },
    });

    await expect(createAmplifyBundle(monorepoOptions())).rejects.toThrow(
      /compute\/default\/index\.js already exists/,
    );
  });

  it("declares a nested compute entrypoint for a monorepo (npm-workspaces) app", async () => {
    // OpenNext nests the standalone server under the app package path, e.g.
    // compute/default/apps/web. The manifest entrypoint matches that nesting.
    setupHappyPathMocks({ existsSync: monorepoExistsSync });

    await createAmplifyBundle(monorepoOptions());

    const writeCall = vi
      .mocked(fs.writeFileSync)
      .mock.calls.find((call) =>
        String(call[0]).includes("deployment-manifest.json"),
      );
    expect(writeCall).toBeDefined();
    const manifest = JSON.parse(String(writeCall![1]));
    expect(manifest.compute.default.directory).toBe("compute/default");
    expect(manifest.compute.default.entrypoint).toBe("apps/web/index.js");
  });
});

describe("generateHostingManifest - compute entrypoint (monorepo)", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(fs.existsSync).mockReturnValue(false);
    vi.mocked(fs.readFileSync).mockReturnValue("");
  });

  it("declares a bare index.js entrypoint when packagePath is empty", () => {
    const result = generateHostingManifest(makeMockOptions(), "default");
    expect(result.compute.default).toMatchObject({
      directory: "compute/default",
      entrypoint: "index.js",
    });
  });

  it("declares a nested entrypoint under the app package path when packagePath is set", () => {
    const result = generateHostingManifest(
      makeMockOptions(),
      "default",
      [],
      false,
      [],
      "apps/web",
    );
    expect(result.compute.default).toMatchObject({
      directory: "compute/default",
      entrypoint: "apps/web/index.js",
    });
  });
});

describe("generateHostingManifest - image optimization route", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("should include /_next/image route when image optimization is enabled", () => {
    vi.mocked(fs.existsSync).mockImplementation((p: fs.PathLike) => {
      const filePath = String(p);
      if (filePath.includes("required-server-files.json")) return true;
      if (filePath.includes("app-path-routes-manifest.json")) return false;
      return false;
    });

    vi.mocked(fs.readFileSync).mockReturnValue(
      JSON.stringify({
        config: {
          images: {
            deviceSizes: [640, 1920],
            imageSizes: [32, 64],
            domains: [],
            remotePatterns: [],
            formats: ["image/webp"],
            minimumCacheTTL: 14400,
            dangerouslyAllowSVG: false,
          },
        },
      }),
    );

    const options = makeMockOptions();
    const result = generateHostingManifest(options, "default");

    const imageRoute = result.routes.find(
      (r: any) => r.target?.kind === "imageOptimization",
    );
    expect(imageRoute).toBeDefined();
    expect(imageRoute.source).toBe("^/_next/image$");
    expect(result.imageSettings).toBeDefined();
    expect(result.imageSettings.sizes).toEqual([32, 64, 640, 1920]);
  });

  it("should prepend basePath to /_next/image route", () => {
    vi.mocked(fs.existsSync).mockImplementation((p: fs.PathLike) => {
      const filePath = String(p);
      if (filePath.includes("required-server-files.json")) return true;
      if (filePath.includes("app-path-routes-manifest.json")) return false;
      return false;
    });

    vi.mocked(fs.readFileSync).mockReturnValue(
      JSON.stringify({
        config: {
          basePath: "/myapp",
          images: {
            deviceSizes: [640],
            imageSizes: [32],
            domains: [],
            remotePatterns: [],
            formats: ["image/webp"],
            minimumCacheTTL: 60,
            dangerouslyAllowSVG: false,
          },
        },
      }),
    );

    const options = makeMockOptions();
    const result = generateHostingManifest(options, "default");

    const imageRoute = result.routes.find(
      (r: any) => r.target?.kind === "imageOptimization",
    );
    expect(imageRoute).toBeDefined();
    expect(imageRoute.source).toBe("^/myapp/_next/image$");
  });

  it("should not include /_next/image route when unoptimized", () => {
    vi.mocked(fs.existsSync).mockImplementation((p: fs.PathLike) => {
      const filePath = String(p);
      if (filePath.includes("required-server-files.json")) return true;
      if (filePath.includes("app-path-routes-manifest.json")) return false;
      return false;
    });

    vi.mocked(fs.readFileSync).mockReturnValue(
      JSON.stringify({
        config: {
          images: { unoptimized: true },
        },
      }),
    );

    const options = makeMockOptions();
    const result = generateHostingManifest(options, "default");

    const imageRoute = result.routes.find(
      (r: any) => r.target?.kind === "imageOptimization",
    );
    expect(imageRoute).toBeUndefined();
    expect(result.imageSettings).toBeUndefined();
  });

  it("should match the trailing-slash image path when trailingSlash is set", () => {
    // Next serves images from `/_next/image/` under trailingSlash.
    vi.mocked(fs.existsSync).mockImplementation((p: fs.PathLike) => {
      const filePath = String(p);
      if (filePath.includes("required-server-files.json")) return true;
      if (filePath.includes("app-path-routes-manifest.json")) return false;
      return false;
    });

    vi.mocked(fs.readFileSync).mockReturnValue(
      JSON.stringify({
        config: {
          trailingSlash: true,
          images: {
            deviceSizes: [640],
            imageSizes: [32],
            domains: [],
            remotePatterns: [],
            formats: ["image/webp"],
            minimumCacheTTL: 14400,
            dangerouslyAllowSVG: false,
          },
        },
      }),
    );

    const options = makeMockOptions();
    const result = generateHostingManifest(options, "default");

    const imageRoute = result.routes.find(
      (r: any) => r.target?.kind === "imageOptimization",
    );
    expect(imageRoute).toBeDefined();
    expect(new RegExp(imageRoute.source).test("/_next/image/")).toBe(true);
  });

  it.each(["imgix", "cloudinary", "akamai", "custom"])(
    "should omit image optimization when a %s loader is configured",
    (loader) => {
      vi.mocked(fs.existsSync).mockImplementation((p: fs.PathLike) => {
        const filePath = String(p);
        if (filePath.includes("required-server-files.json")) return true;
        if (filePath.includes("app-path-routes-manifest.json")) return false;
        return false;
      });

      vi.mocked(fs.readFileSync).mockReturnValue(
        JSON.stringify({
          config: {
            images: {
              loader,
              path: "https://example.provider.net",
              deviceSizes: [640],
              formats: ["image/webp"],
            },
          },
        }),
      );

      const options = makeMockOptions();
      const result = generateHostingManifest(options, "default");

      expect(
        result.routes.find((r: any) => r.target?.kind === "imageOptimization"),
      ).toBeUndefined();
      expect(result.imageSettings).toBeUndefined();
    },
  );

  it("should omit image optimization when a loaderFile is configured", () => {
    vi.mocked(fs.existsSync).mockImplementation((p: fs.PathLike) => {
      const filePath = String(p);
      if (filePath.includes("required-server-files.json")) return true;
      if (filePath.includes("app-path-routes-manifest.json")) return false;
      return false;
    });

    vi.mocked(fs.readFileSync).mockReturnValue(
      JSON.stringify({
        config: {
          images: {
            loader: "custom",
            loaderFile: "/app/my-loader.js",
            deviceSizes: [640],
            formats: ["image/webp"],
          },
        },
      }),
    );

    const options = makeMockOptions();
    const result = generateHostingManifest(options, "default");

    expect(
      result.routes.find((r: any) => r.target?.kind === "imageOptimization"),
    ).toBeUndefined();
    expect(result.imageSettings).toBeUndefined();
  });
});

describe("readImageSettings", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("should merge deviceSizes and imageSizes into sorted sizes array", () => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readFileSync).mockReturnValue(
      JSON.stringify({
        config: {
          images: {
            deviceSizes: [1080, 640, 1920],
            imageSizes: [64, 32, 128],
            domains: [],
            remotePatterns: [],
            formats: ["image/webp"],
            minimumCacheTTL: 14400,
            dangerouslyAllowSVG: false,
            unoptimized: false,
          },
        },
      }),
    );

    const result = readImageSettings("/app");
    expect(result).toBeDefined();
    expect(result!.sizes).toEqual([32, 64, 128, 640, 1080, 1920]);
  });

  it("should deduplicate sizes", () => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readFileSync).mockReturnValue(
      JSON.stringify({
        config: {
          images: {
            deviceSizes: [640, 1080],
            imageSizes: [640, 128],
            domains: [],
            remotePatterns: [],
            formats: ["image/webp"],
            minimumCacheTTL: 60,
            dangerouslyAllowSVG: false,
            unoptimized: false,
          },
        },
      }),
    );

    const result = readImageSettings("/app");
    expect(result!.sizes).toEqual([128, 640, 1080]);
  });

  it("should map remotePatterns preserving all fields", () => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readFileSync).mockReturnValue(
      JSON.stringify({
        config: {
          images: {
            deviceSizes: [640],
            imageSizes: [32],
            domains: ["example.com"],
            remotePatterns: [
              {
                protocol: "https",
                hostname: "cdn.example.com",
                port: "443",
                pathname: "/images/**",
              },
              { hostname: "other.com" },
            ],
            formats: ["image/webp", "image/avif"],
            minimumCacheTTL: 3600,
            dangerouslyAllowSVG: true,
            unoptimized: false,
          },
        },
      }),
    );

    const result = readImageSettings("/app");
    expect(result!.domains).toEqual(["example.com"]);
    expect(result!.remotePatterns).toEqual([
      {
        protocol: "https",
        hostname: "cdn.example.com",
        port: "443",
        pathname: "/images/**",
      },
      { hostname: "other.com" },
    ]);
    expect(result!.formats).toEqual(["image/webp", "image/avif"]);
    expect(result!.minimumCacheTTL).toBe(3600);
    expect(result!.dangerouslyAllowSVG).toBe(true);
  });

  it("should return undefined when unoptimized is true", () => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readFileSync).mockReturnValue(
      JSON.stringify({
        config: {
          images: {
            deviceSizes: [640],
            imageSizes: [32],
            unoptimized: true,
          },
        },
      }),
    );

    expect(readImageSettings("/app")).toBeUndefined();
  });

  it("should return undefined when required-server-files.json is missing", () => {
    vi.mocked(fs.existsSync).mockReturnValue(false);
    expect(readImageSettings("/app")).toBeUndefined();
  });

  it("should return undefined when images config is absent", () => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({ config: {} }));

    expect(readImageSettings("/app")).toBeUndefined();
  });
});

describe("detectErrorPages", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("returns 404 entry when only pages/404.html exists", () => {
    vi.mocked(fs.existsSync).mockImplementation((p: fs.PathLike) => {
      const filePath = String(p);
      if (filePath === "/app/.next/server/app/_not-found.html") return false;
      if (filePath === "/app/.next/server/pages/404.html") return true;
      if (filePath === "/app/.next/server/pages/500.html") return false;
      return false;
    });

    const result = detectErrorPages("/app");

    expect(result).toHaveLength(1);
    expect(result[0]).toEqual({
      sourcePath: "/app/.next/server/pages/404.html",
      destFilename: "404.html",
      statusCode: 404,
    });
  });

  it("returns 500 entry when only pages/500.html exists", () => {
    vi.mocked(fs.existsSync).mockImplementation((p: fs.PathLike) => {
      const filePath = String(p);
      if (filePath === "/app/.next/server/app/_not-found.html") return false;
      if (filePath === "/app/.next/server/pages/404.html") return false;
      if (filePath === "/app/.next/server/pages/500.html") return true;
      return false;
    });

    const result = detectErrorPages("/app");

    expect(result).toHaveLength(1);
    expect(result[0]).toEqual({
      sourcePath: "/app/.next/server/pages/500.html",
      destFilename: "500.html",
      statusCode: 500,
    });
  });

  it("returns 404 entry from app/_not-found.html when it exists", () => {
    vi.mocked(fs.existsSync).mockImplementation((p: fs.PathLike) => {
      const filePath = String(p);
      if (filePath === "/app/.next/server/app/_not-found.html") return true;
      if (filePath === "/app/.next/server/pages/500.html") return false;
      return false;
    });

    const result = detectErrorPages("/app");

    expect(result).toHaveLength(1);
    expect(result[0]).toEqual({
      sourcePath: "/app/.next/server/app/_not-found.html",
      destFilename: "404.html",
      statusCode: 404,
    });
  });

  it("prefers app/_not-found.html over pages/404.html when both exist", () => {
    vi.mocked(fs.existsSync).mockImplementation((p: fs.PathLike) => {
      const filePath = String(p);
      if (filePath === "/app/.next/server/app/_not-found.html") return true;
      if (filePath === "/app/.next/server/pages/404.html") return true;
      if (filePath === "/app/.next/server/pages/500.html") return false;
      return false;
    });

    const result = detectErrorPages("/app");

    const entry404 = result.find((e) => e.statusCode === 404);
    expect(entry404).toBeDefined();
    expect(entry404!.sourcePath).toBe("/app/.next/server/app/_not-found.html");
    expect(result.filter((e) => e.statusCode === 404)).toHaveLength(1);
  });

  it("returns empty array when no error pages exist", () => {
    vi.mocked(fs.existsSync).mockReturnValue(false);

    const result = detectErrorPages("/app");

    expect(result).toEqual([]);
  });

  it("returns both 404 and 500 entries when both exist", () => {
    vi.mocked(fs.existsSync).mockImplementation((p: fs.PathLike) => {
      const filePath = String(p);
      if (filePath === "/app/.next/server/app/_not-found.html") return false;
      if (filePath === "/app/.next/server/pages/404.html") return true;
      if (filePath === "/app/.next/server/pages/500.html") return true;
      return false;
    });

    const result = detectErrorPages("/app");

    expect(result).toHaveLength(2);
    expect(result.find((e) => e.statusCode === 404)).toEqual({
      sourcePath: "/app/.next/server/pages/404.html",
      destFilename: "404.html",
      statusCode: 404,
    });
    expect(result.find((e) => e.statusCode === 500)).toEqual({
      sourcePath: "/app/.next/server/pages/500.html",
      destFilename: "500.html",
      statusCode: 500,
    });
  });

  it("ignores _global-error.html", () => {
    vi.mocked(fs.existsSync).mockImplementation((p: fs.PathLike) => {
      const filePath = String(p);
      if (filePath === "/app/.next/server/app/_global-error.html") return true;
      if (filePath === "/app/.next/server/app/_not-found.html") return false;
      if (filePath === "/app/.next/server/pages/404.html") return false;
      if (filePath === "/app/.next/server/pages/500.html") return false;
      return false;
    });

    const result = detectErrorPages("/app");

    expect(result).toEqual([]);
  });
});

describe("copyErrorPages", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("calls fs.copyFileSync with correct source and destination paths", () => {
    const errorPages: ErrorPageInfo[] = [
      {
        sourcePath: "/app/.next/server/pages/404.html",
        destFilename: "404.html",
        statusCode: 404,
      },
      {
        sourcePath: "/app/.next/server/pages/500.html",
        destFilename: "500.html",
        statusCode: 500,
      },
    ];

    copyErrorPages(errorPages, "/output/static", "");

    expect(fs.copyFileSync).toHaveBeenCalledWith(
      "/app/.next/server/pages/404.html",
      "/output/static/404.html",
    );
    expect(fs.copyFileSync).toHaveBeenCalledWith(
      "/app/.next/server/pages/500.html",
      "/output/static/500.html",
    );
  });

  it("respects basePath in destination path", () => {
    const errorPages: ErrorPageInfo[] = [
      {
        sourcePath: "/app/.next/server/pages/404.html",
        destFilename: "404.html",
        statusCode: 404,
      },
    ];

    copyErrorPages(errorPages, "/output/static", "/docs");

    expect(fs.copyFileSync).toHaveBeenCalledWith(
      "/app/.next/server/pages/404.html",
      expect.stringContaining("/docs/404.html"),
    );
  });

  it("creates basePath subdirectory via fs.mkdirSync when basePath is set", () => {
    const errorPages: ErrorPageInfo[] = [
      {
        sourcePath: "/app/.next/server/pages/404.html",
        destFilename: "404.html",
        statusCode: 404,
      },
    ];

    copyErrorPages(errorPages, "/output/static", "/docs");

    expect(fs.mkdirSync).toHaveBeenCalledWith(
      expect.stringContaining("/docs"),
      { recursive: true },
    );
  });

  it("throws descriptive error including source path when copy fails", () => {
    const errorPages: ErrorPageInfo[] = [
      {
        sourcePath: "/app/.next/server/pages/404.html",
        destFilename: "404.html",
        statusCode: 404,
      },
    ];

    vi.mocked(fs.copyFileSync).mockImplementation(() => {
      throw new Error("ENOENT: no such file or directory");
    });

    expect(() => copyErrorPages(errorPages, "/output/static", "")).toThrow(
      /\/app\/\.next\/server\/pages\/404\.html/,
    );
  });
});

describe("bundleMiddleware via createAmplifyBundle", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("should copy middleware.mjs and bundle adapter via esbuild into amplify middleware dir", async () => {
    const options = makeMockOptions();
    setupHappyPathMocks({
      existsSync: (p) => {
        if (p === "/app/.open-next/.build/middleware.mjs") return true;
        return undefined;
      },
    });

    await createAmplifyBundle(options);

    const copyFileCalls = vi.mocked(fs.copyFileSync).mock.calls;
    const middlewareCopy = copyFileCalls.find(
      (call) =>
        String(call[0]).includes(".build/middleware.mjs") &&
        String(call[1]).includes(".amplify/compute/middleware/middleware.mjs"),
    );
    expect(middlewareCopy).toBeDefined();

    expect(esbuildBuild).toHaveBeenCalledWith(
      expect.objectContaining({
        bundle: true,
        format: "esm",
        platform: "node",
        target: "node20",
        outfile: expect.stringContaining(
          ".amplify/compute/middleware/handler.mjs",
        ),
        external: ["./middleware.mjs"],
      }),
    );
    // The HTTP shim is also bundled as a sibling module.
    expect(esbuildBuild).toHaveBeenCalledWith(
      expect.objectContaining({
        outfile: expect.stringContaining(
          ".amplify/compute/middleware/http-server.mjs",
        ),
      }),
    );
    // The proxy entrypoint is bundled via @aws-amplifygen3/nodejs-server-runtime's
    // bundleProxyEntrypoint; assert it produced the Lambda handler.
    const { bundleProxyEntrypoint } =
      await import("@aws-amplifygen3/nodejs-server-runtime/builder");
    expect(bundleProxyEntrypoint).toHaveBeenCalledWith(
      expect.objectContaining({
        outfile: expect.stringContaining(
          ".amplify/compute/middleware/index.js",
        ),
        entrypointFilename: "middleware-proxy-entrypoint.ts",
        external: ["./server.mjs"],
        extraBannerJs: expect.stringMatching(
          /createServer.*__middlewareHandler/s,
        ),
      }),
    );
    // server.mjs is generated via writeFileSync (not esbuild).
    const writeCalls = vi.mocked(fs.writeFileSync).mock.calls;
    const serverMjs = writeCalls.find((call) =>
      String(call[0]).includes(".amplify/compute/middleware/server.mjs"),
    );
    expect(serverMjs).toBeDefined();
    expect(String(serverMjs![1])).toContain("createMiddlewareHttpServer");
    expect(String(serverMjs![1])).toContain("__middlewareHandler");
  });

  it("should wrap the middleware with the basePath and i18n config in the handler entry", async () => {
    const options = makeMockOptions();
    setupHappyPathMocks({
      existsSync: (p) => {
        if (p === "/app/.open-next/.build/middleware.mjs") return true;
        if (p.includes("required-server-files.json")) return true;
        return undefined;
      },
      readFileSync: (p) => {
        if (p.includes("required-server-files.json")) {
          return JSON.stringify({
            config: {
              basePath: "/docs",
              i18n: { locales: ["en", "fr"], defaultLocale: "en" },
            },
          });
        }
        return undefined;
      },
    });

    await createAmplifyBundle(options);

    const entry = vi
      .mocked(fs.writeFileSync)
      .mock.calls.find((call) =>
        String(call[0]).endsWith("_handler_entry.mjs"),
      );
    expect(String(entry![1])).toContain(
      'createHandler(withNextConfig(middleware, {"basePath":"/docs","i18n":{"locales":["en","fr"],"defaultLocale":"en"}}))',
    );
  });

  it("should patch middleware.mjs to pass request headers as a plain object", async () => {
    // Next's edge adapter rebuilds the middleware request headers with
    // Object.entries(request.headers). A `Headers` instance has no own
    // enumerable properties, so passing one drops every request header —
    // including Cookie — before middleware ever runs.
    const options = makeMockOptions();
    const unpatchedMiddlewareMjs = [
      "async function edgeFunctionHandler(request) {",
      "  const result = await entry.default({",
      "    page: correspondingRoute.page,",
      "    request: { ...request, page: { name: correspondingRoute.name } }",
      "  });",
      "}",
    ].join("\n");
    setupHappyPathMocks({
      existsSync: (p) => {
        if (p === "/app/.open-next/.build/middleware.mjs") return true;
        return undefined;
      },
      readFileSync: (p) => {
        if (p.includes(".amplify/compute/middleware/middleware.mjs"))
          return unpatchedMiddlewareMjs;
        return undefined;
      },
    });

    await createAmplifyBundle(options);

    const patchWrite = vi
      .mocked(fs.writeFileSync)
      .mock.calls.find((call) =>
        String(call[0]).includes(".amplify/compute/middleware/middleware.mjs"),
      );
    expect(patchWrite).toBeDefined();
    const patched = String(patchWrite![1]);
    expect(patched).toContain("headers: Object.fromEntries(request.headers)");
    expect(patched).not.toContain("headers: request.headers");
  });

  it("should include middleware manifest in deployment-manifest.json when middleware exists", async () => {
    const options = makeMockOptions();
    const middlewareManifestJson = JSON.stringify({
      version: 3,
      sortedMiddleware: ["/"],
      middleware: {
        "/": {
          files: ["middleware.js"],
          name: "middleware",
          page: "/",
          matchers: [{ regexp: "^/.*$", originalSource: "/(.*)" }],
        },
      },
      functions: {},
    });
    setupHappyPathMocks({
      existsSync: (p) => {
        if (p === "/app/.open-next/.build/middleware.mjs") return true;
        if (p.includes("middleware-manifest.json")) return true;
        return undefined;
      },
      readFileSync: (p) => {
        if (p.includes("middleware-manifest.json"))
          return middlewareManifestJson;
        return undefined;
      },
    });

    await createAmplifyBundle(options);

    const writeCall = vi
      .mocked(fs.writeFileSync)
      .mock.calls.find((call) =>
        String(call[0]).includes("deployment-manifest.json"),
      );
    expect(writeCall).toBeDefined();
    const manifest = JSON.parse(String(writeCall![1]));
    expect(manifest.middleware).toEqual({
      preCache: {
        computeName: "middleware",
        includeBody: true,
        matcher: [{ source: "^/.*$" }, { source: "^/_next/data/.*$" }],
      },
    });
  });

  it("should not include middleware in deployment-manifest.json when middleware.mjs does not exist", async () => {
    const options = makeMockOptions();
    setupHappyPathMocks({
      existsSync: (p) => {
        if (p === "/app/.open-next/.build/middleware.mjs") return false;
        return undefined;
      },
    });

    await createAmplifyBundle(options);

    const writeCall = vi
      .mocked(fs.writeFileSync)
      .mock.calls.find((call) =>
        String(call[0]).includes("deployment-manifest.json"),
      );
    expect(writeCall).toBeDefined();
    const manifest = JSON.parse(String(writeCall![1]));
    expect(manifest.middleware).toBeUndefined();
  });

  it("should create the middleware output directory", async () => {
    const options = makeMockOptions();
    setupHappyPathMocks({
      existsSync: (p) => {
        if (p === "/app/.open-next/.build/middleware.mjs") return true;
        return undefined;
      },
    });

    await createAmplifyBundle(options);

    const mkdirCalls = vi.mocked(fs.mkdirSync).mock.calls;
    const middlewareDir = mkdirCalls.find((call) =>
      String(call[0]).includes(".amplify/compute/middleware"),
    );
    expect(middlewareDir).toBeDefined();
  });
});

describe("generateHostingManifest - error page routes", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  function mockErrorPageFs(opts: {
    notFound?: boolean;
    pages404?: boolean;
    pages500?: boolean;
    basePath?: string;
  }) {
    vi.mocked(fs.existsSync).mockImplementation((p: fs.PathLike) => {
      const filePath = String(p);
      if (filePath.includes("app/_not-found.html")) return !!opts.notFound;
      if (filePath.includes("pages/404.html")) return !!opts.pages404;
      if (filePath.includes("pages/500.html")) return !!opts.pages500;
      if (filePath.includes("required-server-files.json"))
        return !!opts.basePath;
      if (filePath.includes("app-path-routes-manifest.json")) return false;
      return false;
    });

    if (opts.basePath) {
      vi.mocked(fs.readFileSync).mockReturnValue(
        JSON.stringify({ config: { basePath: opts.basePath } }),
      );
    }
  }

  it("includes 404 route with statusCode 404 when 404 page exists", () => {
    mockErrorPageFs({ pages404: true });
    const options = makeMockOptions();
    const result = generateHostingManifest(
      options,
      "default",
      detectErrorPages(options.appBuildOutputPath),
    );

    const route404 = result.routes.find((r: any) => r.statusCode === 404);
    expect(route404).toBeDefined();
    expect(route404!.target).toEqual({ kind: "static" });
    expect(route404!.fallback).toEqual({
      kind: "compute",
      computeName: "default",
    });
  });

  it("includes 500 route with statusCode 500 when 500 page exists", () => {
    mockErrorPageFs({ pages500: true });
    const options = makeMockOptions();
    const result = generateHostingManifest(
      options,
      "default",
      detectErrorPages(options.appBuildOutputPath),
    );

    const route500 = result.routes.find((r: any) => r.statusCode === 500);
    expect(route500).toBeDefined();
    expect(route500!.target).toEqual({ kind: "static" });
    expect(route500!.fallback).toEqual({
      kind: "compute",
      computeName: "default",
    });
  });

  it("omits error routes when no error pages exist", () => {
    mockErrorPageFs({});
    const options = makeMockOptions();
    const result = generateHostingManifest(options, "default");

    const errorRoutes = result.routes.filter(
      (r: any) => r.statusCode === 404 || r.statusCode === 500,
    );
    expect(errorRoutes).toHaveLength(0);
  });

  it("places error routes before catch-all fallback", () => {
    mockErrorPageFs({ pages404: true, pages500: true });
    const options = makeMockOptions();
    const result = generateHostingManifest(
      options,
      "default",
      detectErrorPages(options.appBuildOutputPath),
    );

    const catchAllIdx = result.routes.findIndex(
      (r: any) => r.source === "^/.*$",
    );
    const errorRoutes = result.routes
      .map((r: any, i: number) => ({ ...r, idx: i }))
      .filter((r: any) => r.statusCode === 404 || r.statusCode === 500);

    expect(errorRoutes.length).toBeGreaterThan(0);
    for (const er of errorRoutes) {
      expect(er.idx).toBeLessThan(catchAllIdx);
    }
  });

  it("includes basePath prefix in error route sources when configured", () => {
    mockErrorPageFs({ pages404: true, pages500: true, basePath: "/docs" });
    const options = makeMockOptions();
    const result = generateHostingManifest(
      options,
      "default",
      detectErrorPages(options.appBuildOutputPath),
    );

    const route404 = result.routes.find((r: any) => r.statusCode === 404);
    const route500 = result.routes.find((r: any) => r.statusCode === 500);
    expect(route404!.source).toMatch(/^\^\/docs\//);
    expect(route500!.source).toMatch(/^\^\/docs\//);
  });

  it("generates error route sources that are valid regex patterns", () => {
    mockErrorPageFs({ pages404: true, pages500: true });
    const options = makeMockOptions();
    const result = generateHostingManifest(
      options,
      "default",
      detectErrorPages(options.appBuildOutputPath),
    );

    const errorRoutes = result.routes.filter(
      (r: any) => r.statusCode === 404 || r.statusCode === 500,
    );
    expect(errorRoutes.length).toBeGreaterThan(0);
    for (const route of errorRoutes) {
      expect(() => new RegExp(route.source)).not.toThrow();
    }
  });
});

describe("detectPrerenderedPages", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("returns prerendered pages with initialRevalidateSeconds === false", () => {
    vi.mocked(fs.existsSync).mockImplementation((p: fs.PathLike) => {
      const filePath = String(p);
      if (filePath.includes("prerender-manifest.json")) return true;
      if (filePath.endsWith("about.html")) return true;
      if (filePath.endsWith("index.html")) return true;
      return false;
    });

    vi.mocked(fs.readFileSync).mockReturnValue(
      JSON.stringify({
        version: 4,
        routes: {
          "/": {
            initialRevalidateSeconds: false,
            srcRoute: "/",
            dataRoute: "/index.rsc",
          },
          "/about": {
            initialRevalidateSeconds: false,
            srcRoute: "/about",
            dataRoute: "/about.rsc",
          },
        },
        dynamicRoutes: {},
      }),
    );

    const result = detectPrerenderedPages("/app");

    expect(result).toHaveLength(2);
    expect(result.find((p) => p.routePath === "/")).toBeDefined();
    expect(result.find((p) => p.routePath === "/about")).toBeDefined();
    expect(result.find((p) => p.routePath === "/about")?.sourcePath).toContain(
      path.join("server", "app", "about.html"),
    );
    expect(result.find((p) => p.routePath === "/")?.sourcePath).toContain(
      path.join("server", "app", "index.html"),
    );
  });

  it("excludes ISR pages (initialRevalidateSeconds is a number)", () => {
    vi.mocked(fs.existsSync).mockImplementation((p: fs.PathLike) => {
      const filePath = String(p);
      if (filePath.includes("prerender-manifest.json")) return true;
      if (filePath.endsWith("about.html")) return true;
      if (filePath.endsWith("blog.html")) return true;
      return false;
    });

    vi.mocked(fs.readFileSync).mockReturnValue(
      JSON.stringify({
        version: 4,
        routes: {
          "/about": {
            initialRevalidateSeconds: false,
            srcRoute: "/about",
            dataRoute: "/about.rsc",
          },
          "/blog": {
            initialRevalidateSeconds: 60,
            srcRoute: "/blog",
            dataRoute: "/blog.rsc",
          },
        },
        dynamicRoutes: {},
      }),
    );

    const result = detectPrerenderedPages("/app");

    expect(result).toHaveLength(1);
    expect(result[0].routePath).toBe("/about");
    expect(result[0].sourcePath).toContain(
      path.join("server", "app", "about.html"),
    );
  });

  it("excludes internal routes starting with /_", () => {
    vi.mocked(fs.existsSync).mockImplementation((p: fs.PathLike) => {
      const filePath = String(p);
      if (filePath.includes("prerender-manifest.json")) return true;
      if (filePath.endsWith("about.html")) return true;
      if (filePath.endsWith("_not-found.html")) return true;
      if (filePath.endsWith("_global-error.html")) return true;
      return false;
    });

    vi.mocked(fs.readFileSync).mockReturnValue(
      JSON.stringify({
        version: 4,
        routes: {
          "/about": {
            initialRevalidateSeconds: false,
            srcRoute: "/about",
            dataRoute: "/about.rsc",
          },
          "/_not-found": {
            initialRevalidateSeconds: false,
            initialStatus: 404,
            srcRoute: "/_not-found",
            dataRoute: "/_not-found.rsc",
          },
          "/_global-error": {
            initialRevalidateSeconds: false,
            srcRoute: "/_global-error",
            dataRoute: "/_global-error.rsc",
          },
        },
        dynamicRoutes: {},
      }),
    );

    const result = detectPrerenderedPages("/app");

    expect(result).toHaveLength(1);
    expect(result[0].routePath).toBe("/about");
  });

  it("excludes pages with error status codes", () => {
    vi.mocked(fs.existsSync).mockImplementation((p: fs.PathLike) => {
      const filePath = String(p);
      if (filePath.includes("prerender-manifest.json")) return true;
      if (filePath.endsWith("about.html")) return true;
      if (filePath.endsWith("custom-404.html")) return true;
      if (filePath.endsWith("custom-500.html")) return true;
      return false;
    });

    vi.mocked(fs.readFileSync).mockReturnValue(
      JSON.stringify({
        version: 4,
        routes: {
          "/about": {
            initialRevalidateSeconds: false,
            srcRoute: "/about",
            dataRoute: "/about.rsc",
          },
          "/custom-404": {
            initialRevalidateSeconds: false,
            initialStatus: 404,
            srcRoute: "/custom-404",
            dataRoute: "/custom-404.rsc",
          },
          "/custom-500": {
            initialRevalidateSeconds: false,
            initialStatus: 500,
            srcRoute: "/custom-500",
            dataRoute: "/custom-500.rsc",
          },
        },
        dynamicRoutes: {},
      }),
    );

    const result = detectPrerenderedPages("/app");

    expect(result).toHaveLength(1);
    expect(result[0].routePath).toBe("/about");
  });

  it("excludes pages where HTML file does not exist", () => {
    vi.mocked(fs.existsSync).mockImplementation((p: fs.PathLike) => {
      const filePath = String(p);
      if (filePath.includes("prerender-manifest.json")) return true;
      // about.html exists, contact.html does not
      if (filePath.endsWith("about.html")) return true;
      return false;
    });

    vi.mocked(fs.readFileSync).mockReturnValue(
      JSON.stringify({
        version: 4,
        routes: {
          "/about": {
            initialRevalidateSeconds: false,
            srcRoute: "/about",
            dataRoute: "/about.rsc",
          },
          "/contact": {
            initialRevalidateSeconds: false,
            srcRoute: "/contact",
            dataRoute: "/contact.rsc",
          },
        },
        dynamicRoutes: {},
      }),
    );

    const result = detectPrerenderedPages("/app");

    expect(result).toHaveLength(1);
    expect(result[0].routePath).toBe("/about");
  });

  it("returns empty array when prerender-manifest.json is missing", () => {
    vi.mocked(fs.existsSync).mockReturnValue(false);

    const result = detectPrerenderedPages("/app");

    expect(result).toEqual([]);
  });

  it("maps / route to index.html", () => {
    vi.mocked(fs.existsSync).mockImplementation((p: fs.PathLike) => {
      const filePath = String(p);
      if (filePath.includes("prerender-manifest.json")) return true;
      if (filePath.endsWith("index.html")) return true;
      return false;
    });

    vi.mocked(fs.readFileSync).mockReturnValue(
      JSON.stringify({
        version: 4,
        routes: {
          "/": {
            initialRevalidateSeconds: false,
            srcRoute: "/",
            dataRoute: "/index.rsc",
          },
        },
        dynamicRoutes: {},
      }),
    );

    const result = detectPrerenderedPages("/app");

    expect(result).toHaveLength(1);
    expect(result[0].destPath).toBe("index.html");
  });

  it("excludes pages with user-defined cache tags", () => {
    vi.mocked(fs.existsSync).mockImplementation((p: fs.PathLike) => {
      const filePath = String(p);
      if (filePath.includes("prerender-manifest.json")) return true;
      if (filePath.endsWith("about.html")) return true;
      if (filePath.endsWith("tagged.html")) return true;
      if (filePath.endsWith("tagged.meta")) return true;
      if (filePath.endsWith("about.meta")) return true;
      return false;
    });

    vi.mocked(fs.readFileSync).mockImplementation(
      (p: fs.PathOrFileDescriptor) => {
        const filePath = String(p);
        if (filePath.includes("prerender-manifest.json")) {
          return JSON.stringify({
            version: 4,
            routes: {
              "/about": {
                initialRevalidateSeconds: false,
                srcRoute: "/about",
                dataRoute: "/about.rsc",
              },
              "/tagged": {
                initialRevalidateSeconds: false,
                srcRoute: "/tagged",
                dataRoute: "/tagged.rsc",
              },
            },
            dynamicRoutes: {},
          });
        }
        if (filePath.endsWith("tagged.meta")) {
          return JSON.stringify({
            headers: {
              "x-next-cache-tags":
                "_N_T_/layout,_N_T_/tagged/page,_N_T_/tagged,user-tag",
            },
          });
        }
        if (filePath.endsWith("about.meta")) {
          return JSON.stringify({
            headers: {
              "x-next-cache-tags": "_N_T_/layout,_N_T_/about/page,_N_T_/about",
            },
          });
        }
        return "";
      },
    );

    const result = detectPrerenderedPages("/app");

    expect(result).toHaveLength(1);
    expect(result[0].routePath).toBe("/about");
  });
});

describe("copyPrerenderedPages", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("copies files to correct destination paths", () => {
    const pages: PrerenderedPageInfo[] = [
      {
        routePath: "/about",
        sourcePath: "/app/.next/server/app/about.html",
        destPath: "about.html",
      },
      {
        routePath: "/",
        sourcePath: "/app/.next/server/app/index.html",
        destPath: "index.html",
      },
    ];

    copyPrerenderedPages(pages, "/output/static", "");

    expect(fs.copyFileSync).toHaveBeenCalledWith(
      "/app/.next/server/app/about.html",
      "/output/static/about.html",
    );
    expect(fs.copyFileSync).toHaveBeenCalledWith(
      "/app/.next/server/app/index.html",
      "/output/static/index.html",
    );
  });

  it("respects basePath in destination", () => {
    const pages: PrerenderedPageInfo[] = [
      {
        routePath: "/about",
        sourcePath: "/app/.next/server/app/about.html",
        destPath: "about.html",
      },
    ];

    copyPrerenderedPages(pages, "/output/static", "/docs");

    expect(fs.copyFileSync).toHaveBeenCalledWith(
      "/app/.next/server/app/about.html",
      expect.stringContaining("/docs/about.html"),
    );
  });

  it("creates subdirectories for nested routes", () => {
    const pages: PrerenderedPageInfo[] = [
      {
        routePath: "/blog/intro",
        sourcePath: "/app/.next/server/app/blog/intro.html",
        destPath: "blog/intro.html",
      },
    ];

    copyPrerenderedPages(pages, "/output/static", "");

    expect(fs.mkdirSync).toHaveBeenCalledWith(expect.stringContaining("blog"), {
      recursive: true,
    });
  });

  it("does nothing when pages array is empty", () => {
    copyPrerenderedPages([], "/output/static", "");

    expect(fs.copyFileSync).not.toHaveBeenCalled();
    expect(fs.mkdirSync).not.toHaveBeenCalled();
  });

  it("throws descriptive error when copy fails", () => {
    const pages: PrerenderedPageInfo[] = [
      {
        routePath: "/about",
        sourcePath: "/app/.next/server/app/about.html",
        destPath: "about.html",
      },
    ];

    vi.mocked(fs.copyFileSync).mockImplementation(() => {
      throw new Error("ENOENT: no such file or directory");
    });

    expect(() => copyPrerenderedPages(pages, "/output/static", "")).toThrow(
      /Prerendered page copy failed/,
    );
    expect(() => copyPrerenderedPages(pages, "/output/static", "")).toThrow(
      /about\.html/,
    );
  });
});

describe("generateHostingManifest - prerendered page routes", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  function mockPrerenderedFs(opts: {
    basePath?: string;
    trailingSlash?: boolean;
    appPathManifest?: Record<string, string>;
  }) {
    vi.mocked(fs.existsSync).mockImplementation((p: fs.PathLike) => {
      const filePath = String(p);
      if (filePath.includes("required-server-files.json"))
        return !!(opts.basePath || opts.trailingSlash);
      if (filePath.includes("app-path-routes-manifest.json"))
        return !!opts.appPathManifest;
      if (filePath.includes("routes-manifest.json")) return false;
      return false;
    });

    vi.mocked(fs.readFileSync).mockImplementation((p: any) => {
      const filePath = String(p);
      if (filePath.includes("required-server-files.json")) {
        return JSON.stringify({
          config: {
            ...(opts.basePath && { basePath: opts.basePath }),
            ...(opts.trailingSlash && { trailingSlash: true }),
          },
        });
      }
      if (filePath.includes("app-path-routes-manifest.json")) {
        return JSON.stringify(opts.appPathManifest ?? {});
      }
      return "";
    });
  }

  it("emits static-first route for prerendered pages with compute fallback", () => {
    mockPrerenderedFs({
      appPathManifest: {
        "/about/page": "/about",
        "/api/hello/route": "/api/hello",
      },
    });

    const prerenderedPages: PrerenderedPageInfo[] = [
      {
        routePath: "/about",
        sourcePath: "/app/.next/server/app/about.html",
        destPath: "about.html",
      },
    ];

    const options = makeMockOptions();
    const result = generateHostingManifest(
      options,
      "default",
      [],
      false,
      prerenderedPages,
    );

    const aboutRoutes = result.routes.filter((r) =>
      new RegExp(r.source).test("/about"),
    );
    const staticRoute = aboutRoutes.find((r) => r.target?.kind === "static");
    expect(staticRoute).toBeDefined();
    expect(staticRoute!.target).toEqual({
      kind: "static",
      cacheControl: "public, max-age=3600",
    });
    expect(staticRoute!.fallback).toEqual({
      kind: "compute",
      computeName: "default",
    });
  });

  it("does not emit compute-first route for prerendered pages", () => {
    mockPrerenderedFs({
      appPathManifest: {
        "/about/page": "/about",
      },
    });

    const prerenderedPages: PrerenderedPageInfo[] = [
      {
        routePath: "/about",
        sourcePath: "/app/.next/server/app/about.html",
        destPath: "about.html",
      },
    ];

    const options = makeMockOptions();
    const result = generateHostingManifest(
      options,
      "default",
      [],
      false,
      prerenderedPages,
    );

    const aboutRoutes = result.routes.filter(
      (r) =>
        new RegExp(r.source).test("/about") &&
        r.target?.kind === "compute" &&
        !r.methods,
    );
    expect(aboutRoutes).toHaveLength(0);
  });

  it("still emits compute route for non-prerendered static pages", () => {
    mockPrerenderedFs({
      appPathManifest: {
        "/about/page": "/about",
        "/contact/page": "/contact",
      },
    });

    // Only /about is prerendered, /contact is not
    const prerenderedPages: PrerenderedPageInfo[] = [
      {
        routePath: "/about",
        sourcePath: "/app/.next/server/app/about.html",
        destPath: "about.html",
      },
    ];

    const options = makeMockOptions();
    const result = generateHostingManifest(
      options,
      "default",
      [],
      false,
      prerenderedPages,
    );

    // Not counting the site-wide `RSC: 1` rule, which applies only to RSC requests.
    const contactRoutes = result.routes.filter(
      (r) =>
        new RegExp(r.source).test("/contact") &&
        r.target?.kind === "compute" &&
        !r.condition,
    );
    expect(contactRoutes).toHaveLength(1);
  });

  it("still emits trailing-slash redirect for prerendered pages", () => {
    mockPrerenderedFs({
      appPathManifest: {
        "/about/page": "/about",
      },
    });

    const prerenderedPages: PrerenderedPageInfo[] = [
      {
        routePath: "/about",
        sourcePath: "/app/.next/server/app/about.html",
        destPath: "about.html",
      },
    ];

    const options = makeMockOptions();
    const result = generateHostingManifest(
      options,
      "default",
      [],
      false,
      prerenderedPages,
    );

    const redirectRoute = result.routes.find(
      (r) =>
        r.target?.kind === "redirect" && new RegExp(r.source).test("/about/"),
    );
    expect(redirectRoute).toBeDefined();
  });

  it("respects basePath for prerendered page routes", () => {
    mockPrerenderedFs({
      basePath: "/docs",
      appPathManifest: {
        "/about/page": "/about",
      },
    });

    const prerenderedPages: PrerenderedPageInfo[] = [
      {
        routePath: "/about",
        sourcePath: "/app/.next/server/app/about.html",
        destPath: "about.html",
      },
    ];

    const options = makeMockOptions();
    const result = generateHostingManifest(
      options,
      "default",
      [],
      false,
      prerenderedPages,
    );

    const staticRoute = result.routes.find(
      (r) =>
        r.target?.kind === "rewrite" &&
        r.source.includes("/docs") &&
        new RegExp(r.source).test("/docs/about"),
    );
    expect(staticRoute).toBeDefined();
  });

  it("respects trailingSlash for prerendered page routes", () => {
    mockPrerenderedFs({
      trailingSlash: true,
      appPathManifest: {
        "/about/page": "/about",
      },
    });

    const prerenderedPages: PrerenderedPageInfo[] = [
      {
        routePath: "/about",
        sourcePath: "/app/.next/server/app/about.html",
        destPath: "about.html",
      },
    ];

    const options = makeMockOptions();
    const result = generateHostingManifest(
      options,
      "default",
      [],
      false,
      prerenderedPages,
    );

    const staticRoute = result.routes.find(
      (r) =>
        r.target?.kind === "rewrite" && new RegExp(r.source).test("/about/"),
    );
    expect(staticRoute).toBeDefined();
    expect(new RegExp(staticRoute!.source).test("/about")).toBe(false);
  });

  it("API routes are unaffected by prerendered pages", () => {
    mockPrerenderedFs({
      appPathManifest: {
        "/about/page": "/about",
        "/api/hello/route": "/api/hello",
      },
    });

    const prerenderedPages: PrerenderedPageInfo[] = [
      {
        routePath: "/about",
        sourcePath: "/app/.next/server/app/about.html",
        destPath: "about.html",
      },
    ];

    const options = makeMockOptions();
    const result = generateHostingManifest(
      options,
      "default",
      [],
      false,
      prerenderedPages,
    );

    const apiRoute = result.routes.find((r) =>
      new RegExp(r.source).test("/api/hello"),
    );
    expect(apiRoute).toBeDefined();
    expect(apiRoute!.target?.kind).toBe("compute");
  });
});
