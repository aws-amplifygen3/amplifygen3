import { describe, it, expect, beforeAll } from "vitest";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { createRequire } from "node:module";
import { nodeFileTrace } from "@vercel/nft";
import {
  computeNextServerTrace,
  SERVER_TRACE_ROOT_SPECIFIERS,
} from "../src/server-trace.js";
import type { BuildContext } from "../src/types.js";

// The real monorepo shape this module exists for: the app lives in
// packages/nextjs while `next` is hoisted to the repo root's node_modules.
const repoRoot = path.resolve(__dirname, "../../..");
const projectDir = path.join(repoRoot, "packages/nextjs");
const distDir = path.join(projectDir, ".next");

// `next` is an optional peer dependency of the adapter, so it is not installed
// in the bare unit-build environment. This suite traces the real `next`
// package, so skip it cleanly when `next` cannot be resolved from the adapter
// rather than failing the default build.
const nextInstalled = (() => {
  try {
    createRequire(path.join(projectDir, "package.json")).resolve(
      "next/package.json",
    );
    return true;
  } catch {
    return false;
  }
})();

const TRACE_ROOT_SPECIFIERS = [
  "next/dist/server/lib/start-server",
  "next/dist/server/next",
  "next/dist/server/require-hook",
  "next/dist/server/next-server",
];

function makeCtx(overrides: Partial<BuildContext> = {}): BuildContext {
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
    repoRoot,
    distDir,
    config: {},
    nextVersion: "16.3.0",
    buildId: "test-build-id",
    ...overrides,
  };
}

describe.skipIf(!nextInstalled)("computeNextServerTrace", () => {
  let trace: { version: 1; files: string[] };
  let warnLines: string[];
  let logLines: string[];

  beforeAll(async () => {
    // Capture both channels during the single shared trace: an all-expected
    // trace reports on console.log, and only genuinely-unexpected warnings go
    // to console.warn, so the warning-reporting test needs both to assert the
    // clean build produced no warnings at all.
    warnLines = [];
    logLines = [];
    const originalWarn = console.warn;
    const originalLog = console.log;
    console.warn = (...args: unknown[]) => {
      warnLines.push(args.map(String).join(" "));
    };
    console.log = (...args: unknown[]) => {
      logLines.push(args.map(String).join(" "));
    };
    try {
      trace = await computeNextServerTrace(makeCtx());
    } finally {
      console.warn = originalWarn;
      console.log = originalLog;
    }
  }, 180_000);

  it("returns a version 1 trace with a non-empty file list", () => {
    expect(trace.version).toBe(1);
    expect(trace.files.length).toBeGreaterThan(0);
  });

  it("includes next/dist/server/next.js", () => {
    expect(
      trace.files.some((file) => file.endsWith("next/dist/server/next.js")),
    ).toBe(true);
  });

  it("includes next/dist/server/lib/start-server.js", () => {
    expect(
      trace.files.some((file) =>
        file.endsWith("next/dist/server/lib/start-server.js"),
      ),
    ).toBe(true);
  });

  it("mirrors the trace roots the installed next resolves for standalone", () => {
    // A dropped root survives every file-presence assertion, because each root
    // is also transitively reachable from the others. Expectation must come
    // from next's own source, not from our module.
    const appRequire = createRequire(path.join(projectDir, "package.json"));
    const collectBuildTraces = fs.readFileSync(
      appRequire.resolve("next/dist/build/collect-build-traces.js"),
      "utf-8",
    );
    const nextRoots = [
      ...collectBuildTraces.matchAll(
        /require\.resolve\(\s*'(next\/dist\/server\/[^']+)'\s*\)/g,
      ),
    ].map((match) => match[1]);
    expect(nextRoots.length).toBeGreaterThan(0);
    expect([...new Set(nextRoots)].sort()).toEqual(
      [...SERVER_TRACE_ROOT_SPECIFIERS].sort(),
    );
  });

  it("includes the remaining standalone trace roots", () => {
    for (const suffix of [
      "next/dist/server/require-hook.js",
      "next/dist/server/next-server.js",
    ]) {
      expect(trace.files.some((file) => file.endsWith(suffix))).toBe(true);
    }
  });

  it("resolves every entry against distDir to an existing file", () => {
    const missing = trace.files.filter(
      (file) => !fs.existsSync(path.resolve(distDir, file)),
    );
    expect(missing).toEqual([]);
  });

  it("returns distDir-relative paths, never absolute ones", () => {
    // compute-generator.ts does path.resolve(path.dirname(nftFile), entry), so
    // an absolute or repoRoot-relative entry would resolve to the wrong file.
    const absolute = trace.files.filter((file) => path.isAbsolute(file));
    expect(absolute).toEqual([]);
    // distDir is <projectDir>/.next, so the hoisted node_modules closure must
    // climb out of it. A repoRoot-relative leak would show up as a path
    // starting with "node_modules/" instead.
    const notRebased = trace.files.filter(
      (file) => !file.startsWith("../") && !file.startsWith("./"),
    );
    expect(notRebased).toEqual([]);
  });

  it("traces nothing inside distDir", () => {
    const insideDist = trace.files.filter(
      (file) =>
        !path.relative(distDir, path.resolve(distDir, file)).startsWith(".."),
    );
    expect(insideDist).toEqual([]);
  });

  it("applies the ported ignore list", () => {
    const offenders = {
      devJs: trace.files.filter((file) =>
        /next\/dist\/compiled\/next-server\/.*\.dev\.js$/.test(file),
      ),
      declarations: trace.files.filter((file) => file.endsWith(".d.ts")),
      sourceMaps: trace.files.filter((file) => file.endsWith(".map")),
      compiledWebpack: trace.files.filter((file) =>
        /next\/dist\/compiled\/webpack\/[^/]+$/.test(file),
      ),
      webpack5: trace.files.filter((file) =>
        /node_modules\/webpack5\//.test(file),
      ),
      nextPages: trace.files.filter((file) => /next\/dist\/pages\//.test(file)),
    };
    expect(offenders).toEqual({
      devJs: [],
      declarations: [],
      sourceMaps: [],
      compiledWebpack: [],
      webpack5: [],
      nextPages: [],
    });
  });

  it("returns a sorted, de-duplicated list", () => {
    expect(trace.files).toEqual([...trace.files].sort());
    expect(new Set(trace.files).size).toBe(trace.files.length);
  });

  it("collapses the expected warnings into one count line", () => {
    // next's server closure always produces dozens of unresolvable optional
    // requires (@opentelemetry/api, the native swc binding, sharp's
    // per-platform binaries). Exactly one line may report how many were
    // ignored, in place of the per-warning dump this replaced.
    //
    // Matched case-insensitively and without anchoring to the start of the
    // sentence so it holds for both output shapes: "Ignored N …" on a clean
    // trace and "Separately ignored N …" when something actionable is also
    // reported. Which shape occurs depends on what is installed in the build
    // environment, which is not what this test is about.
    const allLines = [...logLines, ...warnLines];
    const context = `logged lines:\n${allLines.join("\n")}`;
    const summary = allLines.filter((line) =>
      /ignored \d+ unresolved optional dependenc(?:y|ies)\b/i.test(line),
    );
    expect(summary, context).toHaveLength(1);
    expect(summary[0]).toContain("AMPLIFY_TRACE_WARNINGS");

    // The noise itself must not reach the log. These specifiers are always in
    // the raw warning set and always classified benign, so their absence is
    // what proves the suppression ran. Warnings that are NOT known-optional are
    // deliberately still printed, so this cannot assert on every raw line.
    const leakedNoise = allLines.filter((line) =>
      /"(?:critters|sass|webpack|@opentelemetry\/api|react-server-dom-[^"]+|@img\/[^"]+)"/.test(
        line,
      ),
    );
    expect(leakedNoise, context).toEqual([]);

    // The header that made every healthy build look broken is gone outright.
    const alarming = allLines.filter((line) =>
      /trace may be incomplete|@vercel\/nft reported/.test(line),
    );
    expect(alarming, context).toEqual([]);
    expect(allLines.every((line) => line.startsWith("[nextjs]"))).toBe(true);
  });

  it("rejects a repoRoot that does not contain the next install", async () => {
    // base: projectDir is the silent-failure case this guard exists for.
    await expect(
      computeNextServerTrace(makeCtx({ repoRoot: projectDir })),
    ).rejects.toThrow(/does not contain the "next" install/);
    await expect(
      computeNextServerTrace(makeCtx({ repoRoot: projectDir })),
    ).rejects.toThrow(/\[nextjs\]/);
  });

  it("would have produced a partial, non-empty closure under the narrow base", async () => {
    // Justifies the guard above: nft neither throws nor returns [] for a base
    // that excludes the roots. It returns a handful of files that all exist on
    // disk, so no downstream existence check can catch the loss.
    const appRequire = createRequire(path.join(projectDir, "package.json"));
    const roots = TRACE_ROOT_SPECIFIERS.map((specifier) =>
      appRequire.resolve(specifier),
    );
    const result = await nodeFileTrace(roots, {
      base: projectDir,
      processCwd: projectDir,
      mixedModules: true,
      ignore: [
        "**/next/dist/compiled/next-server/**/*.dev.js",
        "**/next/dist/compiled/webpack/*",
        "**/node_modules/webpack5/**/*",
        "**/*.d.ts",
        "**/*.map",
        "**/next/dist/pages/**/*",
      ],
    });
    const degraded = new Set([...result.fileList, ...result.esmFileList]);
    expect(degraded.size).toBeGreaterThan(0);
    expect(degraded.size).toBeLessThan(trace.files.length / 10);
  }, 60_000);

  it("throws naming next and the searched location when next is not installed", async () => {
    const emptyProject = await fsp.mkdtemp(
      path.join(os.tmpdir(), "server-trace-no-next-"),
    );
    try {
      await fsp.writeFile(
        path.join(emptyProject, "package.json"),
        JSON.stringify({ name: "no-next-app", version: "1.0.0" }),
      );
      const promise = computeNextServerTrace(
        makeCtx({
          projectDir: emptyProject,
          repoRoot: emptyProject,
          distDir: path.join(emptyProject, ".next"),
        }),
      );
      await expect(promise).rejects.toThrow(/next/);
      await expect(promise).rejects.toThrow(
        new RegExp(escapeRegExp(emptyProject)),
      );
      await expect(promise).rejects.toThrow(/\[nextjs\]/);
    } finally {
      await fsp.rm(emptyProject, { recursive: true, force: true });
    }
  });
});

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
