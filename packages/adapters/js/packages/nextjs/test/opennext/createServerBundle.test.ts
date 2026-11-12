import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("node:fs");
vi.mock("@opennextjs/aws/adapters/config/util.js", () => ({
  loadMiddlewareManifest: vi.fn(() => ({
    middleware: { "/": { files: [], name: "middleware", page: "/" } },
  })),
}));
vi.mock("@opennextjs/aws/build/bundleNextServer.js", () => ({
  bundleNextServer: vi.fn(),
}));
vi.mock("@opennextjs/aws/build/compileCache.js", () => ({
  compileCache: vi.fn(),
}));
vi.mock("@opennextjs/aws/build/copyTracedFiles.js", () => ({
  copyTracedFiles: vi.fn(async () => ({
    tracedFiles: new Map(),
    manifests: {},
  })),
}));
vi.mock("@opennextjs/aws/build/edge/createEdgeBundle.js", () => ({
  copyMiddlewareResources: vi.fn(),
  generateEdgeBundle: vi.fn(),
}));
vi.mock("@opennextjs/aws/build/helper.js", () => ({
  getPackagePath: vi.fn(() => ""),
  traverseFiles: vi.fn(),
  copyOpenNextConfig: vi.fn(),
  copyEnvFile: vi.fn(),
  esbuildAsync: vi.fn(async () => {}),
  compareSemver: vi.fn(() => false),
}));
vi.mock("@opennextjs/aws/build/installDeps.js", () => ({
  installDependencies: vi.fn(),
}));
vi.mock("@opennextjs/aws/build/patch/codePatcher.js", () => ({
  applyCodePatches: vi.fn(async () => {}),
}));
vi.mock("@opennextjs/aws/build/patch/patches/index.js", () => ({
  patchFetchCacheSetMissingWaitUntil: "patchFetchCacheSetMissingWaitUntil",
  patchFetchCacheForISR: "patchFetchCacheForISR",
  patchUnstableCacheForISR: "patchUnstableCacheForISR",
  patchNextServer: "patchNextServer",
  getEnvVarsPatch: vi.fn(() => "envVarsPatch"),
  patchBackgroundRevalidation: "patchBackgroundRevalidation",
  patchUseCacheForISR: "patchUseCacheForISR",
  patchNodeEnvironment: "patchNodeEnvironment",
}));
vi.mock("@opennextjs/aws/logger.js", () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("@opennextjs/aws/minimize-js.js", () => ({
  minifyAll: vi.fn(async () => {}),
}));
vi.mock("@opennextjs/aws/plugins/content-updater.js", () => ({
  // Used with `new`; an arrow function is not constructible under vitest 4.
  ContentUpdater: vi.fn(function () {
    return {};
  }),
}));
vi.mock("@opennextjs/aws/plugins/edge.js", () => ({
  openNextEdgePlugins: vi.fn(function () {
    return {};
  }),
}));
vi.mock("@opennextjs/aws/plugins/externalMiddleware.js", () => ({
  openNextExternalMiddlewarePlugin: vi.fn(function () {
    return {};
  }),
}));
vi.mock("@opennextjs/aws/plugins/replacement.js", () => ({
  openNextReplacementPlugin: vi.fn(function () {
    return {};
  }),
}));
vi.mock("@opennextjs/aws/plugins/resolve.js", () => ({
  openNextResolvePlugin: vi.fn(function () {
    return {};
  }),
}));
vi.mock("@opennextjs/aws/utils/regex.js", () => ({
  getCrossPlatformPathRegex: vi.fn(() => /test/),
}));

import fs from "node:fs";
import { loadMiddlewareManifest } from "@opennextjs/aws/adapters/config/util.js";
import { copyMiddlewareResources } from "@opennextjs/aws/build/edge/createEdgeBundle.js";
import * as buildHelper from "@opennextjs/aws/build/helper.js";
import { applyCodePatches } from "@opennextjs/aws/build/patch/codePatcher.js";
import { copyTracedFiles } from "@opennextjs/aws/build/copyTracedFiles.js";
import { createServerBundle } from "../../src/opennext/createServerBundle.js";

function makeMockOptions(): buildHelper.BuildOptions {
  return {
    appPath: "/app",
    appBuildOutputPath: "/app",
    outputDir: "/app/.open-next",
    buildDir: "/app/.open-next",
    monorepoRoot: "/app",
    openNextDistDir: "/node_modules/@opennextjs/aws/dist",
    nextVersion: "14.2.0",
    minify: false,
    config: {
      default: {
        runtime: "node" as any,
        override: {},
      },
      functions: {},
      middleware: { external: true },
    },
  } as any;
}

describe("createServerBundle", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(fs.existsSync).mockReturnValue(false);
    vi.mocked(fs.mkdirSync).mockReturnValue(undefined);
    vi.mocked(fs.copyFileSync).mockReturnValue(undefined);
    vi.mocked(buildHelper.getPackagePath).mockReturnValue("");
    vi.mocked(buildHelper.compareSemver).mockReturnValue(false);
    vi.mocked(copyTracedFiles).mockResolvedValue({
      tracedFiles: new Map(),
      manifests: {},
    } as any);
  });

  it("should invoke esbuild with tree-shaking for the default function", async () => {
    const options = makeMockOptions();
    await createServerBundle(options);

    expect(buildHelper.esbuildAsync).toHaveBeenCalled();
    const esbuildCall = vi.mocked(buildHelper.esbuildAsync).mock.calls[0];
    expect(esbuildCall[0].entryPoints).toBeDefined();
    expect(esbuildCall[0].outfile).toContain("index.mjs");
  });

  it("should copy traced files, cache files, and middleware", async () => {
    const options = makeMockOptions();
    await createServerBundle(options);

    expect(copyTracedFiles).toHaveBeenCalled();
    expect(fs.copyFileSync).toHaveBeenCalled();
  });

  it("should apply all expected code patches", async () => {
    const options = makeMockOptions();
    await createServerBundle(options);

    expect(applyCodePatches).toHaveBeenCalled();
    const patchCall = vi.mocked(applyCodePatches).mock.calls[0];
    const patchList = patchCall[3] as string[];

    expect(patchList).toContain("patchFetchCacheForISR");
    expect(patchList).toContain("patchUnstableCacheForISR");
    expect(patchList).toContain("patchNextServer");
    expect(patchList).toContain("patchBackgroundRevalidation");
    expect(patchList).toContain("patchUseCacheForISR");
    expect(patchList).toContain("patchNodeEnvironment");
    expect(patchList).toContain("patchFetchCacheSetMissingWaitUntil");
  });

  it("should produce index.mjs entrypoint in the output package path", async () => {
    const options = makeMockOptions();
    await createServerBundle(options);

    const esbuildCall = vi.mocked(buildHelper.esbuildAsync).mock.calls[0];
    expect(esbuildCall[0].outfile).toMatch(/index\.mjs$/);
  });
});

describe("createServerBundle - middleware edge extraction", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(fs.existsSync).mockReturnValue(false);
    vi.mocked(fs.mkdirSync).mockReturnValue(undefined);
    vi.mocked(fs.copyFileSync).mockReturnValue(undefined);
    vi.mocked(buildHelper.getPackagePath).mockReturnValue("");
    vi.mocked(buildHelper.compareSemver).mockReturnValue(false);
    vi.mocked(copyTracedFiles).mockResolvedValue({
      tracedFiles: new Map(),
      manifests: {},
    } as any);
  });

  function makeMockOptionsWithoutExternalMiddleware(): buildHelper.BuildOptions {
    return {
      appPath: "/app",
      appBuildOutputPath: "/app",
      outputDir: "/app/.open-next",
      buildDir: "/app/.open-next",
      monorepoRoot: "/app",
      openNextDistDir: "/node_modules/@opennextjs/aws/dist",
      nextVersion: "14.2.0",
      minify: false,
      config: {
        default: {
          runtime: "node" as any,
          override: {},
        },
        functions: {},
        middleware: { external: false },
      },
    } as any;
  }

  it("should not copy middleware.mjs when middleware is extracted for edge", async () => {
    vi.mocked(loadMiddlewareManifest).mockReturnValue({
      sortedMiddleware: ["/"],
      middleware: { "/": { files: [], name: "middleware", page: "/" } },
    } as any);

    const options = makeMockOptionsWithoutExternalMiddleware();
    await createServerBundle(options);

    const copyFileCalls = vi.mocked(fs.copyFileSync).mock.calls;
    const middlewareCopyCalls = copyFileCalls.filter(
      ([, dest]) => typeof dest === "string" && dest.endsWith("middleware.mjs"),
    );
    expect(middlewareCopyCalls).toHaveLength(0);
  });

  it("should not copy middleware resources when middleware is extracted for edge", async () => {
    vi.mocked(loadMiddlewareManifest).mockReturnValue({
      sortedMiddleware: ["/"],
      middleware: { "/": { files: [], name: "middleware", page: "/" } },
    } as any);

    const options = makeMockOptionsWithoutExternalMiddleware();
    await createServerBundle(options);

    expect(copyMiddlewareResources).not.toHaveBeenCalled();
  });

  it("should copy middleware.mjs when no middleware entries exist", async () => {
    vi.mocked(loadMiddlewareManifest).mockReturnValue({
      sortedMiddleware: [],
      middleware: { "/": { files: [], name: "middleware", page: "/" } },
    } as any);

    const options = makeMockOptionsWithoutExternalMiddleware();
    await createServerBundle(options);

    const copyFileCalls = vi.mocked(fs.copyFileSync).mock.calls;
    const middlewareCopyCalls = copyFileCalls.filter(
      ([, dest]) => typeof dest === "string" && dest.endsWith("middleware.mjs"),
    );
    expect(middlewareCopyCalls).toHaveLength(1);
  });

  it("should copy middleware resources when no middleware entries exist", async () => {
    vi.mocked(loadMiddlewareManifest).mockReturnValue({
      sortedMiddleware: [],
      middleware: { "/": { files: [], name: "middleware", page: "/" } },
    } as any);

    const options = makeMockOptionsWithoutExternalMiddleware();
    await createServerBundle(options);

    expect(copyMiddlewareResources).toHaveBeenCalled();
  });

  it("should skip middleware copy entirely when config.middleware.external is true", async () => {
    const options = makeMockOptions();
    await createServerBundle(options);

    expect(loadMiddlewareManifest).not.toHaveBeenCalled();
    expect(copyMiddlewareResources).not.toHaveBeenCalled();

    const copyFileCalls = vi.mocked(fs.copyFileSync).mock.calls;
    const middlewareCopyCalls = copyFileCalls.filter(
      ([, dest]) => typeof dest === "string" && dest.endsWith("middleware.mjs"),
    );
    expect(middlewareCopyCalls).toHaveLength(0);
  });
});
