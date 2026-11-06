import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import adapter from "../src/adapter.js";
import { CACHE_HANDLER_FILENAME } from "../src/cache-handler-config.js";

const BUILD_TARGET_ENV = "AMPLIFY_NEXT_BUILD_TARGET";
const SERVER_TRACE_FILE = "next-server.js.nft.json";
const SERVER_TRACE_ANCHOR = "next/dist/server/next.js";
const WEBPACK_SENTINEL = path.resolve(
  __dirname,
  "fixtures/traces/webpack-next-server.nft.json",
);

const { traceSpy, sizeSpy, bundleState } = vi.hoisted(() => ({
  traceSpy: vi.fn(),
  sizeSpy: vi.fn(),
  // next-relative module paths the assembler "forgets" to copy, letting a test
  // reproduce the empty-trace bundle: assembly succeeds, the closure is incomplete.
  bundleState: { omittedModules: [] as string[] },
}));

// The real assembler copies the traced `next` closure into the compute app dir,
// which is what the generated server.cjs requires. A mock that never wrote it
// would pin the guard against a bundle shape the pipeline does not produce.
function writeBundledNext(computeAppDir: string): void {
  const nextDir = path.join(computeAppDir, "node_modules", "next");
  fs.mkdirSync(path.join(nextDir, "dist", "server", "lib"), {
    recursive: true,
  });
  const modules: Record<string, string> = {
    "package.json": JSON.stringify({
      name: "next",
      version: "16.3.0",
      main: "./dist/server/next.js",
    }),
    "dist/server/next.js": "module.exports = { NextServer: class {} };\n",
    "dist/server/next-server.js":
      "module.exports.default = class NextNodeServer {};\n",
    "dist/server/lib/start-server.js":
      "module.exports.startServer = () => {};\n",
  };
  for (const [relPath, contents] of Object.entries(modules)) {
    if (bundleState.omittedModules.includes(relPath)) continue;
    fs.writeFileSync(path.join(nextDir, relPath), contents);
  }
}

// Spy that DELEGATES to the real tracer: compute-arm tests exercise @vercel/nft
// for real while the accept-arm can still prove the tracer was never reached.
vi.mock("../src/server-trace.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../src/server-trace.js")>();
  return {
    ...actual,
    computeNextServerTrace: (ctx: any) => {
      traceSpy(ctx);
      return actual.computeNextServerTrace(ctx);
    },
  };
});

function restoreTargetEnv(priorValue: string | undefined): void {
  if (priorValue === undefined) {
    delete process.env[BUILD_TARGET_ENV];
  } else {
    process.env[BUILD_TARGET_ENV] = priorValue;
  }
}

vi.mock("@aws-amplifygen3/deployment-manifest", () => ({
  validateHostingManifest: vi.fn(),
}));

vi.mock("@aws-amplifygen3/deployment-manifest/regex", () => ({
  assertValidRegex: vi.fn(),
}));

vi.mock("../src/compute-generator.js", () => ({
  generateCompute: vi.fn(
    async (ctx: any, amplifyDir: string, computeName: string) => {
      const computeDir = path.join(amplifyDir, "compute", computeName);
      const packagePath = path.relative(ctx.repoRoot, ctx.projectDir);
      const computeAppDir = path.join(computeDir, packagePath);
      fs.mkdirSync(computeAppDir, { recursive: true });
      fs.writeFileSync(path.join(computeAppDir, "index.js"), "");
      fs.writeFileSync(path.join(computeDir, "index.js"), "");
      const nextConfig = ctx.config ?? {};
      fs.writeFileSync(
        path.join(computeAppDir, "server.cjs"),
        `const nextConfig = ${JSON.stringify(nextConfig)};\n`,
      );
      writeBundledNext(computeAppDir);
    },
  ),
  generateMiddlewareCompute: vi.fn().mockResolvedValue(false),
}));

// Spied so a test can prove the closure assertion runs BEFORE Stage 4: when the
// assertion throws, these must never have been reached.
vi.mock("../src/size-validator.js", () => ({
  validateComputeBundleSize: vi.fn((dir: string) => sizeSpy(dir)),
  validateStaticAssetSizes: vi.fn(),
}));

describe("adapter", () => {
  describe("name", () => {
    it("has the correct adapter name", () => {
      expect(adapter.name).toBe("amplify-nextjs-adapter");
    });
  });

  describe("modifyConfig", () => {
    it("sets output to standalone during production build phase", async () => {
      const result = await adapter.modifyConfig(
        { reactStrictMode: true },
        { phase: "phase-production-build", nextVersion: "16.2.0" },
      );

      expect(result.output).toBe("standalone");
      expect(result.reactStrictMode).toBe(true);
    });

    it("preserves a SIBLING's explicit output: export (inherited adapter, not the target)", async () => {
      // Repo-wide build: a sibling that declares output: "export" inherits this
      // adapter. Its config.configFile identifies it as NOT the Amplify target, so
      // modifyConfig must keep "export" — overriding it would emit the wrong
      // artifact set / fail export checks for an unrelated app.
      const prior = process.env[BUILD_TARGET_ENV];
      const repoRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "modcfg-"));
      const targetApp = path.join(repoRoot, "apps", "web");
      const siblingApp = path.join(repoRoot, "apps", "site");
      await fsp.mkdir(siblingApp, { recursive: true });
      process.env[BUILD_TARGET_ENV] = targetApp;
      try {
        const result = await adapter.modifyConfig(
          {
            output: "export",
            reactStrictMode: true,
            configFile: path.join(siblingApp, "next.config.js"),
          },
          { phase: "phase-production-build", nextVersion: "16.2.0" },
        );

        expect(result.output).toBe("export");
        expect(result.compress).toBe(false);
        expect(result.reactStrictMode).toBe(true);
      } finally {
        restoreTargetEnv(prior);
        await fsp.rm(repoRoot, { recursive: true, force: true });
      }
    });

    it("preserves output: export even for the TARGET (static export is first-class)", async () => {
      // A customer who set output: "export" is deploying a static site; Amplify
      // honors it (onBuildComplete emits a static-only .amplify) rather than
      // forcing standalone. This holds even when this app IS the Amplify target.
      const prior = process.env[BUILD_TARGET_ENV];
      const targetApp = await fsp.mkdtemp(
        path.join(os.tmpdir(), "modcfg-tgt-"),
      );
      process.env[BUILD_TARGET_ENV] = targetApp;
      try {
        const result = await adapter.modifyConfig(
          {
            output: "export",
            configFile: path.join(targetApp, "next.config.js"),
          },
          { phase: "phase-production-build", nextVersion: "16.2.0" },
        );

        expect(result.output).toBe("export");
        expect(result.compress).toBe(false);
      } finally {
        restoreTargetEnv(prior);
        await fsp.rm(targetApp, { recursive: true, force: true });
      }
    });

    it("leaves an explicit output: standalone as-is", async () => {
      const result = await adapter.modifyConfig(
        { output: "standalone" },
        { phase: "phase-production-build", nextVersion: "16.2.0" },
      );

      expect(result.output).toBe("standalone");
      expect(result.compress).toBe(false);
    });

    it("preserves existing config properties", async () => {
      const result = await adapter.modifyConfig(
        { experimental: { ppr: true }, basePath: "/app" },
        { phase: "phase-production-build", nextVersion: "16.2.0" },
      );

      expect(result.experimental).toEqual({ ppr: true });
      expect(result.basePath).toBe("/app");
      expect(result.output).toBe("standalone");
    });

    it("does not inject a cache handler into the build config", async () => {
      const result = await adapter.modifyConfig(
        {},
        { phase: "phase-production-build", nextVersion: "16.2.0" },
      );

      expect(result.output).toBe("standalone");
      expect(result.cacheHandler).toBeUndefined();
      expect(result.cacheMaxMemorySize).toBeUndefined();
    });

    it("preserves a customer-provided cache handler", async () => {
      const result = await adapter.modifyConfig(
        { cacheHandler: "./customer-handler.js", cacheMaxMemorySize: 52428800 },
        { phase: "phase-production-build", nextVersion: "16.2.0" },
      );

      expect(result.cacheHandler).toBe("./customer-handler.js");
      expect(result.cacheMaxMemorySize).toBe(52428800);
      expect(result.output).toBe("standalone");
    });

    it("does not set output for non-production phases", async () => {
      const result = await adapter.modifyConfig(
        { reactStrictMode: true },
        { phase: "phase-development-server", nextVersion: "16.2.0" },
      );

      expect(result.output).toBeUndefined();
      expect(result.reactStrictMode).toBe(true);
    });

    it("returns config unchanged for export phase", async () => {
      const config = { output: "export" as const, distDir: "out" };
      const result = await adapter.modifyConfig(config, {
        phase: "phase-export",
        nextVersion: "16.2.0",
      });

      expect(result).toEqual(config);
    });

    it("defaults a default-config sibling (no explicit output) to standalone", async () => {
      // A sibling with no next.config (so no configFile, no explicit output)
      // inherits the adapter. There is no per-app signal here, but there is also
      // nothing to preserve: output is unset, so defaulting to standalone is the
      // correct outcome regardless of whether this is target or sibling. (Only
      // onBuildComplete's ctx.projectDir gate decides who emits .amplify.)
      const prior = process.env[BUILD_TARGET_ENV];
      process.env[BUILD_TARGET_ENV] = path.join(os.tmpdir(), "some-other-app");
      try {
        const result = await adapter.modifyConfig(
          { reactStrictMode: true },
          { phase: "phase-production-build", nextVersion: "16.2.0" },
        );

        expect(result.output).toBe("standalone");
        expect(result.compress).toBe(false);
        expect(result.reactStrictMode).toBe(true);
      } finally {
        restoreTargetEnv(prior);
      }
    });
  });

  describe("onBuildComplete", () => {
    let tempDir: string;
    let projectDir: string;
    let distDir: string;

    // Hermetic stand-in for `next`: the 4 specifiers the tracer resolves,
    // interlinked so a real @vercel/nft run yields a small closure. Installed at
    // projectDir so distDir-relative entries are `../node_modules/next/...` —
    // byte-for-byte the shape of a real webpack trace.
    async function installFakeNext(atDir: string): Promise<void> {
      const nextDir = path.join(atDir, "node_modules", "next");
      const serverDir = path.join(nextDir, "dist", "server");
      await fsp.mkdir(path.join(serverDir, "lib"), { recursive: true });
      await fsp.writeFile(
        path.join(nextDir, "package.json"),
        JSON.stringify({
          name: "next",
          version: "16.3.0",
          main: "./dist/server/next.js",
        }),
      );
      await fsp.writeFile(
        path.join(serverDir, "next.js"),
        "const NextServer = require('./next-server.js');\n" +
          "require('./require-hook.js');\n" +
          "module.exports = { NextServer };\n",
      );
      await fsp.writeFile(
        path.join(serverDir, "next-server.js"),
        "module.exports = class NextServer {};\n",
      );
      await fsp.writeFile(
        path.join(serverDir, "require-hook.js"),
        "module.exports = {};\n",
      );
      await fsp.writeFile(
        path.join(serverDir, "lib", "start-server.js"),
        "const n = require('../next.js');\nmodule.exports.startServer = () => n;\n",
      );
    }

    beforeEach(async () => {
      tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "adapter-test-"));
      projectDir = path.join(tempDir, "project");
      distDir = path.join(projectDir, ".next");
      await fsp.mkdir(distDir, { recursive: true });
      await fsp.writeFile(
        path.join(projectDir, "package.json"),
        JSON.stringify({ name: "fixture-app" }),
      );
      await installFakeNext(projectDir);
      traceSpy.mockClear();
      sizeSpy.mockClear();
      bundleState.omittedModules = [];
    });

    afterEach(async () => {
      await fsp.rm(tempDir, { recursive: true, force: true });
    });

    // Minimal BuildContext for a target app with empty outputs (no pages,
    // routes, or middleware) — enough to drive onBuildComplete's compute +
    // manifest path without scaffolding a full .next tree.
    function makeBuildCtx(): any {
      return {
        routing: {
          beforeMiddleware: [],
          beforeFiles: [],
          afterFiles: [],
          dynamicRoutes: [],
          onMatch: [],
          fallback: [],
          shouldNormalizeNextData: false,
          rsc: {
            header: "RSC",
            varyHeader: "RSC",
            contentTypeHeader: "text/x-component",
            prefetchHeader: "Next-Router-Prefetch",
            suffixes: {
              static: ".rsc",
              dynamic: ".rsc",
              prefetch: ".prefetch.rsc",
            },
          },
        },
        outputs: {
          pages: [],
          appPages: [],
          pagesApi: [],
          appRoutes: [],
          prerenders: [],
          staticFiles: [],
        },
        projectDir,
        repoRoot: tempDir,
        distDir,
        config: {},
        nextVersion: "16.2.0",
        buildId: "abc123",
      };
    }

    it("creates .amplify output directory", async () => {
      const ctx = {
        routing: {
          beforeMiddleware: [],
          beforeFiles: [],
          afterFiles: [],
          dynamicRoutes: [],
          onMatch: [],
          fallback: [],
          shouldNormalizeNextData: false,
          rsc: {
            header: "RSC",
            varyHeader: "RSC",
            contentTypeHeader: "text/x-component",
            prefetchHeader: "Next-Router-Prefetch",
            suffixes: {
              static: ".rsc",
              dynamic: ".rsc",
              prefetch: ".prefetch.rsc",
            },
          },
        },
        outputs: {
          pages: [],
          appPages: [],
          pagesApi: [],
          appRoutes: [],
          prerenders: [],
          staticFiles: [],
        },
        projectDir,
        repoRoot: tempDir,
        distDir,
        config: {},
        nextVersion: "16.2.0",
        buildId: "abc123",
      };

      await adapter.onBuildComplete(ctx);

      const amplifyDir = path.join(projectDir, ".amplify");
      expect(fs.existsSync(amplifyDir)).toBe(true);
      expect(fs.existsSync(path.join(amplifyDir, "static"))).toBe(true);
      expect(
        fs.existsSync(path.join(amplifyDir, "deployment-manifest.json")),
      ).toBe(true);

      const manifest = JSON.parse(
        fs.readFileSync(
          path.join(amplifyDir, "deployment-manifest.json"),
          "utf-8",
        ),
      );
      expect(manifest.version).toBe(1);
    });

    it("emits nothing for a sibling app when a different app is the Amplify target", async () => {
      // A repo-wide build command builds sibling apps too; their `next build`
      // inherits NEXT_ADAPTER_PATH and runs this adapter. Only the targeted app
      // should emit `.amplify` — a sibling must be a no-op.
      const prior = process.env[BUILD_TARGET_ENV];
      const otherApp = path.join(tempDir, "some-other-targeted-app");
      await fsp.mkdir(otherApp, { recursive: true });
      process.env[BUILD_TARGET_ENV] = otherApp;
      try {
        const ctx = {
          routing: {
            beforeMiddleware: [],
            beforeFiles: [],
            afterFiles: [],
            dynamicRoutes: [],
            onMatch: [],
            fallback: [],
            shouldNormalizeNextData: false,
            rsc: {
              header: "RSC",
              varyHeader: "RSC",
              contentTypeHeader: "text/x-component",
              prefetchHeader: "Next-Router-Prefetch",
              suffixes: {
                static: ".rsc",
                dynamic: ".rsc",
                prefetch: ".prefetch.rsc",
              },
            },
          },
          outputs: {
            pages: [],
            appPages: [],
            pagesApi: [],
            appRoutes: [],
            prerenders: [],
            staticFiles: [],
          },
          projectDir,
          repoRoot: tempDir,
          distDir,
          config: {},
          nextVersion: "16.2.0",
          buildId: "sibling",
        };

        await adapter.onBuildComplete(ctx);

        expect(fs.existsSync(path.join(projectDir, ".amplify"))).toBe(false);
      } finally {
        restoreTargetEnv(prior);
      }
    });

    it("copies public/ assets into .amplify/static (regression)", async () => {
      const publicDir = path.join(projectDir, "public");
      await fsp.mkdir(publicDir, { recursive: true });
      await fsp.writeFile(path.join(publicDir, "next.svg"), "<svg></svg>");

      const ctx = {
        routing: {
          beforeMiddleware: [],
          beforeFiles: [],
          afterFiles: [],
          dynamicRoutes: [],
          onMatch: [],
          fallback: [],
          shouldNormalizeNextData: false,
          rsc: {
            header: "RSC",
            varyHeader: "RSC",
            contentTypeHeader: "text/x-component",
            prefetchHeader: "Next-Router-Prefetch",
            suffixes: {
              static: ".rsc",
              dynamic: ".rsc",
              prefetch: ".prefetch.rsc",
            },
          },
        },
        outputs: {
          pages: [],
          appPages: [],
          pagesApi: [],
          appRoutes: [],
          prerenders: [],
          staticFiles: [],
        },
        projectDir,
        repoRoot: tempDir,
        distDir,
        config: {},
        nextVersion: "16.2.0",
        buildId: "public123",
      };

      await adapter.onBuildComplete(ctx);

      const copied = path.join(projectDir, ".amplify", "static", "next.svg");
      expect(fs.existsSync(copied)).toBe(true);
      expect(fs.readFileSync(copied, "utf-8")).toBe("<svg></svg>");
    });

    it("cleans existing .amplify directory before rebuild", async () => {
      const amplifyDir = path.join(projectDir, ".amplify");
      await fsp.mkdir(amplifyDir, { recursive: true });
      await fsp.writeFile(path.join(amplifyDir, "stale.txt"), "old");

      const ctx = {
        routing: {
          beforeMiddleware: [],
          beforeFiles: [],
          afterFiles: [],
          dynamicRoutes: [],
          onMatch: [],
          fallback: [],
          shouldNormalizeNextData: false,
          rsc: {
            header: "RSC",
            varyHeader: "RSC",
            contentTypeHeader: "text/x-component",
            prefetchHeader: "Next-Router-Prefetch",
            suffixes: {
              static: ".rsc",
              dynamic: ".rsc",
              prefetch: ".prefetch.rsc",
            },
          },
        },
        outputs: {
          pages: [],
          appPages: [],
          pagesApi: [],
          appRoutes: [],
          prerenders: [],
          staticFiles: [],
        },
        projectDir,
        repoRoot: tempDir,
        distDir,
        config: {},
        nextVersion: "16.2.0",
        buildId: "def456",
      };

      await adapter.onBuildComplete(ctx);

      expect(fs.existsSync(path.join(amplifyDir, "stale.txt"))).toBe(false);
    });

    // --- next-server.js.nft.json (validity-gated write) ---

    describe("server trace", () => {
      function tracePath(): string {
        return path.join(distDir, SERVER_TRACE_FILE);
      }

      function readTrace(): { version?: unknown; files: string[] } {
        return JSON.parse(fs.readFileSync(tracePath(), "utf-8"));
      }

      function anchorEntries(files: string[]): string[] {
        return files.filter(
          (entry) =>
            path
              .resolve(distDir, entry)
              .split(path.sep)
              .join("/")
              .endsWith(`/${SERVER_TRACE_ANCHOR}`) &&
            fs.existsSync(path.resolve(distDir, entry)),
        );
      }

      // A synthetic stand-in is never substituted for the vendored real trace:
      // it can satisfy every assertion here while the production predicate is
      // wrong, so absence is fatal rather than a fallback.
      function sentinelBytes(): Buffer {
        if (!fs.existsSync(WEBPACK_SENTINEL)) {
          throw new Error(
            `missing vendored webpack trace fixture at ${WEBPACK_SENTINEL}. ` +
              "It is a tracked test fixture holding a real `next build` " +
              "next-server.js.nft.json; restore it from git rather than " +
              "substituting a synthetic trace.",
          );
        }
        return fs.readFileSync(WEBPACK_SENTINEL);
      }

      it("leaves a usable native trace byte-identical and never invokes the tracer", async () => {
        // Given a webpack build's own next-server.js.nft.json already on disk
        const before = sentinelBytes();
        await fsp.writeFile(tracePath(), before);

        // When the adapter runs
        await adapter.onBuildComplete(makeBuildCtx());

        // Then the file is untouched and no trace was computed
        expect(fs.readFileSync(tracePath()).equals(before)).toBe(true);
        expect(traceSpy).not.toHaveBeenCalled();
        expect(anchorEntries(readTrace().files).length).toBeGreaterThan(0);
      });

      it("computes and writes the trace when the file is absent (Turbopack)", async () => {
        // Given no next-server.js.nft.json (Turbopack + adapter emits none)
        expect(fs.existsSync(tracePath())).toBe(false);

        // When the adapter runs
        await adapter.onBuildComplete(makeBuildCtx());

        // Then a real closure is written, resolvable from distDir
        const parsed = readTrace();
        expect(traceSpy).toHaveBeenCalledTimes(1);
        expect(parsed.version).toBe(1);
        // Regression guard for the {version:1,files:[]} shape: an empty trace
        // passes every existence check downstream and only dies in Lambda.
        expect(parsed.files.length).toBeGreaterThan(0);
        expect(anchorEntries(parsed.files).length).toBeGreaterThan(0);
      });

      it("writes no trace at all for an output: export build", async () => {
        // Given an export build (no server, and no resolvable trace roots)
        await scaffoldExport(path.join(projectDir, "out"));

        await adapter.onBuildComplete(makeExportCtx());

        expect(fs.existsSync(tracePath())).toBe(false);
        expect(traceSpy).not.toHaveBeenCalled();
      });

      it("does not write next-minimal-server.js.nft.json (nothing reads it)", async () => {
        await adapter.onBuildComplete(makeBuildCtx());

        expect(
          fs.existsSync(path.join(distDir, "next-minimal-server.js.nft.json")),
        ).toBe(false);
      });

      it("overwrites a structurally valid but EMPTY trace", async () => {
        // Given the exact artifact shape that shipped the original regression
        await fsp.writeFile(
          tracePath(),
          JSON.stringify({ version: 1, files: [] }),
        );

        await adapter.onBuildComplete(makeBuildCtx());

        expect(traceSpy).toHaveBeenCalledTimes(1);
        expect(readTrace().files.length).toBeGreaterThan(0);
      });

      it("overwrites an unparseable trace", async () => {
        await fsp.writeFile(tracePath(), "{ truncated");

        await adapter.onBuildComplete(makeBuildCtx());

        expect(traceSpy).toHaveBeenCalledTimes(1);
        expect(anchorEntries(readTrace().files).length).toBeGreaterThan(0);
      });

      it("overwrites a trace whose entries do not resolve to the next server", async () => {
        // Given a non-empty trace that carries only per-route style entries —
        // the Turbopack per-route union has this shape and lacks the server.
        await fsp.writeFile(
          tracePath(),
          JSON.stringify({
            version: 1,
            files: ["../node_modules/next/dist/compiled/does-not-exist.js"],
          }),
        );

        await adapter.onBuildComplete(makeBuildCtx());

        expect(traceSpy).toHaveBeenCalledTimes(1);
        expect(anchorEntries(readTrace().files).length).toBeGreaterThan(0);
      });
    });

    // --- post-assembly entrypoint closure guard ---

    describe("compute entrypoint closure", () => {
      function computeAppDir(): string {
        return path.join(
          projectDir,
          ".amplify",
          "compute",
          "default",
          path.relative(tempDir, projectDir),
        );
      }

      it("throws naming next/dist/server/next.js when the bundle lacks the Next server", async () => {
        // Given a bundle assembled without the traced Next server
        bundleState.omittedModules = ["dist/server/next.js"];

        // When the adapter finishes the build
        // Then it fails, naming the module that would be absent at runtime
        await expect(adapter.onBuildComplete(makeBuildCtx())).rejects.toThrow(
          /next\/dist\/server\/next\.js/,
        );
      });

      it("throws when the bundle lacks start-server", async () => {
        bundleState.omittedModules = ["dist/server/lib/start-server.js"];

        await expect(adapter.onBuildComplete(makeBuildCtx())).rejects.toThrow(
          /next\/dist\/server\/lib\/start-server\.js/,
        );
      });

      it("throws when the server file is bundled but `next/package.json` is not", async () => {
        // Given a bundle carrying the server file with no package.json to reach
        // it: `require('next')` skips the bundle's copy and resolves the
        // project's, so the file's mere presence is not proof of a usable closure.
        bundleState.omittedModules = ["package.json"];

        await expect(adapter.onBuildComplete(makeBuildCtx())).rejects.toThrow(
          /does not resolve inside the compute bundle/,
        );
      });

      it("throws when `next` resolves only OUTSIDE the bundle", async () => {
        // Given a bundle with no `next` at all: Node's upward walk still finds
        // the project's own node_modules/next, which the artifact never ships.
        bundleState.omittedModules = [
          "package.json",
          "dist/server/next.js",
          "dist/server/next-server.js",
          "dist/server/lib/start-server.js",
        ];

        await expect(adapter.onBuildComplete(makeBuildCtx())).rejects.toThrow(
          /outside the bundle/,
        );
      });

      it("does not throw when the closure is complete", async () => {
        await expect(
          adapter.onBuildComplete(makeBuildCtx()),
        ).resolves.toBeUndefined();

        expect(
          fs.existsSync(
            path.join(computeAppDir(), "node_modules", SERVER_TRACE_ANCHOR),
          ),
        ).toBe(true);
      });

      it("runs after the Stage 2b server.cjs rewrite and before Stage 4 size validation", async () => {
        // Given a bundle that will fail the closure assertion
        bundleState.omittedModules = ["dist/server/next.js"];

        await expect(adapter.onBuildComplete(makeBuildCtx())).rejects.toThrow(
          /Compute bundle validation failed/,
        );

        // Then Stage 2b had already bundled the cache handler and rewritten
        // server.cjs, so the asserted entrypoint is the one that would ship...
        expect(
          fs.existsSync(
            path.join(computeAppDir(), ".next", CACHE_HANDLER_FILENAME),
          ),
        ).toBe(true);
        // ...and Stage 4 was never reached.
        expect(sizeSpy).not.toHaveBeenCalled();
      });
    });

    // --- static export (output: "export") ---

    function makeExportCtx(overrides: Record<string, any> = {}) {
      return {
        routing: {
          beforeMiddleware: [],
          beforeFiles: [],
          afterFiles: [],
          dynamicRoutes: [],
          onMatch: [],
          fallback: [],
          shouldNormalizeNextData: false,
          rsc: {
            header: "RSC",
            varyHeader: "RSC",
            contentTypeHeader: "text/x-component",
            prefetchHeader: "Next-Router-Prefetch",
            suffixes: {
              static: ".rsc",
              dynamic: ".rsc",
              prefetch: ".prefetch.rsc",
            },
          },
        },
        outputs: {
          pages: [],
          appPages: [],
          pagesApi: [],
          appRoutes: [],
          prerenders: [],
          staticFiles: [],
        },
        projectDir,
        repoRoot: tempDir,
        distDir,
        config: { output: "export" },
        nextVersion: "16.2.0",
        buildId: "exp1",
        ...overrides,
      } as any;
    }

    // Write a fake export out/ tree and an export-detail.json pointing at it.
    async function scaffoldExport(outDir: string) {
      await fsp.mkdir(path.join(outDir, "_next", "static", "chunks"), {
        recursive: true,
      });
      await fsp.writeFile(path.join(outDir, "index.html"), "<html>home</html>");
      await fsp.writeFile(
        path.join(outDir, "about.html"),
        "<html>about</html>",
      );
      await fsp.writeFile(path.join(outDir, "404.html"), "<html>404</html>");
      await fsp.writeFile(
        path.join(outDir, "_next", "static", "chunks", "main.js"),
        "console.log(1)",
      );
      await fsp.writeFile(
        path.join(distDir, "export-detail.json"),
        JSON.stringify({ version: 1, outDirectory: outDir, success: true }),
      );
    }

    it("copies the export out/ tree into .amplify/static and emits a compute-less manifest", async () => {
      const outDir = path.join(projectDir, "out");
      await scaffoldExport(outDir);

      await adapter.onBuildComplete(makeExportCtx());

      const amplifyStatic = path.join(projectDir, ".amplify", "static");
      expect(
        fs.readFileSync(path.join(amplifyStatic, "index.html"), "utf-8"),
      ).toBe("<html>home</html>");
      expect(
        fs.readFileSync(path.join(amplifyStatic, "about.html"), "utf-8"),
      ).toBe("<html>about</html>");
      expect(
        fs.existsSync(
          path.join(amplifyStatic, "_next", "static", "chunks", "main.js"),
        ),
      ).toBe(true);

      const manifest = JSON.parse(
        fs.readFileSync(
          path.join(projectDir, ".amplify", "deployment-manifest.json"),
          "utf-8",
        ),
      );
      // Static-only: no compute entries, and no route targets compute.
      expect(manifest.compute).toEqual({});
      expect(
        manifest.routes.every(
          (r: any) =>
            r.target?.kind !== "compute" && r.fallback?.kind !== "compute",
        ),
      ).toBe(true);
      // No compute/ directory emitted.
      expect(fs.existsSync(path.join(projectDir, ".amplify", "compute"))).toBe(
        false,
      );
    });

    it("places export files under basePath in .amplify/static", async () => {
      const outDir = path.join(projectDir, "out");
      await scaffoldExport(outDir);

      await adapter.onBuildComplete(
        makeExportCtx({ config: { output: "export", basePath: "/docs" } }),
      );

      const amplifyStatic = path.join(projectDir, ".amplify", "static");
      expect(
        fs.existsSync(path.join(amplifyStatic, "docs", "index.html")),
      ).toBe(true);
      expect(
        fs.existsSync(path.join(amplifyStatic, "docs", "about.html")),
      ).toBe(true);
    });

    it("falls back to <projectDir>/out when export-detail.json is absent", async () => {
      const outDir = path.join(projectDir, "out");
      await scaffoldExport(outDir);
      // Remove the detail file to force the default-location fallback.
      await fsp.rm(path.join(distDir, "export-detail.json"), { force: true });

      await adapter.onBuildComplete(makeExportCtx());

      expect(
        fs.existsSync(
          path.join(projectDir, ".amplify", "static", "index.html"),
        ),
      ).toBe(true);
    });

    it("throws a clear error when an export build produced no out directory", async () => {
      // output: export but no export-detail.json and no out/ dir on disk.
      await expect(adapter.onBuildComplete(makeExportCtx())).rejects.toThrow(
        /produced no export directory/,
      );
    });

    it("skips a sibling export build (not the Amplify target)", async () => {
      const outDir = path.join(projectDir, "out");
      await scaffoldExport(outDir);
      const prior = process.env.AMPLIFY_NEXT_BUILD_TARGET;
      process.env.AMPLIFY_NEXT_BUILD_TARGET = path.join(
        tempDir,
        "some-other-app",
      );
      try {
        await adapter.onBuildComplete(makeExportCtx());
        // Gate runs before the export branch, so nothing is emitted.
        expect(fs.existsSync(path.join(projectDir, ".amplify", "static"))).toBe(
          false,
        );
      } finally {
        if (prior === undefined) delete process.env.AMPLIFY_NEXT_BUILD_TARGET;
        else process.env.AMPLIFY_NEXT_BUILD_TARGET = prior;
      }
    });
  });
});
