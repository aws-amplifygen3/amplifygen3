import fs from "node:fs";
import fsp from "node:fs/promises";
import { createRequire } from "node:module";
import crypto from "node:crypto";
import path from "node:path";
import {
  type HostingManifest,
  validateHostingManifest,
} from "@aws-amplifygen3/deployment-manifest";
import {
  validateFilepaths,
  scanSourceForExternalSymlinks,
  assertValidFilepaths,
} from "./filepath-validator.js";
import {
  generateHostingManifest,
  generateStaticExportManifest,
  computeRouteOwnedUrlPaths,
  usesBuiltInImageLoader,
} from "./manifest-generator.js";
import {
  processStaticAssets,
  copyPublicAssets,
  copyStaticExport,
} from "./static-asset-processor.js";
import {
  generateCompute,
  generateMiddlewareCompute,
  stripMiddlewareFromCompute,
} from "./compute-generator.js";
import { stripTrailingSlashRedirectsFromCompute } from "./trailing-slash-redirects.js";
import {
  validateComputeBundleSize,
  validateStaticAssetSizes,
} from "./size-validator.js";
import { bundleCacheHandler } from "./cache-handler-config.js";
import {
  computeNextServerTrace,
  SERVER_TRACE_ROOT_SPECIFIERS,
} from "./server-trace.js";
import type { BuildContext } from "./types.js";

const LOG_PREFIX = "[nextjs]";
const COMPUTE_NAME = "default";

const SERVER_TRACE_FILE = "next-server.js.nft.json";

/**
 * Anchor module for the trace-validity check. Measured against next@16.3.0: it
 * appears exactly once in a real webpack `next-server.js.nft.json` (1994 files)
 * and in NONE of Turbopack's per-route traces (union of 123 files), so its
 * presence is what separates a genuine server closure from a well-formed but
 * useless one. Swapping it for a module the per-route traces also carry would
 * make the predicate accept an incomplete trace.
 */
const SERVER_TRACE_ANCHOR = "next/dist/server/next.js";

/**
 * Absolute path of the app Amplify was asked to build, set by the opennext driver
 * before it runs the project's build. `next build` loads this adapter via
 * NEXT_ADAPTER_PATH; when a repo-wide build command (`turbo run build`,
 * `pnpm -r build`) is the project's build script, that env is inherited by
 * EVERY sibling app's `next build` too. `onBuildComplete` gates on this target
 * (against its reliable `ctx.projectDir`) so a leaked NEXT_ADAPTER_PATH is inert
 * in sibling builds instead of making unrelated workspaces emit `.amplify`.
 */
const BUILD_TARGET_ENV = "AMPLIFY_NEXT_BUILD_TARGET";

function log(message: string): void {
  console.log(`${LOG_PREFIX} ${message}`);
}

function reportImageOptimization(config: Record<string, any>): void {
  const images = config?.images;
  if (!images || images.unoptimized) return;

  // The absent /_next/image route is deliberate, so say so once.
  if (!usesBuiltInImageLoader(images)) {
    const via = images.loaderFile
      ? "images.loaderFile"
      : `loader "${images.loader}"`;
    log(
      `Image optimization disabled: ${via} serves images directly, bypassing Amplify.`,
    );
  }
}

/**
 * Whether this `onBuildComplete` is for the app Amplify targeted. Returns true
 * when no target is set (direct `next build` with NEXT_ADAPTER_PATH, e.g. the
 * single-app fork path or tests) so existing single-app behavior is unchanged.
 * Compares real paths so symlinked or differently-spelled paths still match.
 *
 * `onBuildComplete`'s `ctx.projectDir` is the absolute app directory in every
 * invocation (verified against Next 16.2), so it gates reliably and ensures only
 * the target ever emits `.amplify`. `modifyConfig` has no such context field, but
 * it can still identify the target in the one case that matters — see
 * `isModifyConfigTarget`.
 */
function buildsTargetApp(appDir: string): boolean {
  const target = process.env[BUILD_TARGET_ENV];
  if (!target) return true;
  try {
    return fs.realpathSync(appDir) === fs.realpathSync(target);
  } catch {
    return false;
  }
}

/**
 * Whether the `next build` running `modifyConfig` is building the Amplify target.
 *
 * `modifyConfig`'s context is only `{ phase, nextVersion }`, and for a
 * default-config app built from a repo root, cwd/distDir are the repo root for
 * the target and every sibling alike — no signal distinguishes them. But the
 * only decision `modifyConfig` makes that must differ between target and sibling
 * is whether to override an *explicit* `output` mode, and an explicit `output`
 * can only come from a `next.config` file — in which case the resolved config
 * carries `configFile`, the absolute path to *that app's own* config. So
 * whenever the distinction matters, a reliable signal exists.
 *
 * Returns true when no target is set (direct `next build`, single-app fork path,
 * tests) or when `configFile`'s directory matches the target. Falls back to cwd
 * only if `configFile` is absent — which coincides with the app having no
 * explicit `output`, so the fallback's imprecision never changes the outcome.
 */
function isModifyConfigTarget(config: Record<string, any>): boolean {
  const target = process.env[BUILD_TARGET_ENV];
  if (!target) return true;
  const configFile = config?.configFile;
  const appDir =
    typeof configFile === "string" && configFile.length > 0
      ? path.dirname(configFile)
      : process.cwd();
  try {
    return fs.realpathSync(appDir) === fs.realpathSync(target);
  } catch {
    return false;
  }
}

/**
 * Locate the directory an `output: "export"` build wrote its static site to.
 *
 * `next build` records the absolute output path in `<distDir>/export-detail.json`
 * as `outDirectory` — authoritative across a custom `distDir` (`out`, `dist`,
 * `build`, …), verified against Next 16.2. Fall back to `<projectDir>/out` (the
 * documented default) only if that file is missing or unparseable. Returns null
 * if neither resolves to an existing directory, so the caller can fail clearly.
 */
function resolveExportOutDir(ctx: BuildContext): string | null {
  const detailPath = path.join(ctx.distDir, "export-detail.json");
  try {
    const detail = JSON.parse(fs.readFileSync(detailPath, "utf-8"));
    if (typeof detail?.outDirectory === "string" && detail.outDirectory) {
      if (fs.existsSync(detail.outDirectory)) return detail.outDirectory;
    }
  } catch {
    // fall through to the default location
  }
  const fallback = path.join(ctx.projectDir, "out");
  return fs.existsSync(fallback) ? fallback : null;
}

/**
 * Gates on VALIDITY, never on bundler identity: Turbopack omits this file only
 * when an adapter is configured (a plain `--turbopack` build writes a real one),
 * so a bundler-name check would misfire. Existence alone is also too weak —
 * `copyTracedFiles` reads the file FATALLY once it is non-empty, so a stale,
 * truncated, or `files: []` trace is worse than an absent one: it ships a green
 * build whose Lambda dies with `Cannot find module`.
 */
function unusableServerTraceReason(
  tracePath: string,
  distDir: string,
): string | null {
  let parsed: { files?: unknown };
  try {
    parsed = JSON.parse(fs.readFileSync(tracePath, "utf-8"));
  } catch (err) {
    const { code, message } = err as NodeJS.ErrnoException;
    return code === "ENOENT"
      ? "it is absent"
      : `it is unreadable or not valid JSON (${message})`;
  }

  const files = parsed.files;
  if (!Array.isArray(files) || files.length === 0) {
    return "its `files` array is missing or empty";
  }

  const anchored = files.some((entry) => {
    if (typeof entry !== "string") return false;
    const abs = path.resolve(distDir, entry);
    return (
      abs.split(path.sep).join("/").endsWith(`/${SERVER_TRACE_ANCHOR}`) &&
      fs.existsSync(abs)
    );
  });
  return anchored
    ? null
    : `none of its ${files.length} entries resolves to an existing ${SERVER_TRACE_ANCHOR}`;
}

/**
 * `computeNextServerTrace` already returns distDir-relative paths, which is what
 * both readers assume, so its result is written verbatim — re-relativizing would
 * corrupt it. Only this one trace is written: `copyTracedFiles` never reads
 * `next-minimal-server.js.nft.json` (0 references in next@16.3.0
 * `dist/build/utils.js`), so emitting it would invent an artifact nothing reads.
 */
async function ensureServerTrace(ctx: BuildContext): Promise<void> {
  const tracePath = path.join(ctx.distDir, SERVER_TRACE_FILE);
  const reason = unusableServerTraceReason(tracePath, ctx.distDir);
  if (reason === null) {
    log(`Accepted native server trace at ${tracePath}.`);
    return;
  }

  // Turbopack (the Next 16 default) never emits the top-level
  // next-server.js.nft.json — only per-route traces — so the native fast-path
  // above misses and we would otherwise run the ~10s @vercel/nft trace on EVERY
  // build. The trace is deterministic given the dependency set, so cache it
  // across builds. The cache lives under node_modules/.cache: it is captured by
  // the build-cache layer (persisted/restored across builds) and, unlike .next,
  // is not regenerated by `next build`. Keyed on the dependency set + Next
  // version so a dependency change forces a recompute.
  const cachePath = serverTraceCachePath(ctx);
  if (cachePath && fs.existsSync(cachePath)) {
    // Non-fatal, mirroring the write path below: the cache is purely an
    // optimization, so a read failure (EACCES/EPERM, or a TOCTOU race where a
    // concurrent build removes the file between existsSync and copyFile — the
    // cache dir is a shared, build-cache-restored location) must fall through
    // to recompute, never fail the build.
    try {
      await fsp.copyFile(cachePath, tracePath);
      const cachedReason = unusableServerTraceReason(tracePath, ctx.distDir);
      if (cachedReason === null) {
        log(`Reused cached server trace: ${cachePath}`);
        return;
      }
      // Stale/invalid (e.g. deps changed under the same key, or corruption) —
      // fall through and recompute. Correctness is never at risk: the same
      // validation gates the native path.
      log(`Cached server trace unusable (${cachedReason}); recomputing.`);
    } catch (err) {
      log(
        `Failed to read cached server trace (non-fatal): ${(err as Error).message}`,
      );
    }
  }

  log(`Computing server trace because ${reason}: ${tracePath}`);
  const trace = await computeNextServerTrace(ctx);
  await fsp.writeFile(tracePath, JSON.stringify(trace));
  log(`Computed server trace: ${trace.files.length} files -> ${tracePath}`);

  if (cachePath) {
    try {
      await fsp.mkdir(path.dirname(cachePath), { recursive: true });
      await fsp.writeFile(cachePath, JSON.stringify(trace));
      log(`Cached server trace for reuse: ${cachePath}`);
    } catch (err) {
      log(
        `Failed to cache server trace (non-fatal): ${(err as Error).message}`,
      );
    }
  }
}

/**
 * Bump when the trace computation inputs/logic change, to invalidate caches
 * written by older adapter versions.
 */
const SERVER_TRACE_CACHE_VERSION = "1";

/**
 * SHA of the installed dependency set. Prefers npm's `node_modules/.package-lock.json`
 * (reflects the actually-installed tree), then the project lockfiles. Probes the
 * project dir first, then the repo root — in pnpm/yarn workspace monorepos the app
 * package has no lockfile of its own and the single `pnpm-lock.yaml`/`yarn.lock`
 * lives at the repo root, so without the root fallback caching would be silently
 * disabled precisely in the monorepo case. Returns null when none is found — in
 * which case the trace is NOT cached (we cannot key it safely), so it is recomputed
 * every build as before.
 */
function hashDependencyState(
  projectDir: string,
  repoRoot: string,
): string | null {
  const candidates = [
    "node_modules/.package-lock.json",
    "package-lock.json",
    "pnpm-lock.yaml",
    "yarn.lock",
  ];
  // De-dupe: in a single-package repo projectDir === repoRoot.
  const roots = projectDir === repoRoot ? [projectDir] : [projectDir, repoRoot];
  for (const root of roots) {
    for (const rel of candidates) {
      try {
        const buf = fs.readFileSync(path.join(root, rel));
        return crypto.createHash("sha256").update(buf).digest("hex");
      } catch {
        /* try next candidate */
      }
    }
  }
  return null;
}

/**
 * Persistent, dependency-set-keyed path for the cached server trace, or null if
 * the dependency set cannot be determined (then caching is skipped).
 */
function serverTraceCachePath(ctx: BuildContext): string | null {
  const depHash = hashDependencyState(ctx.projectDir, ctx.repoRoot);
  if (!depHash) return null;
  const key = crypto
    .createHash("sha256")
    .update(
      [
        SERVER_TRACE_CACHE_VERSION,
        ctx.nextVersion,
        depHash,
        JSON.stringify(SERVER_TRACE_ROOT_SPECIFIERS),
      ].join("\0"),
    )
    .digest("hex")
    .slice(0, 16);
  return path.join(
    ctx.projectDir,
    "node_modules/.cache/amplify-nextjs-adapter",
    `server-trace-${key}.json`,
  );
}

/**
 * Bare specifiers the generated `server.cjs` requires (see the entrypoint the
 * compute generator emits), each paired with the concrete module inside
 * `node_modules` it must resolve to. `require('next')` resolves through next's
 * `main` field, so the specifier alone would not name the file that is actually
 * absent when a bundle ships without the server closure.
 */
const SERVER_ENTRY_REQUIRES: ReadonlyArray<readonly [string, string]> = [
  ["next", SERVER_TRACE_ANCHOR],
  ["next/dist/server/lib/start-server", "next/dist/server/lib/start-server.js"],
  ["next/dist/server/next-server", "next/dist/server/next-server.js"],
];

function resolveFromBundle(
  requireFromBundle: ReturnType<typeof createRequire>,
  specifier: string,
): string | null {
  try {
    return requireFromBundle.resolve(specifier);
  } catch {
    return null;
  }
}

function isInside(dir: string, candidate: string): boolean {
  const rel = path.relative(dir, candidate);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * Asserts the assembled compute bundle can satisfy its own entrypoint.
 *
 * Resolution alone proves too little and a file-existence probe proves the wrong
 * thing, so this asserts resolution that LANDS INSIDE the bundle. Node only
 * returns a path for a file that exists, so a resolution inside `computeAppDir`
 * is proof of a genuinely self-satisfying closure; and the containment is what
 * makes it meaningful locally, since `computeAppDir` sits under the project and
 * Node's upward walk would otherwise be satisfied by the project's own
 * `node_modules/next`, which the deployed artifact never contains.
 *
 * Last line of defense against the empty-trace failure mode — a green build whose
 * bundle lacks the Next server and dies in Lambda with `Cannot find module
 * /var/task/node_modules/next/dist/server/next.js` — so it throws
 * rather than warns.
 */
function assertServerClosurePresent(computeAppDir: string): void {
  const requireFromBundle = createRequire(
    path.join(computeAppDir, "server.cjs"),
  );
  for (const [specifier, moduleRelPath] of SERVER_ENTRY_REQUIRES) {
    const expected = path.join(computeAppDir, "node_modules", moduleRelPath);
    const resolved = resolveFromBundle(requireFromBundle, specifier);
    if (resolved !== null && isInside(computeAppDir, resolved)) {
      continue;
    }
    const landed =
      resolved === null
        ? ""
        : ` It resolved to ${resolved}, outside the bundle — that copy does not exist at runtime.`;
    throw new Error(
      `Compute bundle validation failed: \`require('${specifier}')\` from the ` +
        "generated server.cjs does not resolve inside the compute bundle. " +
        `Expected ${expected} (compute dir: ${computeAppDir}).${landed} ` +
        "The Next server closure was not traced into the bundle; see " +
        `server-trace.ts. Deploying it would crash with "Cannot find module ` +
        `.../${moduleRelPath}".`,
    );
  }
}

/**
 * Next.js Adapter for Amplify (v16.2+).
 *
 * Implements the NextAdapter interface from Next.js. Configured via
 * `adapterPath` in next.config.js or the NEXT_ADAPTER_PATH env var.
 *
 * Output structure:
 *   .amplify/
 *     deployment-manifest.json
 *     static/
 *     compute/default/
 *     compute/middleware/   (if middleware present)
 */
const adapter = {
  name: "amplify-nextjs-adapter",

  async modifyConfig(
    config: Record<string, any>,
    ctx: { phase: string; nextVersion: string },
  ): Promise<Record<string, any>> {
    // output handling:
    //
    //   - A customer who set `output: "export"` is declaring a static site; we
    //     honor it (onBuildComplete emits a static-only `.amplify`). This applies
    //     whether they are the target or a sibling — a static export is a valid
    //     deployable, and forcing it to standalone would break it.
    //   - Otherwise, for the TARGET, force "standalone": Amplify's onBuildComplete
    //     builds compute/default and a manifest with compute fallbacks that
    //     assume a running server. A target that set some other non-standalone
    //     mode is overridden to run as a server.
    //   - For a SIBLING (inherited NEXT_ADAPTER_PATH in a repo-wide build),
    //     default to "standalone" only when output is unset, otherwise keep
    //     their choice — overriding an unrelated app's mode would emit the wrong
    //     artifact set. (isModifyConfigTarget is reliable here: an explicit
    //     output implies a next.config file, so config.configFile identifies the
    //     app.)
    //
    // compress: always forced to false. Unlike output it does not change the
    // artifact set (export has no server, so it is a no-op there), and it is
    // required for the target: the built-in compression middleware buffers the
    // whole response before flushing, defeating React Suspense streaming behind
    // the hosting runtime's HTTP frontend, and the CDN compresses at the
    // edge anyway.
    //
    // The Amplify cache handler is wired in entirely post-build (onBuildComplete
    // -> bundleCacheHandler), never injected here: a relative `cacheHandler`
    // value is resolved by Next.js against the project directory (not `.next`),
    // so `next build` would fail importing it before it is bundled, and keeping
    // it out lets onBuildComplete see only the customer's own config.
    if (ctx.phase === "phase-production-build") {
      let output: string;
      if (config.output === "export") {
        output = "export";
      } else if (isModifyConfigTarget(config)) {
        output = "standalone";
      } else {
        output = config.output ?? "standalone";
      }
      return {
        ...config,
        output,
        compress: false,
      };
    }
    return config;
  },

  async onBuildComplete(ctx: BuildContext): Promise<void> {
    // Skip sibling apps built by a repo-wide build command that inherited
    // NEXT_ADAPTER_PATH — only the app Amplify targeted should emit `.amplify`.
    if (!buildsTargetApp(ctx.projectDir)) {
      log(
        `Skipping Amplify output for ${ctx.projectDir}; not the targeted app (${process.env[BUILD_TARGET_ENV]}).`,
      );
      return;
    }

    log(`Build complete. Next.js ${ctx.nextVersion}, build ID: ${ctx.buildId}`);

    const amplifyDir = path.join(ctx.projectDir, ".amplify");

    // Clean previous output
    if (fs.existsSync(amplifyDir)) {
      await fsp.rm(amplifyDir, { recursive: true, force: true });
    }
    await fsp.mkdir(amplifyDir, { recursive: true });

    // A customer who set `output: "export"` is deploying a static site: no
    // server, no compute, no middleware. `next build` wrote a complete static
    // tree to the export out dir and `ctx.outputs` is empty, so the compute
    // pipeline below does not apply — emit a static-only `.amplify` and return.
    if (ctx.config.output === "export") {
      await this.buildStaticExport(ctx, amplifyDir);
      return;
    }

    // Position is load-bearing: after the export short-circuit (an export build
    // has no server and no resolvable trace roots) and before Stage 2's
    // generateCompute, which unions every *.nft.json under the dist dir.
    await ensureServerTrace(ctx);

    // Stage 0: Scan source directories for escaping symlinks before copying.
    // Next.js copies with fs.copyFile, which dereferences symlinks — a source
    // symlink pointing outside the project would be silently followed and its
    // target's contents written into the bundle, leaving no symlink for the
    // output scan to catch. Detect it at the source, before the copy happens.
    //
    // public/ is copied with a dereferencing fs.cp, so its directory symlinks
    // are followed. ctx.distDir (.next) is copied by compute-generator.copyDir,
    // which SKIPS directory symlinks — Turbopack emits directory symlinks under
    // .next/node_modules that in monorepos resolve to hoisted/workspace
    // packages outside the project, and copyDir never copies them, so flagging
    // them would be a false positive. Its file symlinks are still dereferenced,
    // so those remain checked.
    //
    // Several later stages DO dereference individual .next-derived file paths
    // through those directory symlinks: the NFT copy in assembleFromDistDir, the
    // static/prerender copies in processStaticAssets, and the middleware asset
    // copies. Each enforces repo-root containment at the copy site via
    // assertRealPathInsideRoot — a stronger guard than the source scan that also
    // catches '..' escapes written into a manifest or trace file.
    log("Validating source filepaths...");
    assertValidFilepaths(
      scanSourceForExternalSymlinks(ctx.projectDir, [
        path.join(ctx.projectDir, "public"),
        { dir: ctx.distDir, followDirectorySymlinks: false },
      ]),
      LOG_PREFIX,
      amplifyDir,
    );

    const basePath: string = ctx.config.basePath ?? "";

    // Stage 1: Process static assets
    log("Processing static assets...");
    const staticDir = path.join(amplifyDir, "static");
    const staticResult = await processStaticAssets(
      ctx.outputs,
      ctx.distDir,
      staticDir,
      basePath,
      ctx.repoRoot,
    );
    // The adapter API omits public/ from outputs.staticFiles, so copy it
    // ourselves. Runs after processStaticAssets so hashed _next/static assets
    // take precedence over any same-named public file. The prerendered-HTML
    // destinations are passed through so a public/*.html that shadows a
    // prerendered page (different URL, same disk path) fails loudly instead of
    // silently serving the wrong bytes. routeOwnedUrlPaths lets it skip public
    // files whose URL a generated route already claims (e.g. public/about vs the
    // /about page) so they are not copied as unreachable dead bytes.
    await copyPublicAssets(
      ctx.projectDir,
      staticDir,
      basePath,
      staticResult.prerenderedHtmlPaths,
      computeRouteOwnedUrlPaths(ctx.outputs, ctx.distDir, basePath),
    );

    // Stage 2: Generate compute bundle
    log("Generating compute bundle...");
    await generateCompute(ctx, amplifyDir, COMPUTE_NAME);

    // Stage 2b: Bundle the Amplify cache handler into the compute output and
    // patch the inlined config in server.cjs (runs before size validation and
    // manifest generation so the handler is part of the validated output).
    const packagePath = path.relative(ctx.repoRoot, ctx.projectDir);
    const computeAppDir = path.join(
      amplifyDir,
      "compute",
      COMPUTE_NAME,
      packagePath,
    );
    await bundleCacheHandler(ctx, computeAppDir);

    // Stage 3: Generate middleware compute (if present)
    const hasMiddleware = await generateMiddlewareCompute(ctx, amplifyDir);
    if (hasMiddleware) {
      log("Middleware compute generated.");
      await stripMiddlewareFromCompute(computeAppDir);
    }

    // Stage 3a: the edge owns the trailing-slash redirect, not the compute.
    await stripTrailingSlashRedirectsFromCompute(computeAppDir);

    // Stage 3b: position is load-bearing. After Stage 2b (which rewrites
    // server.cjs) so the exact entrypoint that ships is what gets validated, and
    // before Stage 4 so a server-less bundle fails here instead of passing every
    // size, manifest, and filepath check on its way to a runtime crash.
    log("Validating compute entrypoint closure...");
    assertServerClosurePresent(computeAppDir);

    // Stage 4: Validate sizes
    log("Validating bundle sizes...");
    validateStaticAssetSizes(staticDir);
    const computeDir = path.join(amplifyDir, "compute", COMPUTE_NAME);
    validateComputeBundleSize(computeDir);

    // Stage 5: Generate and validate manifest
    log("Generating hosting manifest...");
    const manifest = generateHostingManifest(ctx);
    validateHostingManifest(manifest);
    reportImageOptimization(ctx.config);

    // Stage 6: Write manifest
    const manifestPath = path.join(amplifyDir, "deployment-manifest.json");
    await fsp.writeFile(manifestPath, JSON.stringify(manifest, null, 2));

    // Stage 7: Validate output structure
    await validateOutputStructure(amplifyDir, manifest);

    // Stage 8: Validate all filepaths stay inside the app output
    log("Validating output filepaths...");
    assertValidFilepaths(
      validateFilepaths(amplifyDir, manifest),
      LOG_PREFIX,
      amplifyDir,
    );

    log(`Build complete. Amplify deployment artifacts ready at ${amplifyDir}`);
  },

  /**
   * Emit a static-only `.amplify` for an `output: "export"` build.
   *
   * `next build` wrote a complete static site (per-route HTML, `_next/static`,
   * 404.html) to the export out dir; there is no server, compute, middleware, or
   * cache handler. So: locate that dir, copy it into `.amplify/static` (under
   * basePath), and write a compute-less manifest. Reuses the same source-symlink
   * scan and repo-root copy-site containment as the server path.
   */
  async buildStaticExport(
    ctx: BuildContext,
    amplifyDir: string,
  ): Promise<void> {
    log("Static export detected (output: export) — assembling static site.");

    const exportOutDir = resolveExportOutDir(ctx);
    if (!exportOutDir) {
      throw new Error(
        `${LOG_PREFIX} output: "export" build produced no export directory. ` +
          `Looked for outDirectory in ${path.join(ctx.distDir, "export-detail.json")} ` +
          `and the default ${path.join(ctx.projectDir, "out")}. ` +
          `Ensure \`next build\` completed and wrote the static export.`,
      );
    }

    const basePath: string = ctx.config.basePath ?? "";
    const staticDir = path.join(amplifyDir, "static");

    // Source scan: the export tree is copied with a dereferencing copy, so an
    // escaping/cyclic symlink inside it must be caught before the copy inlines
    // external content. public/ is already folded into the export output by
    // Next, so only the export dir is scanned here.
    log("Validating source filepaths...");
    assertValidFilepaths(
      scanSourceForExternalSymlinks(ctx.projectDir, [exportOutDir]),
      LOG_PREFIX,
      amplifyDir,
    );

    log("Copying static export output...");
    await copyStaticExport(exportOutDir, staticDir, basePath, ctx.repoRoot);

    log("Validating bundle sizes...");
    validateStaticAssetSizes(staticDir);

    log("Generating hosting manifest...");
    const manifest = generateStaticExportManifest(ctx);
    validateHostingManifest(manifest);

    const manifestPath = path.join(amplifyDir, "deployment-manifest.json");
    await fsp.writeFile(manifestPath, JSON.stringify(manifest, null, 2));

    await validateOutputStructure(amplifyDir, manifest);

    log("Validating output filepaths...");
    assertValidFilepaths(
      validateFilepaths(amplifyDir, manifest),
      LOG_PREFIX,
      amplifyDir,
    );

    log(`Static export ready. Amplify deployment artifacts at ${amplifyDir}`);
  },
};

export async function validateOutputStructure(
  amplifyDir: string,
  manifest: Pick<HostingManifest, "compute" | "staticAssets">,
): Promise<void> {
  const staticDir = path.join(amplifyDir, manifest.staticAssets);
  if (!fs.existsSync(staticDir)) {
    throw new Error(
      `Output validation failed: static/ directory missing at ${staticDir}`,
    );
  }

  const manifestPath = path.join(amplifyDir, "deployment-manifest.json");
  if (!fs.existsSync(manifestPath)) {
    throw new Error(
      `Output validation failed: deployment-manifest.json missing at ${manifestPath}`,
    );
  }

  if (Object.keys(manifest.compute).length > 0) {
    const computeDefaultDir = path.join(amplifyDir, "compute", COMPUTE_NAME);
    if (!fs.existsSync(computeDefaultDir)) {
      throw new Error(
        `Output validation failed: compute/${COMPUTE_NAME}/ directory missing at ${computeDefaultDir}`,
      );
    }
  }

  // A directory/entrypoint mismatch (e.g. the monorepo nesting bug) produces a
  // manifest that validates and deploys "succeeded" but whose handler cannot load.
  for (const [name, compute] of Object.entries(manifest.compute)) {
    if (!("directory" in compute && "entrypoint" in compute)) continue;
    const entrypointPath = path.join(
      amplifyDir,
      compute.directory,
      compute.entrypoint,
    );
    if (!fs.existsSync(entrypointPath)) {
      throw new Error(
        `Output validation failed: entrypoint "${compute.entrypoint}" for compute "${name}" ` +
          `does not exist at ${entrypointPath}. The manifest directory/entrypoint must match ` +
          `the compute bundle layout.`,
      );
    }
  }
}

export default adapter;
