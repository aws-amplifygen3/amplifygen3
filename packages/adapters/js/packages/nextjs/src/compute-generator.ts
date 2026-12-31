import fs, { type Dirent } from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build as esbuildBuild } from "esbuild";
import { bundleProxyEntrypoint } from "@aws-amplifygen3/nodejs-server-runtime/builder";
import { assertRealPathInsideRoot } from "./filepath-validator.js";
import {
  findUntracedConditionBranches,
  readRuntimeConditions,
  reportUntracedConditionBranches,
} from "./external-conditions.js";
import type { CopiedManifest } from "./external-conditions.js";
import {
  pickMiddlewareNextConfig,
  renderAdapterImport,
  renderCreateHandlerCall,
} from "./runtime/i18n-middleware.js";
import type { BuildContext } from "./types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOG_PREFIX = "[nextjs]";
const MIDDLEWARE_COMPUTE_NAME = "middleware";
const MIDDLEWARE_HEALTH_PATH = "/__amplify_middleware_health";

/**
 * Entry names sitting DIRECTLY at the dist root (`.next/`) that Next.js writes
 * for build-time or dev-server use only, never for the runtime server. They are
 * pruned from the compute bundle so a stale cache — most importantly
 * Turbopack's `.next/dev`, which is the entire dev-server dist dir and reaches
 * hundreds of MB after `next dev` (its FileSystem cache lives at
 * `.next/dev/cache/turbopack`) — does not bloat the bundle past the 512 MB
 * compute bundle limit.
 *
 * The set mirrors Next's own build-clean survivors: `next build` deletes the
 * dist dir except `/^(cache|dev|lock|trace)/`
 * (next/dist/build/index.js `recursiveDeleteSyncWithAsyncRetries`), so exactly
 * those four can be left over from a prior dev run or build when the adapter's
 * `onBuildComplete` fires. Added to them: `types` (generated route/typecheck
 * `.d.ts`), `diagnostics` (build-report JSON), and `standalone` (a prior
 * build's duplicate server tree — we assemble our own from the dist dir and
 * never consume it). The runtime server reads only `server/`, `static/`, the
 * root manifest JSONs, `package.json`, and the `*.nft.json` traces, none of
 * which are pruned here.
 *
 * Applied only when the directory being walked IS the resolved dist root, so a
 * nested entry sharing one of these basenames (e.g. a `/cache` route under
 * `server/app/`, or a `types` dir inside a package) is copied intact.
 *
 * A custom `distDir` (`next.config.js`) needs no special handling: Next hardcodes
 * every one of these names relative to the resolved dist dir and exposes no knob
 * to rename them independently, and the prune keys off `ctx.distDir` (Next's
 * resolved value), not a literal `.next`. So `distDir: 'build'` prunes
 * `build/dev`, `build/cache`, etc. all the same.
 */
/**
 * Where the compute bundle keeps the Next build output. Always `.next`, whatever
 * `distDir` the app configured, so anything reading the copied tree must use
 * this and not `ctx.distDir`.
 */
export const COMPUTE_DIST_DIR = ".next";

const DIST_ROOT_PRUNED_ENTRIES = new Set([
  "cache",
  ".cache",
  "dev",
  "lock",
  "trace",
  "types",
  "diagnostics",
  "standalone",
]);

export async function generateCompute(
  ctx: BuildContext,
  amplifyDir: string,
  computeName: string,
): Promise<void> {
  const computeDir = path.join(amplifyDir, "compute", computeName);
  await fsp.mkdir(computeDir, { recursive: true });

  await assembleFromDistDir(ctx, computeDir);

  // Detect monorepo: the app may sit at a subdirectory of the repo root
  const packagePath = path.relative(ctx.repoRoot, ctx.projectDir);
  const computeAppDir = path.join(computeDir, packagePath);

  // Bundle runtime proxy entrypoint
  await bundleProxyEntrypoint({
    callerDir: __dirname,
    outfile: path.join(computeAppDir, "index.js"),
    searchPaths: ["runtime", path.join("..", "src", "runtime")],
  });

  if (packagePath) {
    await writeRootEntrypoint(computeDir, packagePath);
  }

  console.log(`${LOG_PREFIX} Compute bundle generated at ${computeDir}`);
}

/**
 * Write `index.js` at the compute root that loads the app's nested entrypoint.
 *
 * The compute runtime starts `index.js` at the root of the compute artifact and
 * does not read the manifest's `entrypoint`. In a monorepo the bundle is laid
 * out repoRoot-relative, so the real entrypoint sits at `<packagePath>/index.js`
 * and nothing would exist at the root. The shim uses only a relative dynamic
 * `import()`, which loads the same way whether the root is treated as CommonJS
 * or as ESM (a traced repo-root `package.json` can declare either).
 */
async function writeRootEntrypoint(
  computeDir: string,
  packagePath: string,
): Promise<void> {
  if (packagePath.startsWith("..") || path.isAbsolute(packagePath)) {
    throw new Error(
      `${LOG_PREFIX} compute generation failed: project directory is not inside the repository root (package path "${packagePath}").`,
    );
  }
  const rootEntrypoint = path.join(computeDir, "index.js");
  if (fs.existsSync(rootEntrypoint)) {
    throw new Error(
      `${LOG_PREFIX} compute generation failed: ${rootEntrypoint} already exists. ` +
        `A repo-root index.js was traced into the bundle, so the compute root ` +
        `entrypoint cannot be written.`,
    );
  }
  const nestedEntrypoint = `./${packagePath.split(path.sep).join("/")}/index.js`;
  await fsp.writeFile(
    rootEntrypoint,
    `import(${JSON.stringify(nestedEntrypoint)}).catch((err) => {\n` +
      `  console.error(err);\n` +
      `  process.exit(1);\n` +
      `});\n`,
  );
}

/**
 * Assemble the compute bundle directly from the dist directory. This is the
 * only assembly path.
 *
 * It deliberately never consults `<distDir>/standalone`. Next invokes the
 * adapter's `onBuildComplete` hook BEFORE `writeStandaloneDirectory`
 * (both in `next/dist/build/index.js`), so on a clean build that directory does
 * not exist yet. A previous branch preferred it whenever it existed, which meant
 * a stale `standalone/` left behind by an earlier build silently switched
 * assembly to a different code path — identical sources producing different
 * bundles. Reading only the dist dir keeps the output a function of the current
 * build alone.
 *
 * It replicates what the standalone builder does:
 * 1. Copy traced node_modules from .nft.json
 * 2. Copy the .next server directory
 * 3. Generate a server.cjs entrypoint
 */
/**
 * Recreate pnpm's node_modules symlink farm in the compute bundle.
 *
 * pnpm makes node_modules a symlink farm — `node_modules/<pkg>` links into a
 * virtual store `<storeRoot>/node_modules/.pnpm/<pkg>@<ver>/node_modules/<pkg>`,
 * and each store entry links to its own deps. The trace-driven copy in
 * `assembleFromDistDir` uses `fs.copyFile`, which DEREFERENCES symlinks: it lands
 * the real files under their `.pnpm` paths (always at
 * `<bundle>/node_modules/.pnpm/...`, since the copy keys off the FIRST
 * node_modules segment of the real path) but never recreates the links, so
 * `require('next')` (and every transitive require) fails to resolve in the bundle
 * — a failure npm's flat layout never produces, which is why pnpm builds died at
 * `assertServerClosurePresent`.
 *
 * The virtual store lives at `<storeRoot>/node_modules/.pnpm`, where storeRoot is
 * the project dir for a single-package install but the WORKSPACE ROOT for a pnpm
 * monorepo (the package's own `node_modules/<pkg>` links point UP to the root
 * store, e.g. `../../../node_modules/.pnpm/...`). We therefore probe both
 * `projectDir` and `repoRoot` for the store, and rebuild each link by resolving
 * it to its real `.pnpm` target and re-pointing a fresh link at the bundle's
 * collapsed store — which is correct regardless of how many `../` the source
 * link used. No-op when there is no `.pnpm` store (npm/yarn flat installs).
 */
export async function reconstructPnpmSymlinks(
  projectDir: string,
  repoRoot: string,
  bundleNodeModules: string,
  bundleRoot: string,
): Promise<void> {
  const roots = projectDir === repoRoot ? [projectDir] : [projectDir, repoRoot];
  let store: string | null = null;
  for (const r of roots) {
    const cand = path.join(r, "node_modules", ".pnpm");
    if (fs.existsSync(cand)) {
      store = cand;
      break;
    }
  }
  if (!store) return; // npm/yarn flat install, or no pnpm store

  // (1) Top-level direct-dep links from each package's node_modules. In a
  // monorepo the app's declared deps live in projectDir/node_modules and any
  // hoisted/root deps in repoRoot/node_modules; both must resolve from the
  // bundle's single node_modules.
  for (const r of roots) {
    await linkPnpmDeps(
      path.join(r, "node_modules"),
      bundleNodeModules,
      bundleNodeModules,
      bundleRoot,
    );
  }

  // (2) Per-package links inside the store: .pnpm/<pkg>@<ver>/node_modules/<dep>.
  const bundleStore = path.join(bundleNodeModules, ".pnpm");
  let pkgDirs: Dirent[];
  try {
    pkgDirs = await fsp.readdir(store, { withFileTypes: true });
  } catch {
    return;
  }
  for (const d of pkgDirs) {
    if (!d.isDirectory()) continue;
    const innerSrc = path.join(store, d.name, "node_modules");
    if (!fs.existsSync(innerSrc)) continue;
    await linkPnpmDeps(
      innerSrc,
      path.join(bundleStore, d.name, "node_modules"),
      bundleNodeModules,
      bundleRoot,
    );
  }
}

/**
 * Recreate, inside `bundleDir`, the pnpm symlinks found directly in `srcDir` (a
 * node_modules-style dir), recursing one level into `@scope` dirs. Each source
 * link is resolved to its REAL path; only links that resolve into the pnpm store
 * (`.../.pnpm/...`) and whose target the trace copy actually placed in the bundle
 * are recreated — re-pointed at the bundle's store under `bundleNodeModules` via
 * a freshly computed relative target (so it is correct regardless of the source
 * link's `../` depth, e.g. monorepo links that climbed to the workspace root).
 * A link that resolves OUTSIDE the store (e.g. a workspace package) or whose
 * target is absent from the bundle is skipped, so nothing dangling or escaping is
 * created; an entry the copy already materialized is left untouched.
 */
async function linkPnpmDeps(
  srcDir: string,
  bundleDir: string,
  bundleNodeModules: string,
  bundleRoot: string,
): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await fsp.readdir(srcDir, { withFileTypes: true });
  } catch {
    return;
  }
  const marker = `${path.sep}.pnpm${path.sep}`;
  for (const entry of entries) {
    if (entry.name === ".pnpm") continue;
    const srcEntry = path.join(srcDir, entry.name);
    if (entry.isSymbolicLink()) {
      let real: string;
      try {
        real = await fsp.realpath(srcEntry);
      } catch {
        continue; // broken link
      }
      const idx = real.indexOf(marker);
      if (idx === -1) continue; // not a pnpm-store dep (e.g. a workspace package)
      // ".pnpm/<pkg>@<ver>/node_modules/<pkg>..." — the store-relative path the
      // trace copy reproduced verbatim under the bundle's node_modules.
      const storeRel = real.slice(idx + 1);
      const bundleTarget = path.join(bundleNodeModules, storeRel);
      const rel = path.relative(bundleRoot, bundleTarget);
      const insideBundle =
        rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
      if (!insideBundle || !fs.existsSync(bundleTarget)) continue; // not copied
      const bundleLink = path.join(bundleDir, entry.name);
      try {
        await fsp.lstat(bundleLink);
        continue; // already present — don't clobber
      } catch {
        /* not present — create it below */
      }
      await fsp.mkdir(path.dirname(bundleLink), { recursive: true });
      const linkTarget = path.relative(path.dirname(bundleLink), bundleTarget);
      await fsp.symlink(linkTarget, bundleLink);
    } else if (entry.isDirectory() && entry.name.startsWith("@")) {
      await linkPnpmDeps(
        srcEntry,
        path.join(bundleDir, entry.name),
        bundleNodeModules,
        bundleRoot,
      );
    }
  }
}

async function assembleFromDistDir(
  ctx: BuildContext,
  computeDir: string,
): Promise<void> {
  const packagePath = path.relative(ctx.repoRoot, ctx.projectDir);
  const computeAppDir = path.join(computeDir, packagePath);
  await fsp.mkdir(computeAppDir, { recursive: true });

  // Copy the .next directory (server files, manifests, static)
  const destNextDir = path.join(computeAppDir, COMPUTE_DIST_DIR);
  await copyDir(ctx.distDir, destNextDir, ctx.distDir, ctx.repoRoot);

  // Copy traced node_modules using the nft trace files. We must union the
  // traces from ALL *.nft.json files under the dist dir — not just
  // next-server.js.nft.json — because per-route/per-chunk dependencies (most
  // importantly the Turbopack runtimes such as
  // `next/dist/compiled/next-server/app-route-turbo.runtime.prod.js`) are
  // traced in the per-route trace files (e.g. `app/api/foo/route.js.nft.json`).
  // Scanning only next-server.js.nft.json drops them, so any App Route /
  // Server Action 500s at runtime with "Cannot find module ... -turbo.runtime".
  // Each entry is resolved relative to the directory of its own nft file.
  const nftFiles = await findNftFiles(ctx.distDir);
  const copiedDests = new Set<string>();
  // Every manifest this copy places in the bundle, for the post-copy check on
  // export conditions the trace never resolved (see external-conditions.ts).
  const copiedManifests: CopiedManifest[] = [];
  for (const nftAbs of nftFiles) {
    const tracedEntries = await readTracedFiles(nftAbs);
    const nftDir = path.dirname(nftAbs);
    for (const entry of tracedEntries) {
      const srcFile = path.resolve(nftDir, entry);
      const marker = `${path.sep}node_modules${path.sep}`;
      const nmIndex = srcFile.indexOf(marker);
      if (nmIndex === -1) {
        // A traced file OUTSIDE node_modules still belongs in the bundle. Next's
        // own `copyTracedFiles` copies every traced file regardless of where it
        // lives; dropping these diverged from it, so affected apps built green
        // and then failed in Lambda with ENOENT (a missing runtime asset) or
        // MODULE_NOT_FOUND (a missing workspace package). Two classes reach here:
        //   - `outputFileTracingIncludes` runtime assets: a root-level
        //     `data/*.json`, a template, a `.md` the server reads while serving a
        //     request. Verified against a real Next 16.3 Turbopack build — the
        //     per-route trace lists such an asset as
        //     `../../../../../data/config.json`, relative to its own nft file.
        //   - non-hoisted workspace/monorepo package files required at runtime,
        //     which resolve through the sibling package's own directory rather
        //     than through any node_modules.
        //
        // Anything under the dist dir is already copied wholesale above, so it is
        // skipped rather than copied a second time.
        const distRel = path.relative(ctx.distDir, srcFile);
        if (
          distRel === "" ||
          (!distRel.startsWith("..") && !path.isAbsolute(distRel))
        ) {
          continue;
        }
        // Absent traced paths are EXPECTED and non-fatal here for exactly the
        // reasons spelled out in the node_modules branch below (optional and
        // platform-conditional resolutions, unioned per-route traces). Surface
        // it once per entry, naming its source trace, then continue.
        if (!fs.existsSync(srcFile)) {
          console.warn(
            `${LOG_PREFIX} traced file "${entry}" (from ${nftAbs}) does not exist ` +
              `at ${srcFile}; skipping it.`,
          );
          continue;
        }
        const srcStat = await fsp.stat(srcFile);
        // Same rationale as the directory skip in the node_modules branch: a
        // trace entry can name a directory, and the files inside it are traced
        // individually, so copying the directory only duplicates them and pushes
        // the bundle toward the 512 MB compute bundle limit.
        if (srcStat.isDirectory()) continue;
        // fs.copyFile dereferences symlinks, so containment is enforced before
        // copying. This also establishes that the repo-root-relative path used
        // for the destination carries no `..` prefix, i.e. the destination cannot
        // escape the bundle root.
        assertRealPathInsideRoot(
          ctx.repoRoot,
          srcFile,
          `traced file "${entry}" (from ${nftAbs})`,
        );
        // Laid out repoRoot-relative under the BUNDLE root rather than under
        // computeAppDir: that is precisely the tracing-root layout Next's
        // `copyTracedFiles` produces, and it is consistent with
        // `computeAppDir = path.join(computeDir, packagePath)`. For a
        // single-package app packagePath is "" so the two coincide, and the
        // runtime cwd is computeAppDir (server.cjs chdirs to __dirname), so an
        // app-root-level asset resolves at request time.
        //
        // These destinations can never collide with the node_modules
        // destinations below: this branch only runs when srcFile has no
        // node_modules path segment, so its repo-relative path cannot contain one
        // either, while every destination below is
        // `<computeAppDir>/node_modules/...`. The shared `copiedDests` set is
        // still consulted because one file is routinely traced by several
        // per-route nft files.
        const destFile = path.join(
          computeDir,
          path.relative(ctx.repoRoot, srcFile),
        );
        if (copiedDests.has(destFile)) continue;
        copiedDests.add(destFile);
        await fsp.mkdir(path.dirname(destFile), { recursive: true });
        await fsp.copyFile(srcFile, destFile);
        if (path.basename(srcFile) === "package.json") {
          copiedManifests.push({ src: srcFile, dest: destFile });
        }
        continue;
      }
      // Preserve the path from the first node_modules segment onward so nested
      // node_modules (e.g. next/node_modules/...) are kept intact.
      const nmRelPath = srcFile.slice(nmIndex + 1);
      const destFile = path.join(computeAppDir, nmRelPath);
      if (copiedDests.has(destFile)) continue;
      copiedDests.add(destFile);
      // A traced path with no file on disk is EXPECTED, not an error, and must
      // stay non-fatal: nft resolves optional and platform-conditional
      // dependencies (a macOS-only package traced on a Linux builder is the
      // canonical case), and this loop unions EVERY *.nft.json under the dist
      // dir — including Next's own per-route traces — so entries this bundle
      // never needs are routinely present. Surface it once per entry, naming
      // its source trace, then continue. The guard against a genuinely
      // incomplete closure is the post-assembly entrypoint assertion, which
      // checks the modules the bundle actually requires instead of every path
      // nft happened to mention.
      if (!fs.existsSync(srcFile)) {
        console.warn(
          `${LOG_PREFIX} traced file "${entry}" (from ${nftAbs}) does not exist ` +
            `at ${srcFile}; skipping it.`,
        );
        continue;
      }
      const srcStat = await fsp.stat(srcFile);
      // DELIBERATE, LOAD-BEARING SKIP — do not turn this into an error.
      // Turbopack emits content-hashed symlinks in .next/node_modules/ that
      // point at whole package directories (e.g. swr-42dbc0d3c7d88386 ->
      // ../../node_modules/swr), and a trace entry can name such a directory
      // directly. The files inside those packages are traced individually by
      // other entries, so the directory carries no dependency this loop would
      // otherwise miss — copying it would duplicate the whole package and blow
      // the compute bundle past the 512 MB limit (see size-validator.ts).
      // Making this fatal would break EVERY Turbopack build.
      if (srcStat.isDirectory()) continue;
      // fs.copyFile dereferences symlinks, and this trace-driven copy follows
      // .next/node_modules/<hash> directory symlinks that the Stage-0 scan
      // deliberately skips. Enforce repo-root containment at the copy site.
      assertRealPathInsideRoot(
        ctx.repoRoot,
        srcFile,
        `traced file "${entry}" (from ${nftAbs})`,
      );
      await fsp.mkdir(path.dirname(destFile), { recursive: true });
      await fsp.copyFile(srcFile, destFile);
      if (path.basename(srcFile) === "package.json") {
        copiedManifests.push({ src: srcFile, dest: destFile });
      }
    }
  }

  // pnpm lays node_modules out as a symlink farm; the trace copy above
  // dereferenced those links (fs.copyFile), landing real files under .pnpm paths
  // but leaving require('next') unresolvable. Rebuild the links for the copied
  // closure. No-op for npm/yarn flat installs.
  await reconstructPnpmSymlinks(
    ctx.projectDir,
    ctx.repoRoot,
    path.join(computeAppDir, "node_modules"),
    computeAppDir,
  );

  // Runs only once every traced file has landed, so a branch the app already
  // pulled in with `outputFileTracingIncludes` counts as present. A no-op unless
  // the deployment declares a custom export condition.
  reportUntracedConditionBranches(
    findUntracedConditionBranches(copiedManifests, readRuntimeConditions()),
  );

  // Read config from required-server-files.json
  const requiredServerFilesPath = path.join(
    ctx.distDir,
    "required-server-files.json",
  );
  let nextConfig = ctx.config;
  if (fs.existsSync(requiredServerFilesPath)) {
    const rsf = JSON.parse(
      await fsp.readFile(requiredServerFilesPath, "utf-8"),
    );
    nextConfig = rsf.config || ctx.config;
  }

  // Next builds `request.url` from the hostname it listens on, and
  // `startServer` always supplies one, so behind the platform's proxy every
  // route saw the compute's own address. With `trustHostHeader` and no
  // hostname Next uses the Host header instead; server.cjs below clears the
  // hostname for the moment the URL is captured, and the entrypoint restores
  // Host from X-Forwarded-Host.
  const runtimeConfig = {
    ...nextConfig,
    experimental: { ...nextConfig.experimental, trustHostHeader: true },
  };

  // Generate server.cjs entrypoint (mirrors what Next.js standalone produces)
  const serverJs = [
    `const path = require('path');`,
    `const dir = path.join(__dirname);`,
    `process.env.NODE_ENV = 'production';`,
    `process.chdir(__dirname);`,
    `const currentPort = parseInt(process.env.PORT, 10) || 3000;`,
    `const hostname = process.env.HOSTNAME || '0.0.0.0';`,
    `let keepAliveTimeout = parseInt(process.env.KEEP_ALIVE_TIMEOUT, 10);`,
    `const nextConfig = ${JSON.stringify(runtimeConfig)};`,
    `process.env.__NEXT_PRIVATE_STANDALONE_CONFIG = JSON.stringify(nextConfig);`,
    `require('next');`,
    `const { startServer } = require('next/dist/server/lib/start-server');`,
    `const NextNodeServer = require('next/dist/server/next-server').default;`,
    `const attachRequestMeta = NextNodeServer.prototype.attachRequestMeta;`,
    `let warnedAsync = false;`,
    `// attachRequestMeta is synchronous: the URL is built before it returns. If`,
    `// a Next upgrade made it async the restore below would run too early, so a`,
    `// returned promise is reported.`,
    `if (typeof attachRequestMeta === 'function') {`,
    `  NextNodeServer.prototype.attachRequestMeta = function (...args) {`,
    `    const fetchHostname = this.fetchHostname;`,
    `    this.fetchHostname = undefined;`,
    `    let result;`,
    `    try {`,
    `      result = attachRequestMeta.apply(this, args);`,
    `    } finally {`,
    `      this.fetchHostname = fetchHostname;`,
    `    }`,
    `    if (result && typeof result.then === 'function' && !warnedAsync) {`,
    `      warnedAsync = true;`,
    `      console.warn('[nextjs] attachRequestMeta returned a promise; request.url may carry the compute hostname instead of the viewer host.');`,
    `    }`,
    `    return result;`,
    `  };`,
    `} else {`,
    `  console.warn('[nextjs] next-server has no attachRequestMeta; request.url will carry the compute hostname instead of the viewer host.');`,
    `}`,
    `if (Number.isNaN(keepAliveTimeout) || !Number.isFinite(keepAliveTimeout) || keepAliveTimeout < 0) {`,
    `  keepAliveTimeout = undefined;`,
    `}`,
    `// Security: force the self-referential server-action fetch back through the`,
    `// viewer edge. When an action calls redirect() (or forwards an action) to an`,
    `// app-relative path, Next fetches that target in-process using`,
    `// process.env.__NEXT_PRIVATE_ORIGIN, which startServer sets to this compute's`,
    `// own http://<host>:<port>. That inner fetch never leaves the render compute,`,
    `// so it bypasses the middleware compute (the platform runs middleware once, in`,
    `// front of routing, and stripMiddlewareFromCompute() removed it from here).`,
    `// An unauthenticated caller could thus post a public action with`,
    `// next="/protected" and read a page guarded only by middleware (proxy.ts),`,
    `// then harvest its action ids. Vercel does not have this gap because its`,
    `// platform re-runs middleware on that inner fetch. We match that: by deleting`,
    `// __NEXT_PRIVATE_ORIGIN after startServer sets it, Next falls back to the`,
    `// per-request initURL (the viewer origin, preserved via attachRequestMeta +`,
    `// X-Forwarded-Host above), so the inner fetch targets the public host and`,
    `// re-enters the edge, where middleware runs. The inner request is a plain`,
    `// render (GET), not an action, so there is no forwarding loop.`,
    `const clearPrivateOrigin = () => { delete process.env.__NEXT_PRIVATE_ORIGIN; };`,
    `startServer({`,
    `  dir,`,
    `  isDev: false,`,
    `  config: nextConfig,`,
    `  hostname,`,
    `  port: currentPort,`,
    `  allowRetry: false,`,
    `  keepAliveTimeout,`,
    `}).then(() => {`,
    `  // startServer resolves after the 'listening' handler set __NEXT_PRIVATE_ORIGIN.`,
    `  clearPrivateOrigin();`,
    `}).catch((err) => {`,
    `  console.error(err);`,
    `  process.exit(1);`,
    `});`,
    `// Also clear on the next ticks in case the listen/resolve ordering shifts in a`,
    `// future Next release; harmless if already deleted.`,
    `setImmediate(clearPrivateOrigin);`,
    `setTimeout(clearPrivateOrigin, 1000).unref?.();`,
  ].join("\n");

  await fsp.writeFile(path.join(computeAppDir, "server.cjs"), serverJs);

  await fsp.writeFile(
    path.join(computeAppDir, "package.json"),
    JSON.stringify({ type: "module" }) + "\n",
  );
}

/**
 * Removes the middleware from the render compute's Next manifests.
 *
 * The platform runs middleware once, in the middleware compute, before routing.
 * Next's server decides to run it again from `middleware-manifest.json`
 * (`middleware["/"]`, edge) or `functions-config-manifest.json`
 * (`functions["/_middleware"]`, Node runtime). Left in place, every request
 * reaching the render compute ran the middleware a second time: duplicated
 * headers and Set-Cookie, and a second run after a rewrite into the matcher.
 * The middleware file itself is left alone so nothing else in the bundle
 * breaks; without a manifest entry Next never loads it.
 */
export async function stripMiddlewareFromCompute(
  computeAppDir: string,
): Promise<void> {
  const serverDir = path.join(computeAppDir, COMPUTE_DIST_DIR, "server");
  const edge = path.join(serverDir, "middleware-manifest.json");
  if (fs.existsSync(edge)) {
    const manifest = JSON.parse(await fsp.readFile(edge, "utf-8"));
    if (manifest.middleware && Object.keys(manifest.middleware).length > 0) {
      manifest.middleware = {};
      manifest.sortedMiddleware = [];
      await fsp.writeFile(edge, JSON.stringify(manifest, null, 2) + "\n");
    }
  }
  const node = path.join(serverDir, "functions-config-manifest.json");
  if (fs.existsSync(node)) {
    const manifest = JSON.parse(await fsp.readFile(node, "utf-8"));
    if (manifest.functions?.["/_middleware"]) {
      delete manifest.functions["/_middleware"];
      await fsp.writeFile(node, JSON.stringify(manifest, null, 2) + "\n");
    }
  }
}

/**
 * Handles a DIRECTORY in the middleware's traced assets.
 *
 * A Node-runtime proxy that imports a serverExternalPackage traces Turbopack's
 * `<distDir>/node_modules/<pkg>-<hash>` directory symlink as an asset, next to
 * the package's own files. It is written as the re-export shim `copyDir` uses
 * for the default compute, so the chunk's `externalRequire("<pkg>-<hash>")`
 * resolves to the package files copied under the bundle's `node_modules`.
 *
 * A plain directory carries no file of its own, so it is skipped when its
 * files are traced as separate assets, and fails the build when none is. Any
 * other directory symlink, and a hashed external whose package sits in a
 * nested node_modules or a pnpm store, fails the build with a clear message: the middleware compute does not rebuild pnpm's link farm,
 * and the compute packager drops symlinks, so either would otherwise build
 * green and fail at request time with "Cannot find module".
 */
async function materializeMiddlewareDirAsset(
  ctx: BuildContext,
  assets: Record<string, string>,
  relPath: string,
  absPath: string,
  dest: string,
): Promise<void> {
  if (!(await fsp.lstat(absPath)).isSymbolicLink()) {
    const prefix = absPath + path.sep;
    if (Object.values(assets).some((other) => other.startsWith(prefix))) return;
    throw new Error(
      `${LOG_PREFIX} middleware asset "${relPath}" is a directory with none of ` +
        `its files traced, so the middleware compute cannot package it.`,
    );
  }
  const marker = `${path.sep}node_modules${path.sep}`;
  const hashedExternalRoot = path.join(ctx.distDir, "node_modules") + path.sep;
  const real = fs.realpathSync(absPath);
  const flatPackage =
    real.includes(marker) && real.indexOf(marker) === real.lastIndexOf(marker);
  if (
    absPath.startsWith(hashedExternalRoot) &&
    flatPackage &&
    (await writeExternalReexportShim(absPath, dest))
  ) {
    return;
  }
  const reason = !real.includes(marker)
    ? "it links to a workspace or local package, not an installed one"
    : flatPackage
      ? "it is not a Turbopack external under the build output's node_modules"
      : "the package sits in a nested node_modules or a pnpm store";
  throw new Error(
    `${LOG_PREFIX} middleware asset "${relPath}" is a directory link the ` +
      `middleware compute cannot package: ${reason} (it resolves to ` +
      `"${path.relative(ctx.repoRoot, real)}"). Supported: a serverExternalPackage ` +
      `in a flat node_modules install. Otherwise remove the package from ` +
      `serverExternalPackages for code the proxy imports.`,
  );
}

export async function generateMiddlewareCompute(
  ctx: BuildContext,
  amplifyDir: string,
): Promise<boolean> {
  const mw = ctx.outputs.middleware;
  if (!mw) return false;

  const middlewareDest = path.join(
    amplifyDir,
    "compute",
    MIDDLEWARE_COMPUTE_NAME,
  );
  await fsp.mkdir(middlewareDest, { recursive: true });

  // Copy middleware file
  if (!fs.existsSync(mw.filePath)) {
    console.warn(
      `${LOG_PREFIX} Middleware file not found at ${mw.filePath}, skipping.`,
    );
    return false;
  }

  // Detect middleware output format:
  // - Edge runtime (Next.js 16+ Turbopack): globalThis.TURBOPACK chunk bundles,
  //   loaded via _ENTRIES registry with edge runtime polyfills
  // - CJS (older Turbopack/Next 14-15): module.exports/require()
  // - ESM (older webpack/Next 14-15): standard ESM exports
  const middlewareSrc = await fsp.readFile(mw.filePath, "utf-8");
  const isEdgeRuntime =
    mw.edgeRuntime || middlewareSrc.includes("globalThis.TURBOPACK");
  const isCjs =
    !isEdgeRuntime &&
    (middlewareSrc.includes("module.exports") ||
      middlewareSrc.includes("require("));

  const assets = containMiddlewareAssets(ctx, mw.assets);

  // Copy middleware assets (chunks, node_modules required by Turbopack runtime).
  // These are .next-derived paths that fs.copyFile dereferences, so enforce
  // repo-root containment at the copy site (see assertRealPathInsideRoot).
  for (const [relPath, absPath] of Object.entries(assets)) {
    if (fs.existsSync(absPath)) {
      assertRealPathInsideRoot(
        ctx.repoRoot,
        absPath,
        `middleware asset "${relPath}"`,
      );
      const dest = path.join(middlewareDest, relPath);
      await fsp.mkdir(path.dirname(dest), { recursive: true });
      if ((await fsp.stat(absPath)).isDirectory()) {
        await materializeMiddlewareDirAsset(
          ctx,
          assets,
          relPath,
          absPath,
          dest,
        );
        continue;
      }
      await fsp.copyFile(absPath, dest);
    }
  }

  // Place the middleware file where its relative requires ("./chunks/...",
  // "./webpack-runtime.js") resolve. Its assets were copied above under their
  // `mw.assets` keys, which Next reports relative to repoRoot (e.g.
  // `apps/web/.next/server/...` in a monorepo), so the file must land in the
  // same repoRoot-relative tree. For a single-package app this is `.next/server`.
  const middlewareOrigDir = path.dirname(mw.filePath);
  const middlewareRelFromRepo = path.relative(ctx.repoRoot, middlewareOrigDir);
  const middlewareDestDir = path.join(middlewareDest, middlewareRelFromRepo);
  await fsp.mkdir(middlewareDestDir, { recursive: true });

  const middlewareBasename = path.basename(mw.filePath);
  assertRealPathInsideRoot(ctx.repoRoot, mw.filePath, "middleware file");
  await fsp.copyFile(
    mw.filePath,
    path.join(middlewareDestDir, middlewareBasename),
  );
  if (isCjs) {
    await declareCommonJsDistScope(ctx, middlewareDest);
  }

  // Bundle middleware adapter handler
  const adapterSourcePath = resolveRuntimeFile("middleware-adapter.ts");
  const middlewareNextConfig = pickMiddlewareNextConfig(ctx.config);

  // The registry key the middleware registers itself under; the edge chunks
  // (loaded in server.mjs) populate globalThis._ENTRIES[entryKey].
  const entryKey = mw.edgeRuntime?.entryKey ?? "middleware_middleware";

  if (isEdgeRuntime) {
    // Next.js 16+ edge runtime: chunks are loaded in server.mjs (before
    // handler.mjs is imported) so _ENTRIES is already populated. Handler just
    // resolves the middleware function from the registry.
    const handlerEntrypointCode = [
      renderAdapterImport(adapterSourcePath, middlewareNextConfig),
      `const entry = await globalThis._ENTRIES["${entryKey}"];`,
      `const middleware = entry.default || entry;`,
      `export default ${renderCreateHandlerCall("adapter", middlewareNextConfig)};`,
    ].join("\n");
    const handlerEntrypointPath = path.join(
      middlewareDest,
      "_handler_entry.mjs",
    );
    fs.writeFileSync(handlerEntrypointPath, handlerEntrypointCode);

    await esbuildBuild({
      entryPoints: [handlerEntrypointPath],
      bundle: true,
      format: "esm",
      platform: "node",
      target: "node20",
      outfile: path.join(middlewareDest, "handler.mjs"),
      external: [],
    });
    fs.unlinkSync(handlerEntrypointPath);
  } else if (isCjs) {
    // For CJS middleware (Turbopack output), generate a handler that uses
    // createRequire to load the middleware and extract the default export.
    // We cannot use ESM import on CJS files that use require() internally,
    // and we cannot let esbuild bundle Turbopack's custom module system.
    const middlewareRelPath = path
      .relative(
        middlewareDest,
        path.join(middlewareDestDir, middlewareBasename),
      )
      .replace(/\\/g, "/");
    // Ensure it starts with ./ or ../ for require resolution — Node.js only
    // treats paths beginning with those prefixes as relative; a bare ".next/..."
    // would be looked up in node_modules instead.
    const middlewareRequireSpecifier =
      middlewareRelPath.startsWith("./") || middlewareRelPath.startsWith("../")
        ? middlewareRelPath
        : `./${middlewareRelPath}`;

    const handlerEntrypointCode = [
      `import { createRequire } from "node:module";`,
      renderAdapterImport(adapterSourcePath, middlewareNextConfig),
      `const require = createRequire(import.meta.url);`,
      // A proxy that imports a serverExternalPackage is an async Turbopack
      // module (it awaits `externalImport`), so its exports are a promise.
      // Awaiting a plain exports object is a no-op.
      `const mod = await require("${middlewareRequireSpecifier}");`,
      `const middleware = mod.default || mod;`,
      // CJS output is Turbopack/Next-compiled `proxy`, which uses the Next
      // adapter invocation contract: it is called with `{ request }` and
      // returns `{ response, waitUntil }` (it reads `arg.request.url`
      // directly). Pass the contract explicitly so the adapter does not rely
      // on the throw-and-retry auto-detection.
      `export default ${renderCreateHandlerCall("adapter", middlewareNextConfig)};`,
    ].join("\n");
    const handlerEntrypointPath = path.join(
      middlewareDest,
      "_handler_entry.mjs",
    );
    fs.writeFileSync(handlerEntrypointPath, handlerEntrypointCode);

    await esbuildBuild({
      entryPoints: [handlerEntrypointPath],
      bundle: true,
      format: "esm",
      platform: "node",
      target: "node20",
      outfile: path.join(middlewareDest, "handler.mjs"),
      external: ["node:module", middlewareRequireSpecifier],
    });
    fs.unlinkSync(handlerEntrypointPath);
  } else {
    // ESM middleware: keep it external and import directly
    await fsp.copyFile(
      mw.filePath,
      path.join(middlewareDest, "middleware.mjs"),
    );
    const handlerEntrypointCode = [
      `import middleware from "./middleware.mjs";`,
      renderAdapterImport(adapterSourcePath, middlewareNextConfig),
      `export default ${renderCreateHandlerCall(undefined, middlewareNextConfig)};`,
    ].join("\n");
    const handlerEntrypointPath = path.join(
      middlewareDest,
      "_handler_entry.mjs",
    );
    fs.writeFileSync(handlerEntrypointPath, handlerEntrypointCode);

    await esbuildBuild({
      entryPoints: [handlerEntrypointPath],
      bundle: true,
      format: "esm",
      platform: "node",
      target: "node20",
      outfile: path.join(middlewareDest, "handler.mjs"),
      external: ["./middleware.mjs"],
    });
    fs.unlinkSync(handlerEntrypointPath);
  }

  // Bundle HTTP shim
  const httpServerSourcePath = resolveRuntimeFile("middleware-http-server.ts");
  await esbuildBuild({
    entryPoints: [httpServerSourcePath],
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node20",
    outfile: path.join(middlewareDest, "http-server.mjs"),
  });

  // Generate server.mjs — for edge runtime, inject polyfills and chunk loading
  // before the handler import so _ENTRIES is populated when handler.mjs resolves.
  const edgePreamble: string[] = [];
  if (isEdgeRuntime) {
    edgePreamble.push(
      `import { createRequire } from "node:module";`,
      `import { AsyncLocalStorage } from "node:async_hooks";`,
      `globalThis.self = globalThis;`,
      `globalThis.require = createRequire(import.meta.url);`,
      `globalThis.AsyncLocalStorage = AsyncLocalStorage;`,
    );
    for (const rel of orderEdgeChunks(assets)) {
      edgePreamble.push(`await import(${JSON.stringify("./" + rel)});`);
    }
    // Fail loud if no chunk registered the entry. Without this the missing
    // registration surfaces as an opaque "Cannot read properties of undefined"
    // TypeError inside handler.mjs — a 500 on every route with no clue why.
    edgePreamble.push(
      `if (!globalThis._ENTRIES || !globalThis._ENTRIES[${JSON.stringify(entryKey)}]) {`,
      `  throw new Error(`,
      `    "[nextjs] middleware bundle did not register _ENTRIES[" + ${JSON.stringify(JSON.stringify(entryKey))} + "] after loading edge chunks. " +`,
      `    "Loaded: " + ${JSON.stringify(orderEdgeChunks(assets).join(", "))} + ". " +`,
      `    "Available _ENTRIES keys: " + (globalThis._ENTRIES ? Object.keys(globalThis._ENTRIES).join(", ") : "(none)") + "."`,
      `  );`,
      `}`,
      ``,
    );
  }

  const serverCode = [
    ...edgePreamble,
    `const { default: handler } = await import("./handler.mjs");`,
    `const { createMiddlewareHttpServer } = await import("./http-server.mjs");`,
    ``,
    `const shimServer = createMiddlewareHttpServer(handler, {`,
    `  healthPath: ${JSON.stringify(MIDDLEWARE_HEALTH_PATH)},`,
    `});`,
    ``,
    `globalThis.__middlewareHandler = (req, res) => shimServer.emit("request", req, res);`,
  ].join("\n");
  fs.writeFileSync(path.join(middlewareDest, "server.mjs"), serverCode);

  // Bundle proxy entrypoint with early port binding
  const earlyBindBanner = [
    `var __amplifyHttp = require("http");`,
    `var __amplifyAsyncHooks = require("async_hooks");`,
    `if (!globalThis.__openNextAls) globalThis.__openNextAls = new __amplifyAsyncHooks.AsyncLocalStorage();`,
    `var __earlyServer = __amplifyHttp.createServer(function(req, res) {`,
    `  var p = (req.url || "/").split("?")[0];`,
    `  if (p === ${JSON.stringify(MIDDLEWARE_HEALTH_PATH)}) {`,
    `    res.writeHead(200, {"content-type":"text/plain"});`,
    `    res.end("ok");`,
    `    return;`,
    `  }`,
    `  if (globalThis.__middlewareHandler) {`,
    `    globalThis.__middlewareHandler(req, res);`,
    `  } else {`,
    `    res.writeHead(503);`,
    `    res.end("middleware not ready");`,
    `  }`,
    `});`,
    `var __ep = process.env.AWS_LAMBDA_HTTP_ENDPOINT || "localhost:3000";`,
    `var __ci = __ep.lastIndexOf(":");`,
    `var __host = __ci > 0 ? __ep.slice(0, __ci) : "localhost";`,
    `var __port = __ci > 0 ? Number(__ep.slice(__ci + 1)) : 3000;`,
    `if (!Number.isInteger(__port) || __port < 1) {`,
    `  throw new Error("[middleware] invalid port in AWS_LAMBDA_HTTP_ENDPOINT: " + __ep);`,
    `}`,
    `__earlyServer.on("error", function(e) {`,
    `  console.error("[middleware] early-bind server failed on " + __host + ":" + __port + ":", e.message);`,
    `  process.exit(1);`,
    `});`,
    `__earlyServer.listen(__port, __host);`,
    `globalThis.__middlewareServer = __earlyServer;`,
  ].join("\n");

  await bundleProxyEntrypoint({
    callerDir: __dirname,
    outfile: path.join(middlewareDest, "index.js"),
    entrypointFilename: "middleware-proxy-entrypoint.ts",
    external: ["./server.mjs"],
    // Every .js at this root is ESM (the traced package.json is the app's own,
    // without a `type`), so declare it and skip Node's CJS-first reparse.
    esmPackageJson: true,
    define: {
      __MIDDLEWARE_HEALTH_PATH__: JSON.stringify(MIDDLEWARE_HEALTH_PATH),
    },
    extraBannerJs: earlyBindBanner,
  });

  console.log(`${LOG_PREFIX} Middleware compute bundled at ${middlewareDest}`);
  return true;
}

/**
 * Keep every middleware asset inside the middleware compute directory.
 *
 * Next keys a middleware asset by its path relative to the build output
 * directory, which is where the compute lays it out and where `server.mjs`
 * imports it from. In a monorepo the key for an edge chunk comes out as
 * `../apps/web/.next/server/edge/chunks/...`: relative to the build output
 * *name* rather than its location, so it climbs out of the compute directory.
 * Written as-is, the chunk lands beside the compute instead of inside it and
 * is missing at runtime. Such keys are rewritten to the asset's path relative
 * to the build output directory, which is the key Next produces for the same
 * chunk in a single-package repository. Keys that already stay inside the
 * compute are left unchanged.
 */
export function containMiddlewareAssets(
  ctx: Pick<BuildContext, "distDir">,
  assets: Record<string, string>,
): Record<string, string> {
  const contained: Record<string, string> = {};
  for (const [relPath, absPath] of Object.entries(assets)) {
    const normalized = path.normalize(relPath).replace(/\\/g, "/");
    const escapes = normalized === ".." || normalized.startsWith("../");
    if (!escapes) {
      contained[relPath] = absPath;
      continue;
    }
    const fromDist = path.relative(ctx.distDir, absPath).replace(/\\/g, "/");
    if (fromDist === ".." || fromDist.startsWith("../")) {
      throw new Error(
        `${LOG_PREFIX} middleware asset "${relPath}" resolves outside the ` +
          `middleware compute directory and is not under the build output ` +
          `directory (${ctx.distDir}), so it cannot be packaged.`,
      );
    }
    contained[fromDist] = absPath;
  }
  return contained;
}

/**
 * A CommonJS middleware is loaded with `require()` from its place under the
 * build output directory inside the compute. The compute root declares
 * `"type": "module"` for the generated entry files, so the build output tree
 * needs its own package.json declaring CommonJS or Node parses the compiled
 * middleware and its chunks as ES modules. Next writes that file as
 * `<distDir>/package.json`; a bundler's trace does not always include it, so
 * copy it when present and otherwise write the same declaration.
 */
async function declareCommonJsDistScope(
  ctx: Pick<BuildContext, "repoRoot" | "distDir">,
  middlewareDest: string,
): Promise<void> {
  const distMirror = path.join(
    middlewareDest,
    path.relative(ctx.repoRoot, ctx.distDir),
  );
  const dest = path.join(distMirror, "package.json");
  if (fs.existsSync(dest)) return;
  await fsp.mkdir(distMirror, { recursive: true });
  const source = path.join(ctx.distDir, "package.json");
  if (fs.existsSync(source)) {
    await fsp.copyFile(source, dest);
    return;
  }
  await fsp.writeFile(dest, JSON.stringify({ type: "commonjs" }) + "\n");
}

function resolveRuntimeFile(filename: string): string {
  const searchPaths = ["runtime", path.join("..", "src", "runtime")];
  const candidates = searchPaths.map((rel) =>
    path.join(__dirname, rel, filename),
  );
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error(
    `Runtime file ${filename} not found. Searched: ${candidates.join(", ")}`,
  );
}

/**
 * Reads one `*.nft.json` and returns its `files` array.
 *
 * Every malformation here is FATAL by design. A trace this loop cannot read is
 * a set of dependencies silently dropped from the bundle, and the failure only
 * surfaces at runtime as `Cannot find module` inside Lambda — long after the
 * build reported success. Both shapes Next emits carry `files`
 * (webpack `{version,files}`, Turbopack `{version,files,fileHashes,entryHash}`),
 * so an absent or non-array `files` is always malformation rather than a variant.
 *
 * An empty `files` array is NOT malformation at this layer and passes: the key
 * is present and well-formed. An empty or degraded closure is caught by the
 * server-trace validity gate before assembly and by the post-assembly
 * entrypoint assertion after it.
 */
async function readTracedFiles(nftAbs: string): Promise<string[]> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await fsp.readFile(nftAbs, "utf-8"));
  } catch (e) {
    throw new Error(
      `${LOG_PREFIX} malformed node-file-trace file "${nftAbs}": ` +
        `${e instanceof Error ? e.message : String(e)}. ` +
        `A trace that cannot be read means its dependencies would be silently ` +
        `dropped from the compute bundle.`,
    );
  }

  const files =
    typeof parsed === "object" && parsed !== null
      ? (parsed as { files?: unknown }).files
      : undefined;
  if (!Array.isArray(files)) {
    throw new Error(
      `${LOG_PREFIX} malformed node-file-trace file "${nftAbs}": expected a ` +
        `"files" array, got ${describeTracedFilesValue(files)}. Both Next ` +
        `bundlers always emit "files", so its absence means dependencies would ` +
        `be silently dropped from the compute bundle.`,
    );
  }

  for (const entry of files) {
    if (typeof entry !== "string") {
      throw new Error(
        `${LOG_PREFIX} malformed node-file-trace file "${nftAbs}": every ` +
          `"files" entry must be a string path, got ${describeTracedFilesValue(entry)}.`,
      );
    }
  }
  return files;
}

function describeTracedFilesValue(value: unknown): string {
  if (value === undefined) return "no such key";
  if (value === null) return "null";
  if (Array.isArray(value)) return "an array";
  const type = typeof value;
  return type === "object" ? "an object" : `a ${type}`;
}

/**
 * Recursively collects the absolute paths of all `*.nft.json` Node File Trace
 * files under `dir`. These trace per-entry runtime dependencies; unioning them
 * is required to capture per-route Turbopack runtimes that are not listed in
 * `next-server.js.nft.json`.
 */
async function findNftFiles(dir: string): Promise<string[]> {
  const results: string[] = [];
  async function walk(current: string): Promise<void> {
    let entries: import("node:fs").Dirent[];
    try {
      entries = await fsp.readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        // Do not descend into the build-time/dev-only dist-root dirs that
        // copyDir prunes (see DIST_ROOT_PRUNED_ENTRIES). Their `.nft.json`
        // files — e.g. the full server tree under Turbopack's `.next/dev`, or a
        // stale `standalone/` — would union dev-only or duplicate dependencies
        // into the copy set that were never pruned back out.
        if (
          path.resolve(current) === path.resolve(dir) &&
          DIST_ROOT_PRUNED_ENTRIES.has(entry.name)
        )
          continue;
        await walk(full);
      } else if (entry.name.endsWith(".nft.json")) {
        results.push(full);
      }
    }
  }
  await walk(dir);
  return results;
}

/**
 * Order the edge-middleware chunks (from `mw.assets`) for loading in server.mjs.
 *
 * `mw.assets` lists every chunk the middleware needs, as `<relPath> -> absPath`;
 * they were copied into the compute bundle preserving `<relPath>`, so the keys
 * are exactly what server.mjs imports (`./<relPath>`). Driving off assets — not
 * a directory walk — handles BOTH bundler layouts uniformly:
 *   - Turbopack: chunks under `server/edge/chunks/`, runtime is `turbopack-*.js`
 *   - webpack:   chunks under `server/`, runtime is `edge-runtime-webpack.js`
 * (a `webpack`/`turbopack:{}` config or `--webpack` forces webpack in Next 16).
 *
 * Only `.js` chunks are loaded (skip `.map`, `.wasm`, etc.). The RUNTIME chunk
 * must import LAST: it drains the registration queue (Turbopack's
 * `globalThis.TURBOPACK` boot / webpack's `edge-runtime-webpack` runtime) and
 * runs the entry module that sets `globalThis._ENTRIES[entryKey]`, so every
 * registering chunk must already be queued. Non-runtime chunk order among
 * themselves does not matter (they only push onto the queue).
 */
export function orderEdgeChunks(assets: Record<string, string>): string[] {
  const chunks = Object.keys(assets)
    .filter((rel) => rel.endsWith(".js"))
    .map((rel) => rel.replace(/\\/g, "/"));
  const isRuntime = (rel: string): boolean => {
    const base = rel.split("/").pop() ?? rel;
    return base.startsWith("turbopack-") || base === "edge-runtime-webpack.js";
  };
  const nonRuntime = chunks.filter((c) => !isRuntime(c));
  const runtime = chunks.filter(isRuntime);
  return [...nonRuntime, ...runtime];
}

/**
 * Recursively copy `src` into `dest`.
 *
 * When `distRoot` is set, any {@link DIST_ROOT_PRUNED_ENTRIES} directory sitting
 * directly inside that exact directory is skipped — Next.js's build-time and
 * dev-server-only artifacts (the incremental `cache`, Turbopack's `dev` dist
 * dir, `trace`, `lock`, `types`, `diagnostics`, and a stale `standalone` tree),
 * none of which the runtime server reads. Shipping them only bloats the compute
 * bundle against the 512 MB compute bundle limit. This mirrors OpenNext / Next standalone,
 * whose trace-driven copy never reaches these dirs at all.
 *
 * The match is the resolved dist root itself — not any directory sharing a
 * basename — so a route or package directory that happens to be named like a
 * pruned entry (e.g. a `/cache` route under `server/app/`, or a `types` dir
 * nested inside `node_modules`) is still copied intact.
 *
 * Directory symlinks are recreated as links, never dereferenced.
 * `containmentRoot`, when set, is the boundary their targets must resolve
 * within.
 */
async function copyDir(
  src: string,
  dest: string,
  distRoot?: string,
  containmentRoot?: string,
): Promise<void> {
  await fsp.mkdir(dest, { recursive: true });
  const entries = await fsp.readdir(src, { withFileTypes: true });
  const insideDistDir =
    distRoot !== undefined && path.resolve(src) === path.resolve(distRoot);
  for (const entry of entries) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      if (insideDistDir && DIST_ROOT_PRUNED_ENTRIES.has(entry.name)) continue;
      await copyDir(srcPath, destPath, distRoot, containmentRoot);
    } else if (entry.isSymbolicLink()) {
      // Turbopack's `.next/node_modules/<pkg>-<hash>` links are the resolution
      // key for serverExternalPackages: chunks call `e.y("<pkg>-<hash>")`.
      // Recreate the link — dereferencing inlines whole packages (512 MB compute
      // bundle limit), dropping it makes the specifier unresolvable at runtime.
      let target: fs.Stats;
      try {
        target = await fsp.stat(srcPath);
      } catch {
        console.warn(
          `${LOG_PREFIX} skipping broken symlink in .next: ${srcPath}`,
        );
        continue;
      }
      if (target.isDirectory()) {
        // scanForExternalSymlinks leaves escaping dir symlinks unflagged because
        // this copy used to never follow them; enforce containment here instead.
        if (containmentRoot !== undefined) {
          assertRealPathInsideRoot(
            containmentRoot,
            srcPath,
            `.next directory symlink "${path.relative(src, srcPath)}"`,
          );
        }
        // Emit a REAL re-export shim instead of recreating the symlink.
        // Turbopack emits `.next/node_modules/<pkg>-<hash>` directory symlinks
        // for serverExternalPackages, and the SSR chunks resolve them via
        // `externalRequire("<pkg>-<hash>")`. The Amplify compute packaging walks
        // with `readdir({ withFileTypes: true })` and includes only
        // `isFile()`/`isDirectory()` entries — a symlink is neither, so it is
        // DROPPED. The hashed external then never reaches the Lambda task root
        // and every dynamic route 500s with `Cannot find module <pkg>-<hash>`
        // (a retargeted symlink cannot survive a packager that omits symlinks
        // entirely). A tiny real shim (package.json + index.js that re-requires
        // the package by name) is plain files the walker keeps, and
        // `require("<pkg>")` resolves to the real package the trace copy still
        // places at `<app>/node_modules/<pkg>`. Non-package dir symlinks (no
        // node_modules target) keep the prior symlink behavior.
        const shimmed = await writeExternalReexportShim(srcPath, destPath);
        if (!shimmed) {
          await fsp.symlink(await fsp.readlink(srcPath), destPath);
        }
        continue;
      }
      await fsp.copyFile(srcPath, destPath);
    } else {
      await fsp.copyFile(srcPath, destPath);
    }
  }
}

/**
 * Materializes a `.next/node_modules/<pkg>-<hash>` Turbopack external as a REAL
 * re-export shim (a package.json + index.js), replacing the directory symlink
 * Turbopack emits.
 *
 * Turbopack hashes serverExternalPackages into `<pkg>-<hash>` directory symlinks
 * pointing at the real package, and the SSR chunks resolve them via
 * `externalRequire("<pkg>-<hash>")`. Those symlinks do not survive the Amplify
 * compute packaging (its file-walker keeps only regular files and directories),
 * so the shim is written as plain files instead: an `index.js` that
 * `require()`s the package by name and a `package.json` pointing `main` at it.
 * At runtime `require("<pkg>")` resolves to the real package the trace-driven
 * copy still places under `<app>/node_modules/<pkg>`.
 *
 * The shim serves both module systems. Turbopack loads an external with
 * `externalRequire` (CJS) or, when the importer is ESM, `externalImport`
 * (`import()`): a CJS-only shim loaded that way exposes just `default`, so a
 * named import such as `{ Pool } from "pg"` was undefined. `package.json`
 * `exports` maps `require` to `index.js` and `import` to `index.mjs`, each
 * re-exporting the package by name so the package's own `exports` conditions
 * apply. The shim's `package.json` carries no `"type"`, so `index.js` stays
 * CommonJS even when the app package is `"type": "module"`. The package NAME is
 * the segment after the LAST `node_modules/` in the resolved target (e.g.
 * `@prisma/client`, `bcryptjs`), a bare specifier Node resolves by name
 * regardless of install layout.
 *
 * Returns true when a shim was written; false when the link does not resolve
 * through a `node_modules` segment (not a package external), so the caller can
 * fall back to recreating the symlink.
 */
async function writeExternalReexportShim(
  srcPath: string,
  destPath: string,
): Promise<boolean> {
  const real = fs.realpathSync(srcPath);
  const marker = `${path.sep}node_modules${path.sep}`;
  const nmIndex = real.lastIndexOf(marker);
  if (nmIndex === -1) return false;
  const pkgName = real
    .slice(nmIndex + marker.length)
    .split(path.sep)
    .join("/");
  // The shim re-requires the package BY NAME (honoring its `exports` map — a
  // relative-path require would bypass `exports` and break exports-only
  // packages). By-name resolution needs a real `<app>/node_modules/<pkg>`.
  // That holds for npm/yarn flat installs (the trace copy lands a real
  // directory there). Under pnpm, `<app>/node_modules/<pkg>` is only a symlink
  // into the `.pnpm` store — detectable here as MORE THAN ONE `node_modules`
  // segment in the resolved real path. If the compute packaging strips symlinks
  // (see file-collector's isFile()/isDirectory() walker), that top-level link
  // is dropped and the by-name require 500s. Neither a relative-path shim
  // (bypasses `exports`) nor this by-name shim can fully cover pnpm on its own —
  // pnpm needs the packaging to preserve symlinks. Warn loudly rather than ship
  // a silent runtime failure.
  if (real.indexOf(marker) !== nmIndex) {
    console.warn(
      `${LOG_PREFIX} serverExternalPackage "${pkgName}" resolves through a ` +
        `nested/pnpm node_modules store. The shim requires it by name, which ` +
        `relies on the top-level node_modules/${pkgName} symlink surviving ` +
        `packaging. If the compute packager strips symlinks, this external ` +
        `will fail at runtime with "Cannot find module ${pkgName}". Full pnpm ` +
        `support requires the packager to preserve symlinks.`,
    );
  }
  // Name the shim after its own hashed specifier (the segment after the last
  // node_modules in the DESTINATION), preserving the @scope for scoped packages
  // — e.g. `@aws-sdk/client-s3-<hash>`, not the bare `client-s3-<hash>`.
  // Resolution flows through `main`, not `name`, so this is cosmetic, but it
  // keeps the manifest self-consistent.
  const destNmIndex = destPath.lastIndexOf(marker);
  const shimName =
    destNmIndex === -1
      ? path.basename(destPath)
      : destPath
          .slice(destNmIndex + marker.length)
          .split(path.sep)
          .join("/");
  await fsp.mkdir(destPath, { recursive: true });
  const spec = JSON.stringify(pkgName);
  await fsp.writeFile(
    path.join(destPath, "index.js"),
    `module.exports = require(${spec});\n`,
  );
  await fsp.writeFile(
    path.join(destPath, "index.mjs"),
    [
      `import * as ns from ${spec};`,
      `export * from ${spec};`,
      `export default ns.default ?? ns;`,
      ``,
    ].join("\n"),
  );
  // The alias must resolve every subpath the real package does, not only its
  // root: the SSR chunks import `<pkg>-<hash>/storage` for an
  // `import ... from "<pkg>/storage"`, and under `next start` the alias is a
  // symlink so that resolves through the real package's `exports`. Each
  // subpath the real package exports gets a forwarding stub that imports it BY
  // NAME, so the real `exports` map and its conditions still decide.
  const realManifest = await readJsonIfExists(path.join(real, "package.json"));
  const subpaths = await externalSubpaths(real, realManifest);
  const exportsMap: Record<string, unknown> = {
    ".": { import: "./index.mjs", require: "./index.js" },
  };
  for (const sub of subpaths) {
    const stub = path.posix.join("subpaths", sub);
    const subSpec = JSON.stringify(`${pkgName}/${sub}`);
    const stubDir = path.join(destPath, path.dirname(stub));
    await fsp.mkdir(stubDir, { recursive: true });
    await fsp.writeFile(
      path.join(destPath, `${stub}.cjs`),
      `module.exports = require(${subSpec});\n`,
    );
    await fsp.writeFile(
      path.join(destPath, `${stub}.mjs`),
      [
        `import * as ns from ${subSpec};`,
        `export * from ${subSpec};`,
        `export default ns.default ?? ns;`,
        ``,
      ].join("\n"),
    );
    exportsMap[`./${sub}`] = {
      import: `./${stub}.mjs`,
      require: `./${stub}.cjs`,
    };
  }
  await fsp.writeFile(
    path.join(destPath, "package.json"),
    JSON.stringify({ name: shimName, main: "index.js", exports: exportsMap }) +
      "\n",
  );
  return true;
}

async function readJsonIfExists(
  file: string,
): Promise<Record<string, unknown> | undefined> {
  try {
    return JSON.parse(await fsp.readFile(file, "utf8")) as Record<
      string,
      unknown
    >;
  } catch {
    return undefined;
  }
}

/** Every string target in an `exports` value, through conditions and arrays. */
function exportTargets(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) for (const v of value) exportTargets(v, out);
  else if (value && typeof value === "object")
    for (const v of Object.values(value)) exportTargets(v, out);
  return out;
}

/** Files under `dir` (relative, posix), skipping nested node_modules. */
async function listPackageFiles(dir: string, rel = ""): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules") continue;
    const r = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory())
      out.push(...(await listPackageFiles(path.join(dir, entry.name), r)));
    else if (entry.isFile()) out.push(r);
  }
  return out;
}

/**
 * The `exports` key Node selects for `./<sub>`: an exact key, else the
 * pattern whose prefix (the text before `*`) is longest, with the longer
 * suffix winning a tie. `undefined` when no key matches. A key mapped to
 * `null` is a match too: that is how a package blocks a subpath, and the block
 * wins over a broader pattern that would also have matched.
 */
function selectExportsKey(
  exportsMap: Record<string, unknown>,
  sub: string,
): string | undefined {
  const target = `./${sub}`;
  if (Object.prototype.hasOwnProperty.call(exportsMap, target)) return target;
  let best: { key: string; prefix: number; suffix: number } | undefined;
  for (const key of Object.keys(exportsMap)) {
    const star = key.indexOf("*");
    if (star < 0 || key.indexOf("*", star + 1) >= 0) continue;
    const prefix = key.slice(0, star);
    const suffix = key.slice(star + 1);
    if (
      target.length < prefix.length + suffix.length ||
      !target.startsWith(prefix) ||
      !target.endsWith(suffix)
    )
      continue;
    if (
      !best ||
      prefix.length > best.prefix ||
      (prefix.length === best.prefix && suffix.length > best.suffix)
    )
      best = { key, prefix: prefix.length, suffix: suffix.length };
  }
  return best?.key;
}

/**
 * The subpaths (without the leading `./`) the real package resolves, so the
 * shim can forward each one. With an `exports` map: every key other than `.`
 * and `./package.json`, with a `*` pattern expanded against the files its
 * targets match. A candidate is kept only when the key Node would select for
 * it (exact, else most specific pattern) is not `null`, so a subpath the
 * package blocks stays blocked even when a broader pattern also covers it.
 * Without an `exports` map: every file, since Node then resolves subpaths as
 * plain file paths (`<pkg>/lib/util`, `<pkg>/lib/util.js`), plus each
 * directory holding an `index.js`.
 */
async function externalSubpaths(
  realDir: string,
  manifest: Record<string, unknown> | undefined,
): Promise<string[]> {
  const subs = new Set<string>();
  const exportsField = manifest?.exports;
  if (
    exportsField &&
    typeof exportsField === "object" &&
    !Array.isArray(exportsField)
  ) {
    const map = exportsField as Record<string, unknown>;
    const subpathKeys = Object.keys(map).filter((k) => k.startsWith("./"));
    if (subpathKeys.length === 0) return [];
    let files: string[] | undefined;
    const candidates = new Set<string>();
    for (const key of subpathKeys) {
      if (key === "./package.json") continue;
      const value = map[key];
      if (value === null) continue;
      if (!key.includes("*")) {
        candidates.add(key.slice(2));
        continue;
      }
      files ??= await listPackageFiles(realDir);
      const [keyPrefix, keySuffix] = key.slice(2).split("*", 2);
      for (const target of exportTargets(value)) {
        if (!target.includes("*")) continue;
        const [tPrefix, tSuffix] = target.replace(/^\.\//, "").split("*", 2);
        for (const f of files) {
          if (!f.startsWith(tPrefix) || !f.endsWith(tSuffix)) continue;
          const star = f.slice(tPrefix.length, f.length - tSuffix.length);
          if (star.length === 0) continue;
          candidates.add(`${keyPrefix}${star}${keySuffix}`);
        }
      }
    }
    for (const sub of candidates) {
      const key = selectExportsKey(map, sub);
      if (key !== undefined && map[key] !== null) subs.add(sub);
    }
    return [...subs].sort();
  }
  for (const f of await listPackageFiles(realDir)) {
    if (!/\.(c|m)?js$|\.json$/.test(f) || f === "package.json") continue;
    subs.add(f);
    const noExt = f.replace(/\.(c|m)?js$/, "");
    if (noExt !== f) subs.add(noExt);
    if (/(^|\/)index\.js$/.test(f)) {
      const dir = f.replace(/\/?index\.js$/, "");
      if (dir) subs.add(dir);
    }
  }
  return [...subs].sort();
}
