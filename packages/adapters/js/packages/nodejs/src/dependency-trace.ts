import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

import { nodeFileTrace, resolve as nftResolve } from "@vercel/nft";

// nft's placeholder for a path segment it could not evaluate statically.
const NFT_WILDCARD = "\x1a";

/**
 * The raw result of one trace: the project files a compute needs at runtime, as
 * POSIX paths relative to the project root, plus anything nft could not resolve.
 *
 * Only leaves are listed; a directory is never a member. `selectionFromFiles`
 * derives the directory view the walks need from these paths, so an intentionally
 * empty directory is not represented here and is not packaged under tracing.
 */
export interface TraceResult {
  /** POSIX, project-root-relative paths of every file to package. */
  readonly files: ReadonlySet<string>;
  /** Human-readable notes (unresolved dynamic requires, etc.) worth surfacing. */
  readonly warnings: readonly string[];
}

/**
 * The trace could not read a source file it reached, so its imports were never
 * seen and the file set is incomplete by construction. Unlike an unresolved
 * dynamic `require`, there is no configuration in which this is fine, so the
 * caller fails the build instead of warning.
 */
export class TraceParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TraceParseError";
  }
}

const PARSE_FAILURE = /^Failed to parse (.+?) as (?:script|module)/;
const TYPESCRIPT_FILE = /\.[cm]?tsx?$/i;
/**
 * Files whose imports the trace needs. nft "parses" every file it pulls into
 * the closure, including a `LICENSE` text file read with `fs.readFileSync`, a
 * native `.node` addon or a `.json` file, and reports a parse failure for each.
 * Those carry no imports, so nothing is lost; only an unparsed source file
 * means dependencies were never discovered.
 */
const SOURCE_FILE = /\.([cm]?jsx?|[cm]?tsx?)$/i;

/**
 * Builds the error for the files nft could not parse. nft reports a file once
 * per module system it tried (script, then module), so paths are deduplicated.
 */
function parseFailureError(
  projectRoot: string,
  parseFailures: readonly string[],
): TraceParseError {
  const files = [...new Set(parseFailures)].map((f) =>
    toPosixRelative(projectRoot, f),
  );
  const typescript = files.filter((f) => TYPESCRIPT_FILE.test(f));
  const cause =
    typescript.length === files.length
      ? "The dependency trace reads JavaScript only; a TypeScript file stops it at the first type annotation, so the modules it imports are missing from the artifact. Compile the server first and point the entrypoint at the compiled output."
      : "The dependency trace could not parse the file, so the modules it imports are missing from the artifact. Fix the syntax error, or disable tracing to package the whole project.";
  return new TraceParseError(
    `Dependency trace could not read ${files.length === 1 ? "a file" : `${files.length} files`} the server loads: ${files.join(", ")}. ${cause}`,
  );
}

/**
 * What the trace selected, in the two shapes the walks need.
 *
 * `files` answers "package this entry?" for a leaf. `directories` answers "can
 * anything selected live under this directory?" — it holds every ancestor of
 * every selected path, so a walk can decline to `readdir` a subtree that cannot
 * contribute. Both are required for the trace to isolate the build rather than
 * only the artifact: without the directory view the walks still traverse (and
 * can fail on) unrelated subtrees such as an unreadable cache or secret mount.
 *
 * A single object rather than two loose sets, because a caller that received one
 * without the other would silently reintroduce that gap.
 */
export interface TraceSelection {
  /** Selected leaf paths: files, and symlink entries the trace resolved through. */
  readonly files: ReadonlySet<string>;
  /**
   * Every directory on the path to a selected entry, project-relative POSIX,
   * without a trailing slash. `""` (the project root) is never included: the
   * root is always traversed.
   */
  readonly directories: ReadonlySet<string>;
}

/**
 * Derives the directory view from selected leaf paths.
 *
 * Every ancestor segment of every selected path becomes a member, so
 * `nested/deep/util.js` admits both `nested` and `nested/deep`. Precomputed once
 * rather than tested by scanning `files` per directory, which would be O(files)
 * at every directory of a large tree.
 */
export function selectionFromFiles(files: ReadonlySet<string>): TraceSelection {
  const directories = new Set<string>();

  for (const file of files) {
    let slash = file.lastIndexOf("/");
    while (slash > 0) {
      const parent = file.slice(0, slash);
      if (directories.has(parent)) {
        // Every shorter ancestor was added with it on an earlier pass.
        break;
      }
      directories.add(parent);
      slash = parent.lastIndexOf("/");
    }
  }

  return { files, directories };
}

function packageName(specifier: string): string {
  const segments = specifier.split("/");
  return specifier.startsWith("@")
    ? segments.slice(0, 2).join("/")
    : segments[0];
}

/**
 * True when `specifier` names a package that is not installed on any
 * `node_modules` path `parent` resolves from, such as `debug`'s optional
 * `supports-color`. The runtime cannot load it either, so tracing has nothing
 * to package and nothing to warn about.
 */
export function isUninstalledPackage(
  specifier: string,
  parent: string,
): boolean {
  if (
    specifier.includes(NFT_WILDCARD) ||
    /^[.#/]/.test(specifier) ||
    path.isAbsolute(specifier)
  ) {
    return false;
  }
  const name = packageName(specifier);
  const lookup = createRequire(parent).resolve.paths(name);
  if (lookup === null) {
    return false;
  }
  return !lookup.some((directory) => existsSync(path.join(directory, name)));
}

function toPosixRelative(from: string, to: string): string {
  return path.relative(from, to).split(path.sep).join(path.posix.sep);
}

/**
 * Project-relative POSIX paths of every `package.json` from the entry's own
 * directory up to (and including) the project root. Only paths that stay inside
 * the project are returned; existence is not checked here, since the copy walk
 * simply skips a member that has no corresponding file.
 */
function packageJsonChain(
  projectRoot: string,
  absoluteEntry: string,
): string[] {
  const root = path.resolve(projectRoot);
  const chain: string[] = [];
  let directory = path.dirname(path.resolve(absoluteEntry));

  for (;;) {
    const relativeDir = path.relative(root, directory);
    if (relativeDir.startsWith("..") || path.isAbsolute(relativeDir)) {
      break;
    }
    const manifest = path.posix.join(
      relativeDir.split(path.sep).join(path.posix.sep),
      "package.json",
    );
    chain.push(manifest.replace(/^\.\//, ""));

    if (directory === root) {
      break;
    }
    const parent = path.dirname(directory);
    if (parent === directory) {
      break;
    }
    directory = parent;
  }

  return chain;
}

/**
 * Traces the runtime dependency closure of `entrypoint` with `@vercel/nft`.
 *
 * nft statically walks `require`/`import` (including `require("x")` where `x`
 * is a string literal, JSON imports, and `.node` native addons referenced with
 * a literal path) starting from the entry, and returns every file reachable
 * that way. This is exactly the set a self-contained compute needs — the whole
 * point of tracing instead of copying `node_modules` wholesale is that an
 * install typically carries far more than one entry actually loads.
 *
 * Scope: `base` is pinned to the project root and the returned set is filtered
 * to paths inside it. A dependency symlinked outside the project surfaces in
 * nft's list only as the in-project *link* path, never as an escaping `../`
 * target, so the caller's existing symlink-containment guard remains the sole
 * authority on whether that link is allowed — this function never widens it.
 *
 * Limitation, surfaced not hidden: nft cannot see a truly dynamic
 * `require(variable)` or a path built at runtime. Files reached only that way
 * are absent from the result. `warnings` carries nft's own notes about such
 * unresolved references so the caller can tell the customer which module to
 * make static or include explicitly.
 */
export async function traceProjectDependencies(
  projectRoot: string,
  entrypoint: string,
): Promise<TraceResult> {
  const absoluteEntry = path.resolve(projectRoot, entrypoint);

  const traced = await nodeFileTrace([absoluteEntry], {
    base: projectRoot,
    // Trace exactly what the entry loads. Production-only pruning of the
    // graph is deliberately NOT applied here: the customer's build already
    // decided what the entrypoint imports, and second-guessing it risks
    // dropping a legitimately-required module.
    processCwd: projectRoot,
    // Both flags match the option set Next's `collect-build-traces` and
    // Vercel's own Node builder pass, and both only ever WIDEN the closure.
    // `mixedModules` traces a file that mixes `require` and `import`.
    // `moduleSyncCatchall` is the load-bearing one: nft takes a package's
    // `module-sync` export branch when `nodeSupportsModuleSync ||
    // moduleSyncCatchall`, and `nodeSupportsModuleSync` reads the BUILDER's
    // Node major (>= 22), not the runtime's. Without the flag the same app
    // traces differently on a Node 20 builder (allowed by the supported engines range) than on
    // Node 22+, and it is the Node 22+ closure that matches how the deployed
    // runtime resolves — a build-host-dependent bundle that fails only once
    // deployed. With it, the branch is traced on every builder.
    mixedModules: true,
    moduleSyncCatchall: true,
    resolve: async (id, parent, job, cjsResolve) => {
      try {
        return await nftResolve(id, parent, job, cjsResolve);
      } catch (error) {
        if (isUninstalledPackage(id, parent)) {
          return [];
        }
        throw error;
      }
    },
    // `conditions` is deliberately absent: it defaults to ["node"], which is
    // what this compute actually runs as (ComputeRuntime is "NodeJs-<major>.x").
    // Vercel's Node builder overrides it ONLY to describe a different execution
    // runtime — ["edge-light", ...] for edge, ["bun"] for Bun — never to select
    // a customer-declared condition. Add a mapping here only alongside a real
    // non-Node runtime; tracing under a condition the runtime does not activate
    // would ship the wrong branch of every conditional export.
  });

  const files = new Set<string>();

  // The entry itself is always required, even in the degenerate case where nft
  // returns nothing (e.g. a zero-import server file).
  files.add(toPosixRelative(projectRoot, absoluteEntry));

  for (const relative of traced.fileList) {
    // nft yields base-relative POSIX paths already; normalize defensively and
    // drop anything that escapes the project root. An escaping entry can only
    // come from a symlink target, which the copy walk handles through its own
    // containment guard rather than by materializing the outside path here.
    const normalized = relative.split(path.sep).join(path.posix.sep);
    if (normalized.startsWith("../") || path.posix.isAbsolute(normalized)) {
      continue;
    }
    files.add(normalized);
  }

  // Always package every `package.json` from the entry's directory up to the
  // project root. nft omits them for a `.mjs`/`.cjs` entry (its module system
  // is fixed by extension, so the manifest is not needed to *resolve* it), but
  // the emitter reads the nearest manifest to decide the compute's module
  // system and to avoid overwriting the customer's real manifest with a
  // synthetic one. Dropping it would change `type`-governed `.js` resolution
  // and discard a manifest the app may read at runtime.
  for (const manifest of packageJsonChain(projectRoot, absoluteEntry)) {
    files.add(manifest);
  }

  const warnings: string[] = [];
  const parseFailures: string[] = [];
  for (const warning of traced.warnings) {
    const message =
      warning instanceof Error ? warning.message : String(warning);
    const parsed = PARSE_FAILURE.exec(message);
    if (parsed && SOURCE_FILE.test(parsed[1])) {
      parseFailures.push(parsed[1]);
    } else {
      warnings.push(message);
    }
  }
  if (parseFailures.length > 0) {
    throw parseFailureError(projectRoot, parseFailures);
  }

  return { files, warnings };
}
