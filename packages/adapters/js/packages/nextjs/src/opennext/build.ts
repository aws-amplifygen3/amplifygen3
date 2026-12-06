import {
  buildNextjsApp,
  setStandaloneBuildMode,
} from "@opennextjs/aws/build/buildNextApp.js";
import { compileCache } from "@opennextjs/aws/build/compileCache.js";
import { createStaticAssets } from "@opennextjs/aws/build/createAssets.js";
import { createMiddleware } from "@opennextjs/aws/build/createMiddleware.js";
import * as buildHelper from "@opennextjs/aws/build/helper.js";
import { printHeader } from "@opennextjs/aws/build/utils.js";
import logger from "@opennextjs/aws/logger.js";
import { existsSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { cwd } from "process";
import { createServerBundle } from "./createServerBundle.js";
import { compileConfig, getNormalizedOptions, runNextBuild } from "./utils.js";
import { createAmplifyBundle } from "./createAmplifyBundle.js";
import {
  assertNextjsApp,
  assertOpenNextConfigImportsResolve,
  initOutputDir,
} from "./preflight.js";

// Recursion sentinel: the set of app paths whose Amplify build is already in
// flight in this process tree, newline-joined in the env so it survives the
// execSync boundary into the project's build script. This is the backstop for
// build commands that re-enter this adapter indirectly; a command that names the
// adapter outright is caught statically by planProjectBuildScript, before
// anything is spawned. Keyed BY APP so that a
// build script pointing back at this adapter for the SAME app is detected as
// recursion (and falls back to a bare `next build`), while a repo-level build
// command that runs `amplifygen3 build` for a DIFFERENT app in the same tree still
// gets to run that app's own build script. A plain boolean would force every
// app after the first onto a bare `next build`, bypassing their build scripts.
const BUILD_ACTIVE_ENV = "AMPLIFY_NEXT_BUILD_ACTIVE";

// Absolute path of the app Amplify is building. The native adapter reads this to
// no-op in sibling apps' `next build` when a repo-wide build command
// (`turbo run build`, `pnpm -r build`) inherits NEXT_ADAPTER_PATH — see
// BUILD_TARGET_ENV in ../adapter.ts.
const BUILD_TARGET_ENV = "AMPLIFY_NEXT_BUILD_TARGET";

const NEXT_ADAPTER_PACKAGE = "@aws-amplifygen3/adapter-nextjs";

export async function build(appRoot?: string): Promise<void> {
  const root = appRoot ?? cwd();
  // Before compiling the config, which would fail on the same import with a
  // bare esbuild "Could not resolve".
  assertOpenNextConfigImportsResolve(root);
  const { config, buildDir } = await compileConfig(
    join(root, "open-next.config.ts"),
  );

  if (appRoot) {
    const relativeRoot = relative(cwd(), appRoot);
    config.appPath = relativeRoot;
    config.buildOutputPath = relativeRoot;
  }

  const options = getNormalizedOptions(config, buildDir);

  // Do not minify the code so that we can apply string replacement patch.
  options.minify = false;

  // Pre-build validation
  assertNextjsApp(options.appPath, options.appPackageJsonPath);
  logger.info(`App directory: ${options.appPath}`);
  buildHelper.printNextjsVersion(options);
  ensureNextjsVersionSupported(options);

  // How to run the Next.js build. Decided once, for every Next.js version: both
  // the 16.2+ native-adapter path and the older OpenNext path drive the build
  // through buildNextjsApp, so both can recurse the same way.
  const useProjectBuildScript = planProjectBuildScript(options);

  // Next.js 16.2+ uses the native adapter API — delegate entirely. Next.js
  // invokes the adapter during `next build` when NEXT_ADAPTER_PATH is set, and
  // the adapter emits `.amplify` itself, so all we do here is run the build.
  if (buildHelper.compareSemver(options.nextVersion, ">=", "16.2")) {
    printHeader("Running Next.js build");

    // NEXT_ADAPTER_PATH wires in the native adapter on both invocation paths.
    // BUILD_TARGET_ENV pins the adapter to options.appPath, so when the project
    // build command builds sibling apps (`turbo run build`, `pnpm -r build`)
    // their inherited `next build` no-ops instead of emitting `.amplify` for the
    // wrong app.
    await runNextjsBuild(options, useProjectBuildScript, {
      NEXT_ADAPTER_PATH: resolveNextAdapterPath(),
      [BUILD_TARGET_ENV]: options.appPath,
    });

    logger.info("Next.js build complete.");
    return;
  }

  // Clean the output directory before building the Next app.
  initOutputDir(options);

  // Build the next app
  printHeader("Building Next.js app");
  // Forces `output: "standalone"` via NEXT_PRIVATE_STANDALONE on process.env,
  // which both invocation paths inherit — createServerBundle below needs the
  // standalone output. Must precede the build.
  setStandaloneBuildMode(options);
  // No adapter env here: the native adapter does not exist before 16.2, so this
  // path must not set NEXT_ADAPTER_PATH.
  await runNextjsBuild(options, useProjectBuildScript);

  // Generate deployable bundle
  printHeader("Generating bundle");

  compileCache(options);

  // Compile middleware
  await createMiddleware(options, { forceOnlyBuildOnce: true });

  createStaticAssets(options, { useBasePath: true });

  await createServerBundle(options);

  printHeader("Creating Amplify bundle");
  await createAmplifyBundle(options);

  removeOpenNextScratch(options);
  logger.info("OpenNext build complete.");
}

/**
 * `.open-next/` is OpenNext's scratch space; everything deployable has been
 * copied into `.amplify/` by now. Left behind, it sat in the project (tens of
 * MB) and was not gitignored. Removed after a successful bundle only, so a
 * failed build keeps it for inspection; `AMPLIFY_KEEP_OPEN_NEXT=1` keeps it
 * always.
 */
function removeOpenNextScratch(options: buildHelper.BuildOptions) {
  if (process.env.AMPLIFY_KEEP_OPEN_NEXT === "1" || !options.outputDir) return;
  try {
    rmSync(options.outputDir, { recursive: true, force: true });
  } catch (err) {
    // Best effort: the deployable bundle is already complete, so a locked or
    // unremovable scratch file must not fail the build.
    logger.warn(
      `Could not remove ${options.outputDir}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Decide whether to build through the project's own build script.
 *
 * buildNextjsApp runs the project's build (an explicit `buildCommand`, else
 * `<packager> run build`) from the directory holding the resolved package.json.
 * That is what we want whenever the customer has told us how to build, because
 * it honors prebuild steps and flags they configured (codegen, workspace
 * filtering, `--turbopack`, env setup). When it isn't, the caller falls back to
 * a bare `next build` in the app dir, which needs no build script and cannot
 * re-enter this adapter.
 *
 * Returns false — use `next build` — when:
 *
 *   - The command would re-invoke this adapter for this same app, which spawns
 *     an unbounded recursive process tree. The scaffolded Next.js
 *     build command IS the adapter (`npx @aws-amplifygen3/adapter-nextjs`), so this is
 *     the default shape of a project that never set `buildCommand`, not an edge
 *     case. Caught statically here, before anything is spawned; the in-flight
 *     sentinel below is the backstop for commands that re-enter indirectly
 *     (`turbo run build`, `npm-run-all`).
 *
 *   - No `build` script exists to run. A `buildCommand` is a complete command
 *     and does not depend on one, so it is honored on its own. Everything else
 *     resolves to `<packager> run build`, which requires the resolved
 *     package.json to actually define a `build` script:
 *
 *       - `packageJsonPath` (or a package.json co-located in the app dir) tells
 *         us WHICH package.json buildNextjsApp will run from, but neither
 *         guarantees it defines a `build` script — so verify one exists before
 *         taking that path. Without it, `<packager> run build` fails with
 *         "missing script: build" where a bare `next build` would have worked.
 *
 *       - The *implicit* single-version-monorepo fallback (no `buildCommand`, no
 *         `packageJsonPath`, no package.json in the app dir) resolves
 *         appPackageJsonPath to the repo root; running the root build script
 *         would target the wrong package, so it also falls through.
 */
function planProjectBuildScript(options: buildHelper.BuildOptions): boolean {
  const configuredCommand = options.config.buildCommand;
  if (configuredCommand) {
    if (isSelfReferentialBuildCommand(configuredCommand)) {
      warnBuildRecursion(
        `\`buildCommand\` in open-next.config.ts (\`${configuredCommand}\`) re-invokes the Amplify adapter`,
      );
      return false;
    }
    return true;
  }

  const packageJsonTargeted =
    Boolean(options.config.packageJsonPath) ||
    dirname(options.appPackageJsonPath) === options.appPath;
  if (!packageJsonTargeted) return false;

  const buildScript = readBuildScript(options.appPackageJsonPath);
  if (!buildScript) return false;

  if (isSelfReferentialBuildCommand(buildScript)) {
    warnBuildRecursion(
      `the \`build\` script in ${options.appPackageJsonPath} (\`${buildScript}\`) re-invokes the Amplify adapter`,
    );
    return false;
  }
  return true;
}

/**
 * Run the Next.js build for `options.appPath`, through the project's own build
 * script or as a bare `next build` fork.
 *
 * `extraEnv` is applied for the duration of the build only. It must not leak
 * into the parent process (build() is a library export, so a later in-process
 * build() would inherit it) nor into unrelated sibling apps.
 */
async function runNextjsBuild(
  options: buildHelper.BuildOptions,
  useProjectBuildScript: boolean,
  extraEnv: Record<string, string> = {},
): Promise<void> {
  // Recursion backstop for build commands that re-enter this adapter for the
  // same app indirectly, past what planProjectBuildScript can see statically.
  // The set is keyed by app path, so a repo-level build command that builds a
  // DIFFERENT app in the same tree still runs that app's own build script rather
  // than being forced onto a bare `next build`.
  const inFlightApps = activeBuildApps();
  const thisAppKey = appKey(options.appPath);
  if (inFlightApps.has(thisAppKey)) {
    warnBuildRecursion(
      "the project build script re-invokes the Amplify adapter for this same app",
    );
    useProjectBuildScript = false;
  }

  if (!useProjectBuildScript) {
    // Scope env to this single `next build` fork rather than mutating the parent
    // process.env. The fork builds only the target app, so the target marker is
    // that app's path.
    await runNextBuild(options.appPath, { ...process.env, ...extraEnv });
    return;
  }

  // buildNextjsApp runs the project build synchronously (execSync) with no env
  // hook and inherits process.env, so scope the env around just this call and
  // restore it afterwards. Add THIS app to the in-flight set (not a global flag)
  // so re-entering the same app hits the backstop above while a different app in
  // the same tree still runs its own build script.
  inFlightApps.add(thisAppKey);
  const scopedEnv: Record<string, string> = {
    ...extraEnv,
    [BUILD_ACTIVE_ENV]: [...inFlightApps].join("\n"),
  };
  const priorEnv = Object.keys(scopedEnv).map(
    (key) => [key, process.env[key]] as const,
  );
  Object.assign(process.env, scopedEnv);
  try {
    buildNextjsApp(options);
  } finally {
    for (const [key, priorValue] of priorEnv) restoreEnv(key, priorValue);
  }
}

// Command words that mean "this adapter", under every name it is invoked by:
// the bin name (`adapter-nextjs`), the previous bin name (`opennext-adapter`),
// and the Amplify CLI's `build` verb, which delegates back into build() here.
//
// Each alternative is anchored to a command boundary — start of string, a shell
// separator, or a path separator (`npx @aws-amplifygen3/adapter-nextjs`,
// `./node_modules/.bin/adapter-nextjs`) — so a token merely CONTAINING one of
// these names does not match. Scanning the whole command (not just its first
// word) catches chained and wrapped forms: `next build && adapter-nextjs`,
// `run-p lint adapter-nextjs`. The Amplify CLI additionally requires the
// `build` verb, since `amplifygen3 deploy` does not re-enter the build, and
// `create-amplifygen3 build` is a different tool that the boundary anchor keeps
// out.
const SELF_REFERENTIAL_COMMANDS = [
  /(?:^|[\s;&|/])(?:adapter-nextjs|opennext-adapter)\b/,
  /(?:^|[\s;&|/])amplifygen3\s+build\b/,
];

// True when running `command` would re-invoke this adapter, i.e. using it as the
// project's build command is an infinite build loop.
export function isSelfReferentialBuildCommand(command: string): boolean {
  return SELF_REFERENTIAL_COMMANDS.some((pattern) => pattern.test(command));
}

// The `build` script declared by the package.json at `packageJsonPath`, or
// undefined when there is none. An unreadable or malformed package.json is
// treated as declaring no build script.
function readBuildScript(packageJsonPath: string): string | undefined {
  try {
    const pkg = JSON.parse(readFileSync(packageJsonPath, "utf-8"));
    const buildScript = pkg?.scripts?.build;
    return typeof buildScript === "string" && buildScript.length > 0
      ? buildScript
      : undefined;
  } catch {
    return undefined;
  }
}

function warnBuildRecursion(detail: string): void {
  logger.warn(
    `${detail}; running \`next build\` directly to avoid an infinite build loop. ` +
      "Set `buildCommand` in open-next.config.ts if the build needs extra steps.",
  );
}

// Restore an env var to a captured prior value: delete it if it was unset
// before, otherwise put the old value back. Used to scope adapter env around a
// synchronous buildNextjsApp call without leaking into the parent process.
function restoreEnv(key: string, priorValue: string | undefined): void {
  if (priorValue === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = priorValue;
  }
}

// Canonicalize an app path so the same app referenced via different spellings
// (relative vs absolute, symlinks) maps to one recursion key. Falls back to the
// raw path if it cannot be resolved (e.g. not yet on disk).
function appKey(appPath: string): string {
  try {
    return realpathSync(appPath);
  } catch {
    return appPath;
  }
}

// Parse the in-flight app set from the sentinel env (newline-joined paths).
function activeBuildApps(): Set<string> {
  const raw = process.env[BUILD_ACTIVE_ENV];
  if (!raw) return new Set();
  return new Set(raw.split("\n").filter((entry) => entry.length > 0));
}

// Next.js calls `require.resolve(adapterPath)` from inside its own package, so a
// bare specifier is resolved by walking node_modules up from where NEXT lives —
// which never reaches an npx cache or a global install. Resolving from this
// module's own tree and handing Next an absolute path bypasses that walk.
//
// The native adapter ships in this same package. The published build command
// runs from dist/bundle/opennext/, where the adapter is the sibling
// dist/bundle/adapter.mjs; checking for it first keeps a bundle that was copied
// out on its own working. From tsc output or source (workspace, tests) the
// package resolves itself by name.
function resolveNextAdapterPath(): string {
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const bundledAdapter = join(moduleDir, "..", "adapter.mjs");
  if (existsSync(bundledAdapter)) {
    return bundledAdapter;
  }
  const require = createRequire(import.meta.url);
  try {
    return require.resolve(NEXT_ADAPTER_PACKAGE);
  } catch (cause) {
    throw new Error(
      `[Next.js] adapter resolution failed: ${NEXT_ADAPTER_PACKAGE} has no adapter entry next to ${moduleDir} and does not resolve by name. Reinstall ${NEXT_ADAPTER_PACKAGE}.`,
      { cause },
    );
  }
}

/**
 * Next below 16.2 builds through OpenNext, 16.2 and later through the native
 * adapter API (see the dispatch in `build()`). The declared peer range is
 * `>=15.5.15 <16 || >=16.2.0`: below 16 it is `@opennextjs/aws`'s own range,
 * from 16.2.0 it is the native path's. 16.0 and 16.1 fall in the gap: they
 * take the OpenNext path and build, but on behaviour upstream does not support
 * (its range resumes at 16.2.3). The gate fails below the floor and warns in
 * the gap; 16.2.x never reaches OpenNext, so it is not the gate's concern.
 */
export function ensureNextjsVersionSupported(
  options: buildHelper.BuildOptions,
) {
  const v = options.nextVersion;
  if (buildHelper.compareSemver(v, "<", "15.5.15")) {
    logger.error(
      `Next.js ${v} is below the supported range (>=15.5.15 <16 || >=16.2.0). Upgrade Next.js.`,
    );
    process.exit(1);
  }
  if (
    buildHelper.compareSemver(v, ">=", "16.0.0") &&
    buildHelper.compareSemver(v, "<", "16.2.0")
  ) {
    logger.warn(
      `Next.js ${v} builds through OpenNext, which does not support 16.0 and 16.1. Upgrade to 16.2 or later to use the native adapter.`,
    );
  }
}
