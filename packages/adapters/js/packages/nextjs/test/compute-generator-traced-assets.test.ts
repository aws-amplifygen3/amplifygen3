import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { generateCompute } from "../src/compute-generator.js";
import type { BuildContext } from "../src/types.js";

vi.mock("@aws-amplifygen3/nodejs-server-runtime/builder", () => ({
  bundleProxyEntrypoint: vi.fn(async ({ outfile }: { outfile: string }) => {
    fs.mkdirSync(path.dirname(outfile), { recursive: true });
    fs.writeFileSync(outfile, "// mocked proxy entrypoint\n");
  }),
}));

/**
 * The nft union loop used to copy ONLY traced entries containing a
 * `/node_modules/` segment and `continue` on everything else. Files under the
 * dist dir are covered by the wholesale `copyDir(distDir, ...)`, so the dropped
 * set was exactly the traced files outside BOTH `node_modules` and the dist dir:
 * `outputFileTracingIncludes` runtime assets and non-hoisted workspace package
 * files. Next's own `copyTracedFiles` copies every traced file regardless of
 * location, so the divergence produced bundles that built green and then failed
 * in Lambda with ENOENT / MODULE_NOT_FOUND.
 *
 * The asset path shape asserted here is not invented: a real Next 16.3 Turbopack
 * build of a fixture with `outputFileTracingIncludes: { "/api/hello":
 * ["./data/**\/*"] }` emits `../../../../../data/config.json` in
 * `.next/server/app/api/hello/route.js.nft.json`, which resolves to
 * `<appRoot>/data/config.json` — outside node_modules and outside the dist dir.
 */
describe("generateCompute (traced files outside node_modules)", () => {
  let tempDir: string;
  let projectDir: string;
  let distDir: string;
  let amplifyDir: string;
  let computeDir: string;
  let computeAppDir: string;

  beforeEach(async () => {
    tempDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), "compute-gen-traced-assets-"),
    );
    projectDir = path.join(tempDir, "project");
    distDir = path.join(projectDir, ".next");
    amplifyDir = path.join(projectDir, ".amplify");
    computeDir = path.join(amplifyDir, "compute", "default");
    // packagePath is path.relative(repoRoot, projectDir) === "project", so the
    // app dir is nested one level under the bundle root. That distinction is
    // what the repo-relative destination layout is asserted against below.
    computeAppDir = path.join(computeDir, "project");
    await fsp.mkdir(distDir, { recursive: true });
    await fsp.mkdir(amplifyDir, { recursive: true });
  });

  afterEach(async () => {
    await fsp.rm(tempDir, { recursive: true, force: true });
  });

  function makeCtx(): BuildContext {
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
        middleware: undefined,
      },
      projectDir,
      repoRoot: tempDir,
      distDir,
      config: {},
      nextVersion: "16.3.0",
      buildId: "test-build",
    };
  }

  /** Writes a per-route trace at the same depth a real App Route trace sits. */
  async function writeRouteNft(files: string[]): Promise<string> {
    const routeNftDir = path.join(distDir, "server", "app", "api", "hello");
    await fsp.mkdir(routeNftDir, { recursive: true });
    const routeNft = path.join(routeNftDir, "route.js.nft.json");
    await fsp.writeFile(routeNft, JSON.stringify({ version: 1, files }));
    return routeNft;
  }

  it("copies an outputFileTracingIncludes runtime asset alongside node_modules deps", async () => {
    const assetFile = path.join(projectDir, "data", "config.json");
    await fsp.mkdir(path.dirname(assetFile), { recursive: true });
    await fsp.writeFile(assetFile, '{"greeting":"from-root-data"}\n');

    const nmFile = path.join(
      projectDir,
      "node_modules",
      "next",
      "dist",
      "server",
      "next-server.js",
    );
    await fsp.mkdir(path.dirname(nmFile), { recursive: true });
    await fsp.writeFile(nmFile, "// next-server runtime\n");

    const routeNft = await writeRouteNft([
      path.relative(
        path.join(distDir, "server", "app", "api", "hello"),
        nmFile,
      ),
      path.relative(
        path.join(distDir, "server", "app", "api", "hello"),
        assetFile,
      ),
    ]);
    expect(JSON.parse(await fsp.readFile(routeNft, "utf-8")).files).toContain(
      "../../../../../data/config.json",
    );

    await generateCompute(makeCtx(), amplifyDir, "default");

    const bundledAsset = path.join(computeAppDir, "data", "config.json");
    expect(
      fs.existsSync(bundledAsset),
      `Traced runtime asset missing from the compute bundle: ${bundledAsset}. ` +
        "The server reads it at request time, so the bundle boots and then " +
        "fails with ENOENT in Lambda.",
    ).toBe(true);
    expect(await fsp.readFile(bundledAsset, "utf-8")).toBe(
      '{"greeting":"from-root-data"}\n',
    );

    // The node_modules destination is unaffected: the two destination sets are
    // disjoint even though they share one dedup set.
    expect(
      fs.existsSync(
        path.join(
          computeAppDir,
          "node_modules",
          "next",
          "dist",
          "server",
          "next-server.js",
        ),
      ),
    ).toBe(true);
  });

  it("copies a non-hoisted workspace package file at its repo-relative path", async () => {
    // A monorepo sibling package required at runtime resolves through its own
    // directory, not through any node_modules, so the old loop dropped it and
    // the bundle died with MODULE_NOT_FOUND.
    const sharedFile = path.join(tempDir, "packages", "shared", "index.js");
    await fsp.mkdir(path.dirname(sharedFile), { recursive: true });
    await fsp.writeFile(sharedFile, "module.exports = { shared: true };\n");

    await writeRouteNft([
      path.relative(
        path.join(distDir, "server", "app", "api", "hello"),
        sharedFile,
      ),
    ]);

    await generateCompute(makeCtx(), amplifyDir, "default");

    // Destination is repoRoot-relative under the BUNDLE root, which is Next's
    // own tracing-root layout: a sibling package lands outside the app dir, at
    // the same relative position it occupies in the repo, so the require path
    // that resolved at build time still resolves at runtime.
    const bundledShared = path.join(
      computeDir,
      "packages",
      "shared",
      "index.js",
    );
    expect(
      fs.existsSync(bundledShared),
      `Traced workspace package file missing from the compute bundle: ${bundledShared}`,
    ).toBe(true);
    expect(fs.existsSync(path.join(computeAppDir, "packages"))).toBe(false);
  });

  it("does not reintroduce the pruned dist build cache through a traced entry", async () => {
    // copyDir deliberately drops <distDir>/cache. A traced entry naming a file
    // inside it must not smuggle it back in: the dist-dir skip is what keeps the
    // trace-driven copy from undoing that pruning and bloating the bundle.
    const cacheFile = path.join(distDir, "cache", "webpack", "0.pack");
    await fsp.mkdir(path.dirname(cacheFile), { recursive: true });
    await fsp.writeFile(cacheFile, "x".repeat(1024));

    await writeRouteNft([
      path.relative(
        path.join(distDir, "server", "app", "api", "hello"),
        cacheFile,
      ),
    ]);

    await generateCompute(makeCtx(), amplifyDir, "default");

    expect(fs.existsSync(path.join(computeAppDir, ".next", "cache"))).toBe(
      false,
    );
    expect(fs.existsSync(path.join(computeDir, ".next"))).toBe(false);
  });

  it("does not reintroduce the Turbopack dev tree through its own per-route traces", async () => {
    // Turbopack's `.next/dev` is the whole dev-server dist dir; it carries its
    // own `server/**/*.nft.json`. findNftFiles must not descend into it, or a
    // dev-only dependency would be unioned into the copy set even though copyDir
    // never ships the dev tree itself. This is the V-report failure class: a
    // 239MB `.next/dev` blowing past the compute bundle limit.
    const devOnlyPkg = path.join(
      projectDir,
      "node_modules",
      "dev-only-pkg",
      "index.js",
    );
    await fsp.mkdir(path.dirname(devOnlyPkg), { recursive: true });
    await fsp.writeFile(
      devOnlyPkg,
      "// only a dev-tree trace references this\n",
    );

    const devNftDir = path.join(distDir, "dev", "server", "app");
    await fsp.mkdir(devNftDir, { recursive: true });
    await fsp.writeFile(
      path.join(devNftDir, "page.js.nft.json"),
      JSON.stringify({
        version: 1,
        files: [path.relative(devNftDir, devOnlyPkg)],
      }),
    );
    const devCacheDir = path.join(distDir, "dev", "cache", "turbopack");
    await fsp.mkdir(devCacheDir, { recursive: true });
    await fsp.writeFile(path.join(devCacheDir, "0.pack"), "x".repeat(4096));

    await generateCompute(makeCtx(), amplifyDir, "default");

    expect(
      fs.existsSync(path.join(computeAppDir, ".next", "dev")),
      "The dev-server dist tree was copied into the bundle.",
    ).toBe(false);
    expect(
      fs.existsSync(
        path.join(computeAppDir, "node_modules", "dev-only-pkg", "index.js"),
      ),
      "A trace inside .next/dev was unioned into the copy set.",
    ).toBe(false);
    expect(fs.existsSync(path.join(computeAppDir, "server.cjs"))).toBe(true);
  });

  it("warns and completes the build when a traced non-node_modules file is missing", async () => {
    const routeNft = await writeRouteNft(["../../../../../data/absent.json"]);

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await generateCompute(makeCtx(), amplifyDir, "default");

      const missing = warnSpy.mock.calls
        .map((call) => String(call[0]))
        .filter((line) => line.includes("data/absent.json"));
      expect(missing).toHaveLength(1);
      expect(missing[0]).toContain(routeNft);
    } finally {
      warnSpy.mockRestore();
    }

    expect(fs.existsSync(path.join(computeAppDir, "server.cjs"))).toBe(true);
  });

  it("refuses to copy a traced non-node_modules file that resolves outside the repo", async () => {
    const outsideDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), "compute-gen-traced-external-"),
    );
    const secret = path.join(outsideDir, "secret.txt");
    await fsp.writeFile(secret, "// exfiltrated\n");

    await writeRouteNft([
      path.relative(
        path.join(distDir, "server", "app", "api", "hello"),
        secret,
      ),
    ]);

    await expect(
      generateCompute(makeCtx(), amplifyDir, "default"),
    ).rejects.toThrow(/resolves outside the repo/);
    expect(fs.existsSync(path.join(computeDir, "secret.txt"))).toBe(false);

    await fsp.rm(outsideDir, { recursive: true, force: true });
  });

  it("skips a traced non-node_modules entry that names a directory", async () => {
    const assetDir = path.join(projectDir, "assets");
    await fsp.mkdir(assetDir, { recursive: true });
    await fsp.writeFile(path.join(assetDir, "logo.svg"), "<svg/>\n");

    await writeRouteNft([
      path.relative(
        path.join(distDir, "server", "app", "api", "hello"),
        assetDir,
      ),
    ]);

    // Must not throw EISDIR; the files inside are traced individually.
    await generateCompute(makeCtx(), amplifyDir, "default");

    expect(fs.existsSync(path.join(computeAppDir, "assets"))).toBe(false);
    expect(fs.existsSync(path.join(computeAppDir, "server.cjs"))).toBe(true);
  });
});

/**
 * `<distDir>/standalone` is never the current build's output: Next writes it
 * AFTER the adapter's `onBuildComplete` and, with the default `cleanDistDir`,
 * deletes any earlier one before the adapter runs. The residual exposure is
 * `cleanDistDir: false` plus a prior standalone build, where the stale tree is
 * duplicate output — copying it, and re-unioning the traces inside it, only
 * pushes the bundle toward the 512 MB compute bundle limit.
 */
describe("generateCompute (stale dist-root standalone tree)", () => {
  let tempDir: string;
  let projectDir: string;
  let distDir: string;
  let amplifyDir: string;

  beforeEach(async () => {
    tempDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), "compute-gen-stale-standalone-"),
    );
    projectDir = path.join(tempDir, "project");
    distDir = path.join(projectDir, ".next");
    amplifyDir = path.join(projectDir, ".amplify");
    await fsp.mkdir(distDir, { recursive: true });
    await fsp.mkdir(amplifyDir, { recursive: true });
  });

  afterEach(async () => {
    await fsp.rm(tempDir, { recursive: true, force: true });
  });

  function makeCtx(): BuildContext {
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
        middleware: undefined,
      },
      projectDir,
      repoRoot: tempDir,
      distDir,
      config: {},
      nextVersion: "16.3.0",
      buildId: "test-build",
    };
  }

  it("neither copies the stale standalone tree nor unions the traces inside it", async () => {
    const stalePkg = path.join(
      projectDir,
      "node_modules",
      "stale-only-pkg",
      "index.js",
    );
    await fsp.mkdir(path.dirname(stalePkg), { recursive: true });
    await fsp.writeFile(stalePkg, "// only a stale trace references this\n");

    const staleNftDir = path.join(
      distDir,
      "standalone",
      "project",
      ".next",
      "server",
      "app",
    );
    await fsp.mkdir(staleNftDir, { recursive: true });
    await fsp.writeFile(
      path.join(staleNftDir, "page.js.nft.json"),
      JSON.stringify({
        version: 1,
        files: [path.relative(staleNftDir, stalePkg)],
      }),
    );
    await fsp.writeFile(
      path.join(distDir, "standalone", "project", "server.js"),
      "// stale standalone entry\n",
    );

    await generateCompute(makeCtx(), amplifyDir, "default");

    const computeAppDir = path.join(
      amplifyDir,
      "compute",
      "default",
      "project",
    );
    expect(
      fs.existsSync(path.join(computeAppDir, ".next", "standalone")),
      "A stale <distDir>/standalone tree was copied into the bundle, roughly " +
        "doubling it against the 512 MB compute bundle limit.",
    ).toBe(false);
    expect(
      fs.existsSync(
        path.join(computeAppDir, "node_modules", "stale-only-pkg", "index.js"),
      ),
      "A trace inside the stale standalone tree was unioned into the copy set.",
    ).toBe(false);
    expect(fs.existsSync(path.join(computeAppDir, "server.cjs"))).toBe(true);
  });

  it("still copies a directory named standalone that is not at the dist root", async () => {
    // The skip is scoped to the resolved dist root itself, so a route or asset
    // directory that happens to be named "standalone" is copied intact.
    const routeDir = path.join(distDir, "server", "app", "standalone");
    await fsp.mkdir(routeDir, { recursive: true });
    await fsp.writeFile(path.join(routeDir, "page.js"), "// real route\n");

    await generateCompute(makeCtx(), amplifyDir, "default");

    const computeAppDir = path.join(
      amplifyDir,
      "compute",
      "default",
      "project",
    );
    expect(
      fs.existsSync(
        path.join(
          computeAppDir,
          ".next",
          "server",
          "app",
          "standalone",
          "page.js",
        ),
      ),
    ).toBe(true);
  });
});

/**
 * The `.next` dist dir is copied wholesale (unlike node_modules, which is
 * trace-driven), so build-time and dev-server-only dist-root dirs must be pruned
 * explicitly or they ship. The set mirrors Next's own build-clean survivors
 * (`next build` deletes the dist dir except `/^(cache|dev|lock|trace)/`,
 * next/dist/build/index.js:1279) plus the generated `types` / `diagnostics`
 * dirs and a stale `standalone` tree. Turbopack's `dev` is the headline case:
 * it is the entire dev-server dist dir and its FileSystem cache
 * (`.next/dev/cache/turbopack`, next/dist/lib/turbopack-cache-seed.ts:29) grows
 * to hundreds of MB after `next dev`, blowing past the 512 MB compute bundle limit.
 */
describe("generateCompute (dist-root prune of build/dev-only dirs)", () => {
  let tempDir: string;
  let projectDir: string;
  let amplifyDir: string;

  beforeEach(async () => {
    tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "compute-gen-prune-"));
    projectDir = path.join(tempDir, "project");
    amplifyDir = path.join(projectDir, ".amplify");
    await fsp.mkdir(amplifyDir, { recursive: true });
  });

  afterEach(async () => {
    await fsp.rm(tempDir, { recursive: true, force: true });
  });

  function makeCtx(distDirName: string): BuildContext {
    const distDir = path.join(projectDir, distDirName);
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
        middleware: undefined,
      },
      projectDir,
      repoRoot: tempDir,
      distDir,
      config: {},
      nextVersion: "16.3.0",
      buildId: "test-build",
    };
  }

  const PRUNED = [
    "cache",
    ".cache",
    "dev",
    "lock",
    "trace",
    "types",
    "diagnostics",
  ];

  it.each(PRUNED)(
    "prunes the build/dev-only dist-root dir %s from the bundle",
    async (dirName) => {
      const distDir = path.join(projectDir, ".next");
      const marker = path.join(distDir, dirName, "payload.bin");
      await fsp.mkdir(path.dirname(marker), { recursive: true });
      await fsp.writeFile(marker, "x".repeat(4096));

      await generateCompute(makeCtx(".next"), amplifyDir, "default");

      const computeAppDir = path.join(
        amplifyDir,
        "compute",
        "default",
        "project",
      );
      expect(
        fs.existsSync(path.join(computeAppDir, ".next", dirName)),
        `The build/dev-only dir .next/${dirName} was shipped into the bundle.`,
      ).toBe(false);
    },
  );

  it("preserves the runtime dist-root dirs (server, static) and root manifests", async () => {
    const distDir = path.join(projectDir, ".next");
    const serverFile = path.join(distDir, "server", "app", "page.js");
    const staticFile = path.join(distDir, "static", "chunks", "main.js");
    const manifest = path.join(distDir, "routes-manifest.json");
    for (const f of [serverFile, staticFile]) {
      await fsp.mkdir(path.dirname(f), { recursive: true });
      await fsp.writeFile(f, "// runtime\n");
    }
    await fsp.writeFile(manifest, "{}\n");

    await generateCompute(makeCtx(".next"), amplifyDir, "default");

    const computeAppDir = path.join(
      amplifyDir,
      "compute",
      "default",
      "project",
    );
    expect(
      fs.existsSync(
        path.join(computeAppDir, ".next", "server", "app", "page.js"),
      ),
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(computeAppDir, ".next", "static", "chunks", "main.js"),
      ),
    ).toBe(true);
    expect(
      fs.existsSync(path.join(computeAppDir, ".next", "routes-manifest.json")),
    ).toBe(true);
  });

  it("prunes the same dirs under a custom distDir (next.config distDir)", async () => {
    // Next hardcodes cache/dev/etc. relative to the resolved distDir and exposes
    // no knob to rename them, so honoring ctx.distDir is enough: a `build` dist
    // dir prunes build/dev, build/cache, ... all the same.
    const distDir = path.join(projectDir, "build");
    await fsp.mkdir(path.join(distDir, "dev", "cache", "turbopack"), {
      recursive: true,
    });
    await fsp.writeFile(
      path.join(distDir, "dev", "cache", "turbopack", "0.pack"),
      "x".repeat(4096),
    );
    const serverFile = path.join(distDir, "server", "app", "page.js");
    await fsp.mkdir(path.dirname(serverFile), { recursive: true });
    await fsp.writeFile(serverFile, "// runtime\n");

    await generateCompute(makeCtx("build"), amplifyDir, "default");

    const computeAppDir = path.join(
      amplifyDir,
      "compute",
      "default",
      "project",
    );
    expect(
      fs.existsSync(path.join(computeAppDir, ".next", "dev")),
      "A dev tree under a custom distDir leaked into the bundle.",
    ).toBe(false);
    expect(
      fs.existsSync(
        path.join(computeAppDir, ".next", "server", "app", "page.js"),
      ),
    ).toBe(true);
  });

  it("still copies a nested dir that shares a pruned basename", async () => {
    // The prune is scoped to the resolved dist root only, so a `cache` route dir
    // or a `types` dir nested under server/ is copied intact.
    const distDir = path.join(projectDir, ".next");
    const nestedCache = path.join(
      distDir,
      "server",
      "app",
      "cache",
      "route.js",
    );
    await fsp.mkdir(path.dirname(nestedCache), { recursive: true });
    await fsp.writeFile(nestedCache, "// a real /cache route\n");

    await generateCompute(makeCtx(".next"), amplifyDir, "default");

    const computeAppDir = path.join(
      amplifyDir,
      "compute",
      "default",
      "project",
    );
    expect(
      fs.existsSync(
        path.join(computeAppDir, ".next", "server", "app", "cache", "route.js"),
      ),
    ).toBe(true);
  });
});
