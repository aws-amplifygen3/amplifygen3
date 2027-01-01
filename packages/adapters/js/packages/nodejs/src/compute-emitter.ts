import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import {
  copyFile,
  mkdir,
  readdir,
  readlink,
  realpath,
  symlink,
} from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { ManagedCompute } from "@aws-amplifygen3/deployment-manifest";
import { bundleProxyEntrypoint } from "@aws-amplifygen3/nodejs-server-runtime/builder";

import type { TraceSelection } from "./dependency-trace.js";
import {
  selectionFromFiles,
  traceProjectDependencies,
} from "./dependency-trace.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const COMPUTE_ROOT_DIRNAME = "compute";
const COMPUTE_ENTRYPOINT = "index.js";
const LAUNCHER_ENTRY_FILENAME = "launcher-entry.ts";
const COMPUTE_RUNTIME = "NodeJs-24.x";

/**
 * The customer's application is copied into a nested directory rather than the
 * compute root. The launcher bundle is ESM, so the compute root must stay an
 * ESM package scope; a customer `package.json` declaring CommonJS at that root
 * would make Node reject the launcher's own `import` statements. Nesting lets
 * the customer keep an unmodified package scope of their own.
 */
const APP_DIRNAME = "app";

/** Search paths for the launcher source, relative to this module's directory. */
const LAUNCHER_SEARCH_PATHS = [
  "runtime",
  path.join("..", "src", "runtime"),
  path.join("..", "..", "src", "runtime"),
];

export interface EmitComputeOptions {
  /** Root of the customer's application. */
  readonly projectRoot: string;
  /** Artifact root, e.g. `<projectRoot>/.amplify`. */
  readonly outputDir: string;
  /** Compute name; every emitted path is derived from it. */
  readonly computeName: string;
  /** Resolved server entry, relative to `projectRoot`. */
  readonly serverEntry: string;
  /** Module system the resolved server entry must be loaded with. */
  readonly moduleSystem: "cjs" | "esm";
  /**
   * When `false`, packages the whole project root verbatim (including all of
   * `node_modules`) instead of the traced dependency closure. The escape hatch
   * for a project whose real dependencies a static `@vercel/nft` trace cannot
   * see — e.g. one that builds a module path at runtime. Defaults to `true`.
   * Ignored when `include` is supplied.
   */
  readonly trace?: boolean;
  /**
   * A precomputed trace selection, or `null` to copy everything. When present it
   * is used as-is and no trace is run — the build orchestrator passes the same
   * selection it gave the symlink pre-flight so the two never diverge. When
   * omitted, `emitCompute` derives it from `trace`, which is the path a direct
   * library caller takes.
   */
  readonly include?: TraceSelection | null;
  /**
   * Declared project-relative files or directories packaged beyond the traced
   * closure (`servers.<name>.include`), for files the server selects at
   * runtime. The trace this call derives expands them. Ignored when a
   * precomputed `include` selection is supplied, because the orchestrator
   * that computed that selection already expanded them.
   */
  readonly includePaths?: readonly string[];
  /**
   * Extra Node resolution conditions the deployed runtime enables (beyond the
   * default `node` and `node-addons`), so the trace selects the same
   * conditional-exports branches that runtime will load. Ignored when a
   * precomputed `include` selection is supplied.
   */
  readonly runtimeConditions?: readonly string[];
  /**
   * The declared condition sets whose union is `runtimeConditions`, one per
   * contributor (for example, separate builds of one app that each declare
   * their own conditions). When the union exceeds the subset-enumeration
   * limit and there are at most five sets, the trace covers every combination
   * of these sets instead of collapsing to all-or-none, so a runtime launched
   * with any contributor's declaration (or several together) still finds its
   * branches. Ignored when a precomputed `include` selection is supplied.
   */
  readonly runtimeConditionGroups?: readonly (readonly string[])[];
  /**
   * The working directory the application expects, app-root-relative POSIX
   * ("" or absent = the app root): the launcher moves the process there
   * before any application code runs. For example, a caller can nominate the
   * directory its build was invoked from, so an app inside an npm workspace
   * reads project-relative paths the same way its own dev command does.
   */
  readonly workingDirectory?: string;
  /**
   * Further app-root-relative POSIX directories guaranteed to exist in the
   * artifact even when no packaged file lives under them. A child process the
   * server spawns may start in one (for example, an API server the
   * application runs as a separate process), and a spawn into a missing
   * directory fails at runtime.
   */
  readonly applicationDirectories?: readonly string[];
}

function toPosixRelative(entry: string): string {
  return entry.split(path.win32.sep).join(path.posix.sep).replace(/^\.\//, "");
}

function isFile(candidate: string): boolean {
  try {
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

/**
 * Containment boundary of one copy. Both roots are canonical: a lexical
 * comparison silently fails when the caller reaches the project root and the
 * artifact root through different symlinked prefixes (macOS `/tmp ->
 * /private/tmp`, automounted homes), and the artifact then gets copied into
 * itself until `ENAMETOOLONG`.
 */
interface CopyBoundary {
  readonly realProjectRoot: string;
  readonly realArtifactRoot: string;
  readonly appDir: string;
  /**
   * Canonical `<publishedOutputDir>.staging-`. Siblings matching it are skipped:
   * one abandoned by an interrupted run would otherwise be copied whole into
   * `app/`, nesting a prior payload inside the new one.
   *
   * Skipped, never deleted: `.amplify.staging-backup` is indistinguishable from our
   * own temp names, so removing it would destroy customer data on a guess.
   */
  readonly stagingPrefix: string;
  /**
   * What the trace selected, or `null` to copy the project verbatim. Carries
   * both the leaf view (which entries to package) and the directory view (which
   * subtrees can contribute at all), so the walk never has to `readdir` a
   * directory the trace ruled out. See `copyCustomerApplication`.
   */
  readonly include: TraceSelection | null;
}

const STAGING_INFIX = ".staging-";

/**
 * `packageServer` fills `<outputDir>.staging-XXXX` and renames it over `outputDir`,
 * so stripping that suffix recovers the path the artifact will end up at. Cuts at the
 * LAST occurrence, so an output directory whose own name contains `.staging-` still
 * resolves to itself.
 */
function publishedArtifactPath(realArtifactRoot: string): string {
  const basename = path.basename(realArtifactRoot);
  const cut = basename.lastIndexOf(STAGING_INFIX);
  const published = cut === -1 ? basename : basename.slice(0, cut);

  return path.join(path.dirname(realArtifactRoot), published);
}

function canonicalStagingPrefix(realArtifactRoot: string): string {
  return `${publishedArtifactPath(realArtifactRoot)}${STAGING_INFIX}`;
}

/**
 * Both roots, because they differ while packaging: the artifact root is then the
 * staging directory, so a link aimed at the published path is inside neither unless
 * that path is checked too.
 */
function isIntoArtifact(target: string, realArtifactRoot: string): boolean {
  return (
    isInside(realArtifactRoot, target) ||
    isInside(publishedArtifactPath(realArtifactRoot), target)
  );
}

async function readLiteralTarget(source: string): Promise<string | undefined> {
  try {
    return path.resolve(path.dirname(source), await readlink(source));
  } catch {
    return undefined;
  }
}

function isInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (!relative.startsWith("..") && !path.isAbsolute(relative))
  );
}

/**
 * Reproduces one symlink inside the artifact, or rejects it.
 *
 * A link is never dereferenced. Dereferencing is what turns an external link
 * into real outside content inside the artifact, and what makes a link back to
 * the project root or the artifact directory recurse without bound.
 *
 * A preserved link is rewritten relative to its position in the artifact, so a
 * workspace self-link keeps resolving inside the copy rather than reaching back
 * into the customer's tree.
 */
type SymlinkVerdict =
  | { readonly kind: "skip" }
  | { readonly kind: "reproduce"; readonly realTarget: string };

/**
 * Must stay shared with `assertPackageableSymlinks`: a second copy of these rules
 * lets the pre-flight and the copy disagree, which is the failure the pre-flight
 * exists to prevent.
 */
async function classifySymlink(
  source: string,
  realProjectRoot: string,
  realArtifactRoot: string,
): Promise<SymlinkVerdict> {
  let realTarget: string;
  try {
    realTarget = await realpath(source);
  } catch {
    // `packageServer` deletes the published artifact before this walk, so a link into
    // it is unresolvable on every rebuild even though it is skippable. Judged by its
    // literal target instead of failing the second build of such a layout.
    const literalTarget = await readLiteralTarget(source);
    if (
      literalTarget !== undefined &&
      isIntoArtifact(literalTarget, realArtifactRoot)
    ) {
      return { kind: "skip" };
    }
    throw new Error(
      `Compute emission failed: symlink "${source}" cannot be resolved. Remove the broken link or point it at a file inside the project.`,
    );
  }

  if (isInside(realArtifactRoot, realTarget)) {
    return { kind: "skip" };
  }
  if (!isInside(realProjectRoot, realTarget)) {
    throw new Error(
      `Compute emission failed: symlink "${source}" resolves to "${realTarget}", outside the project root "${realProjectRoot}". Only files inside the project are packaged. If this is a workspace dependency, package from the workspace root instead and declare the entrypoint relative to it, such as "apps/web/server.js". Otherwise replace the link with a copy of the target inside the project.`,
    );
  }

  return { kind: "reproduce", realTarget };
}

async function copySymlink(
  source: string,
  destination: string,
  boundary: CopyBoundary,
): Promise<void> {
  const verdict = await classifySymlink(
    source,
    boundary.realProjectRoot,
    boundary.realArtifactRoot,
  );
  if (verdict.kind === "skip") {
    return;
  }

  const targetInArtifact = path.join(
    boundary.appDir,
    path.relative(boundary.realProjectRoot, verdict.realTarget),
  );
  const relativeTarget = path.relative(
    path.dirname(destination),
    targetInArtifact,
  );
  await symlink(relativeTarget === "" ? "." : relativeTarget, destination);
}

/**
 * `packageServer` deletes the previous artifact before `emitCompute` walks the
 * tree, so without this a broken or escaping link destroys the customer's last
 * good `.amplify` and only then reports why. Mirrors `assertEntrypointsAreFiles`.
 *
 * `include` must be the SAME traced set the copy will use, so the pre-flight and
 * the copy agree on which links are in scope. A link the trace does not need is
 * skipped here exactly as the copy skips it, so an unrelated broken or out-of-
 * tree link elsewhere in the project no longer fails the build. Pass `null` to
 * check every link (tracing disabled).
 *
 * Not exhaustive: a link into the output directory resolves here, where that
 * directory still exists, and fails during the copy, where it does not.
 */
export async function assertPackageableSymlinks(
  projectRoot: string,
  outputDir: string,
  include: TraceSelection | null,
): Promise<void> {
  const realProjectRoot = await realpath(projectRoot);
  const realArtifactRoot = await realpathOrResolve(outputDir);

  await walkForSymlinks(
    realProjectRoot,
    realProjectRoot,
    realArtifactRoot,
    canonicalStagingPrefix(realArtifactRoot),
    include,
  );
}

async function realpathOrResolve(candidate: string): Promise<string> {
  try {
    return await realpath(candidate);
  } catch {
    return path.resolve(candidate);
  }
}

async function walkForSymlinks(
  directory: string,
  realProjectRoot: string,
  realArtifactRoot: string,
  stagingPrefix: string,
  include: TraceSelection | null,
): Promise<void> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const source = path.join(directory, entry.name);

    if (entry.isSymbolicLink()) {
      // Same rule the copy walk applies: a link the trace does not need is
      // skipped rather than resolved, so it cannot fail the pre-flight.
      if (isTracedPath(source, realProjectRoot, include)) {
        await classifySymlink(source, realProjectRoot, realArtifactRoot);
      }
    } else if (
      isInside(realArtifactRoot, source) ||
      (entry.isDirectory() && source.startsWith(stagingPrefix))
    ) {
      continue;
    } else if (entry.isDirectory()) {
      // Symmetric with the copy walk: skip a subtree the trace ruled out rather
      // than reading it, so an unrelated unreadable directory cannot abort the
      // pre-flight either. Both walks must prune identically or the pre-flight
      // would reject a layout that packaging accepts.
      if (!mayContainTracedPaths(source, realProjectRoot, include)) {
        continue;
      }
      await walkForSymlinks(
        source,
        realProjectRoot,
        realArtifactRoot,
        stagingPrefix,
        include,
      );
    }
  }
}

/**
 * Copies the customer's application into the artifact without running any of it
 * through esbuild. Native modules (`.node`) and files reached by a static
 * `require`/`import` only keep working if they arrive unprocessed, which is why
 * this copies real files rather than bundling.
 *
 * `boundary.include` is the runtime dependency closure computed by
 * `@vercel/nft` (project-root-relative POSIX paths). A regular file is packaged
 * only when it is in that set, so an install's unused files — the bulk of
 * `node_modules` — never reach the artifact. When `include` is `null` the
 * filter is disabled and every regular file is copied, which is the escape
 * hatch for a project whose real dependencies a static trace cannot see.
 *
 * Directories are always recursed, but a symlink is classified only when the
 * trace needs it: with `include` set, a link whose own project-relative path is
 * not in the set is skipped without being resolved. This keeps tracing's
 * isolation promise — an unrelated broken or out-of-tree link elsewhere under
 * the project (docs, tooling, an unused linked package) no longer fails the
 * build when no traced runtime file references it. A link the runtime does
 * reach is listed by nft (its own path for a file link, the link entry for a
 * dependency directory), so it stays in `include` and is still classified and
 * still rejected if it escapes the project — the exfiltration guard is intact.
 * When `include` is `null` (tracing off) every symlink is classified, exactly
 * as before.
 *
 * Directory creation depends on the mode. In verbatim mode (`include` is
 * `null`, i.e. tracing disabled) the destination is created eagerly on entry so
 * an intentionally empty directory — an `uploads/` or `cache/` the app expects
 * to exist at startup — is preserved, exactly as a plain recursive copy would.
 * With tracing on, creation is lazy (only when a kept file or symlink lands in
 * the directory): the walk still recurses into every source directory, so eager
 * creation there would materialize an empty directory for every pruned
 * `node_modules` package. An empty directory is never in the traced set — nft
 * traces files — so it is not preserved under tracing; `trace: false` is the
 * escape hatch for an app that needs one.
 *
 * The walk is explicit rather than `fs.cp`/`fs-extra.copy` because those reject
 * a destination nested inside the source before any filter runs, and the normal
 * layout puts `outputDir` at `<projectRoot>/.amplify`. Skipping the artifact
 * directory during the walk is what makes that layout copyable at all.
 *
 * `sourceDir` is always a real path: `readdir` classifies entries with `lstat`
 * semantics, so a symlink is handled as a link instead of being walked as the
 * directory it points at.
 */
async function copyCustomerApplication(
  sourceDir: string,
  destinationDir: string,
  boundary: CopyBoundary,
): Promise<void> {
  // Verbatim mode preserves empty directories; see the doc comment. Under
  // tracing the file/symlink branches below create parents lazily instead.
  if (boundary.include === null) {
    await mkdir(destinationDir, { recursive: true });
  }

  for (const entry of await readdir(sourceDir, { withFileTypes: true })) {
    const source = path.join(sourceDir, entry.name);
    const destination = path.join(destinationDir, entry.name);

    if (entry.isSymbolicLink()) {
      if (!isTracedPath(source, boundary.realProjectRoot, boundary.include)) {
        continue;
      }
      await mkdir(destinationDir, { recursive: true });
      await copySymlink(source, destination, boundary);
    } else if (
      isInside(boundary.realArtifactRoot, source) ||
      (entry.isDirectory() && source.startsWith(boundary.stagingPrefix))
    ) {
      continue;
    } else if (entry.isDirectory()) {
      // Decline the subtree before reading it when the trace selected nothing
      // inside: an unrelated directory must not be able to fail (EACCES) or slow
      // a build that never needed it.
      if (
        !mayContainTracedPaths(
          source,
          boundary.realProjectRoot,
          boundary.include,
        )
      ) {
        continue;
      }
      await copyCustomerApplication(source, destination, boundary);
    } else if (isIncludedFile(source, boundary)) {
      await mkdir(destinationDir, { recursive: true });
      await copyFile(source, destination);
    }
  }
}

function toProjectRelative(realProjectRoot: string, source: string): string {
  return path
    .relative(realProjectRoot, source)
    .split(path.sep)
    .join(path.posix.sep);
}

/**
 * Whether a leaf entry (a file, or a symlink) was selected by the trace.
 *
 * `null` include means the trace was skipped, so every entry qualifies — the
 * verbatim behavior. This is the single leaf rule shared by the copy walk and the
 * symlink pre-flight so the two can never disagree about what the trace keeps.
 */
function isTracedPath(
  source: string,
  realProjectRoot: string,
  include: TraceSelection | null,
): boolean {
  if (include === null) {
    return true;
  }
  return include.files.has(toProjectRelative(realProjectRoot, source));
}

/**
 * Whether a directory can contain anything the trace selected, and therefore
 * whether it is worth reading at all.
 *
 * `false` means every selected path lies elsewhere, so the subtree is skipped
 * without a `readdir`. That is what keeps an unrelated subtree — an unreadable
 * cache or secret mount, a huge vendor directory — from failing or slowing a
 * build that never needed it. `null` include (verbatim) always descends.
 *
 * Deliberately NOT an EACCES catch: a directory the trace *does* need must still
 * fail loudly if it cannot be read, because its contents are part of the
 * artifact. This narrows where we look; it never hides a real error.
 */
function mayContainTracedPaths(
  source: string,
  realProjectRoot: string,
  include: TraceSelection | null,
): boolean {
  if (include === null) {
    return true;
  }
  return include.directories.has(toProjectRelative(realProjectRoot, source));
}

/**
 * Whether a regular file is part of the packaged set. The entrypoint and every
 * statically reachable file are members; an install's unreferenced files are
 * not. Thin wrapper over `isTracedPath` keyed on the boundary's project root.
 */
function isIncludedFile(source: string, boundary: CopyBoundary): boolean {
  return isTracedPath(source, boundary.realProjectRoot, boundary.include);
}

/**
 * Restores Node's no-manifest default for the copied application. The compute root
 * declares `type: "module"` for the launcher, so without a scope here every `.js`
 * file under `app/` would inherit ESM instead.
 *
 * Always `commonjs`, never the entry's module system: `type` governs `.js` files
 * only — `.mjs` and `.cjs` are fixed by extension — so writing `"module"` for an ESM
 * entry flips its sibling `.js` files away from what ran locally. A `.js` entry can
 * only be ESM because some manifest said so, and that manifest is copied too.
 */
function ensureApplicationPackageScope(appDir: string): void {
  const appPackageJson = path.join(appDir, "package.json");
  if (existsSync(appPackageJson)) {
    return;
  }
  writeFileSync(
    appPackageJson,
    `${JSON.stringify({ type: "commonjs" }, null, 2)}\n`,
    "utf8",
  );
}

/**
 * Resolves what the trace selects for one server, or `null` when tracing is
 * disabled. Exported so the build orchestrator's symlink pre-flight and the copy
 * inside `emitCompute` derive the selection the same way — identical inputs give
 * identical selections, so the two passes never disagree about which entries are
 * in scope or which subtrees they read. `serverEntry` is resolved against the
 * canonical project root.
 *
 * nft's notes about references it could not resolve statically are surfaced as
 * warnings, together with the trace's own notes (lookup budget, runtime
 * condition coverage), so a customer whose runtime-built `require` was pruned
 * has a diagnostic pointing at the fix (make it static, list the file in
 * `include`, or disable tracing).
 */
export async function traceIncludeSet(
  projectRoot: string,
  serverEntry: string,
  computeName: string,
  trace: boolean | undefined,
  includePaths?: readonly string[],
  runtimeConditions?: readonly string[],
  workingDirectory?: string,
  runtimeConditionGroups?: readonly (readonly string[])[],
): Promise<TraceSelection | null> {
  if (trace === false) {
    return null;
  }

  const realProjectRoot = await realpath(projectRoot);
  const traced = await traceProjectDependencies(
    realProjectRoot,
    toPosixRelative(serverEntry),
    runtimeConditions,
    workingDirectory,
    runtimeConditionGroups,
  );
  const files = new Set(traced.files);
  for (const declared of includePaths ?? []) {
    const expanded = expandIncludePath(realProjectRoot, declared);
    if (expanded.length === 0) {
      console.warn(
        `[nodejs] servers.${computeName}.include names "${declared}", but no file exists there, so it adds nothing to the artifact.`,
      );
    }
    for (const file of expanded) files.add(file);
  }

  if (traced.warnings.length > 0) {
    const preview = traced.warnings.slice(0, 5).join("\n  ");
    const more =
      traced.warnings.length > 5
        ? `\n  …and ${traced.warnings.length - 5} more`
        : "";
    console.warn(
      `[nodejs] Dependency trace for server "${computeName}" finished with warnings. ` +
        "A module loaded through a runtime-built path may be missing from the artifact. " +
        "Make the require/import static, add the file to the server's include list, or disable tracing to package the whole project.\n  " +
        `${preview}${more}`,
    );
  }

  return selectionFromFiles(files);
}

/**
 * The project-relative POSIX files one declared `include` entry names: the
 * file itself, or every entry below a named directory. Symlinks stay leaf
 * entries, as the trace records them, so the copy's own symlink policy still
 * decides what a link may point at. A path that resolves outside the project,
 * or names nothing, expands to nothing, so the artifact can only gain real
 * in-project files.
 */
function expandIncludePath(
  realProjectRoot: string,
  declared: string,
): string[] {
  const absolute = path.resolve(realProjectRoot, declared);
  if (!isInside(realProjectRoot, absolute) && absolute !== realProjectRoot) {
    return [];
  }
  const files: string[] = [];
  const pushLeaf = (candidate: string): void => {
    files.push(
      path.relative(realProjectRoot, candidate).split(path.sep).join("/"),
    );
  };
  const seen = new Set<string>();
  const visit = (candidate: string): void => {
    if (seen.has(candidate)) return;
    seen.add(candidate);
    let stat;
    try {
      stat = lstatSync(candidate);
    } catch {
      return;
    }
    if (stat.isSymbolicLink()) {
      // The link itself ships (the copy recreates it), and a target inside
      // the project ships with it: a packaged link must resolve in compute,
      // not dangle. An out-of-project or unresolvable target is left to the
      // copy's own symlink containment policy.
      pushLeaf(candidate);
      let real: string;
      try {
        real = realpathSync(candidate);
      } catch {
        return;
      }
      if (isInside(realProjectRoot, real)) visit(real);
      return;
    }
    if (stat.isDirectory()) {
      for (const entry of readdirSync(candidate)) {
        visit(path.join(candidate, entry));
      }
      return;
    }
    pushLeaf(candidate);
  };
  // A declared path that traverses links (`selected/guide.txt` through a
  // directory link) must package each link on the way and the real files
  // they lead to, or the declared spelling cannot resolve in compute.
  let prefix = realProjectRoot;
  const segments = path.relative(realProjectRoot, absolute).split(path.sep);
  for (const segment of segments.slice(0, -1)) {
    prefix = path.join(prefix, segment);
    let stat;
    try {
      stat = lstatSync(prefix);
    } catch {
      break;
    }
    if (stat.isSymbolicLink()) {
      pushLeaf(prefix);
      try {
        prefix = realpathSync(prefix);
      } catch {
        return files;
      }
      if (!isInside(realProjectRoot, prefix)) return files;
    }
  }
  visit(path.join(prefix, segments[segments.length - 1]));
  return files;
}

/**
 * Emits the compute artifact for one server into
 * `<outputDir>/compute/<computeName>/`.
 *
 * Only the generic launcher is bundled. The customer's application is copied
 * beside it and loaded at runtime through the launcher's injected server entry.
 * By default only the entry's traced dependency closure is packaged, so an
 * install's unused files never reach the artifact; see `EmitComputeOptions.trace`.
 */
export async function emitCompute(
  options: EmitComputeOptions,
): Promise<ManagedCompute> {
  const { projectRoot, outputDir, computeName, moduleSystem } = options;
  const serverEntry = toPosixRelative(options.serverEntry);
  const applicationRelative = (value: string, label: string): string => {
    const relative = toPosixRelative(value);
    if (
      relative.split("/").includes("..") ||
      path.posix.isAbsolute(relative) ||
      path.win32.isAbsolute(value)
    ) {
      throw new Error(
        `Compute emission failed for server "${computeName}": ${label} "${value}" must stay inside the application.`,
      );
    }
    return relative;
  };
  const workingDirectory = applicationRelative(
    options.workingDirectory ?? "",
    "workingDirectory",
  );
  const applicationDirectories = (options.applicationDirectories ?? []).map(
    (dir) => applicationRelative(dir, "applicationDirectories entry"),
  );

  const absoluteServerEntry = path.join(projectRoot, serverEntry);
  if (!isFile(absoluteServerEntry)) {
    throw new Error(
      `Compute emission failed for server "${computeName}": server entry "${serverEntry}" was not found at ${absoluteServerEntry}.`,
    );
  }

  const relativeComputeDir = path.posix.join(COMPUTE_ROOT_DIRNAME, computeName);
  const computeDir = path.join(outputDir, COMPUTE_ROOT_DIRNAME, computeName);
  const appDir = path.join(computeDir, APP_DIRNAME);

  // Recreated, not reused: packaging twice into one artifact directory would
  // otherwise keep files deleted from the project since the last run.
  //
  // Safe despite the directory being caller-owned: always
  // `<outputDir>/compute/<computeName>`, never the output root, with `computeName`
  // pattern-validated to hold no separators or `..`.
  rmSync(computeDir, { recursive: true, force: true });
  mkdirSync(computeDir, { recursive: true });

  try {
    // Must stay below mkdirSync: realpath throws ENOENT on a missing artifact root.
    const realArtifactRoot = await realpath(outputDir);
    const realProjectRoot = await realpath(projectRoot);

    // Prefer a precomputed set (the orchestrator shares one trace between its
    // symlink pre-flight and this copy); otherwise derive it here for a direct
    // library caller. Either way paths are project-root-relative and matched
    // against `realProjectRoot` via `isTracedPath`.
    const include =
      options.include !== undefined
        ? options.include
        : await traceIncludeSet(
            realProjectRoot,
            serverEntry,
            computeName,
            options.trace,
            options.includePaths,
            options.runtimeConditions,
            workingDirectory,
            options.runtimeConditionGroups,
          );

    const boundary: CopyBoundary = {
      realProjectRoot,
      realArtifactRoot,
      appDir,
      stagingPrefix: canonicalStagingPrefix(realArtifactRoot),
      include,
    };
    // The copy walk creates directories lazily (only when a kept file lands in
    // them), so the app root must be created up front: a nested entrypoint with
    // no root package.json would otherwise leave `appDir` absent before
    // `ensureApplicationPackageScope` writes into it.
    mkdirSync(appDir, { recursive: true });
    await copyCustomerApplication(boundary.realProjectRoot, appDir, boundary);
    ensureApplicationPackageScope(appDir);
    // Nominated directories must exist in the artifact even when no packaged
    // file lives under them (a tools directory a build was invoked from). The
    // launcher starts the application in `workingDirectory`, relative reads
    // resolve from it, and a spawned child's directory must exist before the
    // spawn.
    for (const dir of [workingDirectory, ...applicationDirectories]) {
      if (!dir) continue;
      mkdirSync(path.join(appDir, ...dir.split("/")), { recursive: true });
    }

    writeFileSync(
      path.join(computeDir, "package.json"),
      `${JSON.stringify({ type: "module" }, null, 2)}\n`,
      "utf8",
    );

    await bundleProxyEntrypoint({
      callerDir: __dirname,
      outfile: path.join(computeDir, COMPUTE_ENTRYPOINT),
      searchPaths: LAUNCHER_SEARCH_PATHS,
      entrypointFilename: LAUNCHER_ENTRY_FILENAME,
      define: {
        __AMPLIFY_SERVER_ENTRY__: JSON.stringify(
          `./${path.posix.join(APP_DIRNAME, serverEntry)}`,
        ),
        __AMPLIFY_MODULE_SYSTEM__: JSON.stringify(moduleSystem),
        __AMPLIFY_APP_CWD__: JSON.stringify(workingDirectory),
      },
    });
  } catch (err) {
    // A half-populated directory still looks deployable to the platform.
    rmSync(computeDir, { recursive: true, force: true });
    throw err;
  }

  return {
    runtime: COMPUTE_RUNTIME,
    directory: relativeComputeDir,
    entrypoint: COMPUTE_ENTRYPOINT,
  };
}
