import { readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import path from "node:path";
interface ManagedCompute {
  runtime: string;
  directory: string;
  entrypoint: string;
}

interface CustomerProvidedCompute {
  type: string;
  arn: string;
}

type Compute = ManagedCompute | CustomerProvidedCompute;

export interface FilepathViolation {
  filePath: string;
  reason: string;
}

export interface FilepathValidationResult {
  violations: FilepathViolation[];
  checkedPaths: number;
}

export interface ManifestPathFields {
  staticAssets?: string;
  compute?: Record<string, Compute>;
}

function findInternalPathViolation(candidate: string): string | null {
  if (typeof candidate !== "string" || candidate.length === 0) {
    return "path is empty";
  }
  if (candidate.includes("\0")) {
    return "path contains a null byte";
  }
  if (path.posix.isAbsolute(candidate) || path.win32.isAbsolute(candidate)) {
    return "path is absolute; only paths relative to the app output are allowed";
  }

  const segments = candidate.split(/[\\/]+/);
  let depth = 0;
  for (const segment of segments) {
    if (segment === "" || segment === ".") continue;
    depth += segment === ".." ? -1 : 1;
    if (depth < 0) {
      return "path escapes the app output directory via '..'";
    }
  }
  return null;
}

function isPathInside(rootDir: string, target: string): boolean {
  const relative = path.relative(rootDir, target);
  return (
    relative === "" ||
    (!relative.startsWith("..") && !path.isAbsolute(relative))
  );
}

/**
 * Copy-site containment guard for files pulled out of `.next`.
 *
 * The Stage-0 source scan deliberately does NOT descend into `.next` directory
 * symlinks (Turbopack emits content-hashed dir symlinks to hoisted packages;
 * `compute-generator.copyDir` skips them, so flagging them would be a false
 * positive). But several build stages copy individual `.next`-derived file paths
 * with `fs.copyFile`, which DEREFERENCES symlinks — a static/prerender/NFT/
 * middleware output that lives under such a symlink, or a `..` escape written
 * into a manifest/trace, would be inlined into `.amplify` from outside the repo.
 *
 * Every dereferencing copy of a `.next`-derived path must call this on the
 * resolved source before copying. Throws if the real path escapes `repoRoot`.
 * Files at `<repoRoot>/node_modules` (outside the app dir but inside the repo)
 * stay allowed; only genuinely external targets are rejected. `label` names the
 * copy site in the error so the failure points at the right stage.
 */
export function assertRealPathInsideRoot(
  repoRoot: string,
  srcFile: string,
  label: string,
): void {
  // Fail CLOSED if the boundary itself cannot be resolved. repoRoot is the same
  // for every call in a build, so silently returning here would disable the
  // guard for the whole build, not just one file — unacceptable for a security
  // control. A missing/unresolvable repo root is a hard error.
  let realRoot: string;
  try {
    realRoot = realpathSync(repoRoot);
  } catch (e) {
    throw new Error(
      `[nextjs] cannot resolve repo root "${repoRoot}" for copy-site containment check: ${e instanceof Error ? e.message : String(e)}`,
    );
  }

  // An unresolvable SOURCE (dangling symlink, ELOOP, race) cannot be copied
  // either — fs.copyFile would fail on it — so returning here does not open the
  // boundary for any other file. Let the caller's own existence check decide.
  let realSrc: string;
  try {
    realSrc = realpathSync(srcFile);
  } catch {
    return;
  }
  if (!isPathInside(realRoot, realSrc)) {
    throw new Error(
      `[nextjs] refusing to copy ${label} that resolves outside the repo: ` +
        `"${srcFile}" resolves to "${realSrc}", outside the repo root "${realRoot}". ` +
        `A .next symlink or manifest/trace entry points at an external file.`,
    );
  }
}

export function validateManifestFilepaths(
  manifest: ManifestPathFields,
): FilepathViolation[] {
  const violations: FilepathViolation[] = [];

  const check = (label: string, value: unknown): void => {
    if (typeof value !== "string") return;
    const reason = findInternalPathViolation(value);
    if (reason) {
      violations.push({ filePath: `${label}: ${value}`, reason });
    }
  };

  check("staticAssets", manifest.staticAssets);

  for (const [name, compute] of Object.entries(manifest.compute ?? {})) {
    if ("directory" in compute) {
      check(
        `compute.${name}.directory`,
        (compute as { directory: string }).directory,
      );
    }
    if ("entrypoint" in compute) {
      check(
        `compute.${name}.entrypoint`,
        (compute as { entrypoint: string }).entrypoint,
      );
    }
  }

  return violations;
}

/**
 * Walks `scanDir` recursively and flags every symlink whose resolved target
 * falls outside `containmentRoot`. `scanDir` is where the walk starts;
 * `containmentRoot` is the boundary each symlink target must stay within, and
 * `reasonSuffix` describes that boundary in violation messages.
 *
 * Reported paths are relative to `scanDir` so messages stay readable
 * regardless of which boundary the target is compared against.
 *
 * A symlink to an in-boundary directory passes its own target check, but a
 * copy that dereferences directory symlinks inlines the whole subtree —
 * including any symlink nested inside that escapes the boundary. So when
 * `followDirectorySymlinks` is set we still descend into a symlink that
 * resolves to a directory, matching what that copy actually reads. When it is
 * unset (`compute-generator.copyDir` recreates directory symlinks rather than
 * following them), they are neither followed nor flagged here — nothing is read
 * through them, and the copy site enforces their containment. File symlinks are
 * still dereferenced by that copy, so escaping/broken ones are flagged
 * regardless.
 *
 * `realpathSync` fully resolves each path. Two sets guard the descent, keyed on
 * the resolved directory: `onPath` holds the directories on the current descent
 * stack, and `visited` holds every directory already fully walked. A symlink
 * whose resolved target is on `onPath` is a directory cycle — a dereferencing
 * copy (`fs.cp({ dereference: true })`) would recurse into it forever and throw
 * ELOOP — so it is flagged rather than followed. A target that is merely in
 * `visited` (a shared directory reached by a second link, not an ancestor) is
 * safe to skip re-walking and is not a cycle.
 */
function scanTreeForEscapingSymlinks(
  scanDir: string,
  containmentRoot: string,
  reasonSuffix: string,
  followDirectorySymlinks: boolean,
): FilepathValidationResult {
  const violations: FilepathViolation[] = [];
  let checkedPaths = 0;
  const visited = new Set<string>();
  const onPath = new Set<string>();

  function walk(currentDir: string): void {
    let realDir: string;
    try {
      realDir = realpathSync(currentDir);
    } catch {
      return;
    }
    if (visited.has(realDir)) return;
    visited.add(realDir);
    onPath.add(realDir);

    try {
      let entries;
      try {
        entries = readdirSync(currentDir, { withFileTypes: true });
      } catch {
        return;
      }

      for (const entry of entries) {
        const fullPath = path.join(currentDir, entry.name);
        checkedPaths++;

        if (entry.isSymbolicLink()) {
          const relativePath = path.relative(scanDir, fullPath);
          let realTarget: string;
          try {
            realTarget = realpathSync(fullPath);
          } catch {
            violations.push({
              filePath: relativePath,
              reason: "broken symlink; target cannot be resolved",
            });
            continue;
          }
          const targetIsDirectory = isResolvedDirectory(realTarget);
          if (targetIsDirectory && !followDirectorySymlinks) {
            // Nothing is read through it (the copy recreates the link rather
            // than following it), so it cannot exfiltrate data even if it
            // escapes or cycles. The copy site enforces containment.
            continue;
          }
          if (!isPathInside(containmentRoot, realTarget)) {
            violations.push({
              filePath: relativePath,
              reason: `symlink resolves outside ${reasonSuffix} (target: ${realTarget})`,
            });
            continue;
          }
          if (targetIsDirectory) {
            if (onPath.has(realTarget)) {
              violations.push({
                filePath: relativePath,
                reason: `symlink forms a directory cycle (target: ${realTarget}); a dereferencing copy would not terminate`,
              });
              continue;
            }
            walk(fullPath);
          }
        } else if (entry.isDirectory()) {
          walk(fullPath);
        }
      }
    } finally {
      onPath.delete(realDir);
    }
  }

  walk(scanDir);
  return { violations, checkedPaths };
}

function isResolvedDirectory(resolvedPath: string): boolean {
  try {
    return statSync(resolvedPath).isDirectory();
  } catch {
    return false;
  }
}

export function scanForExternalSymlinks(
  outputDir: string,
): FilepathValidationResult {
  let realRoot: string;
  try {
    realRoot = realpathSync(outputDir);
  } catch {
    return {
      violations: [
        {
          filePath: outputDir,
          reason: "output directory does not exist or is not accessible",
        },
      ],
      checkedPaths: 0,
    };
  }

  return scanTreeForEscapingSymlinks(
    realRoot,
    realRoot,
    "the app output directory",
    true,
  );
}

export interface SourceDirSpec {
  dir: string;
  /**
   * Whether the copy that consumes this directory dereferences directory
   * symlinks (as `fs.cp({ dereference: true })` does for `public/`). When
   * false, the copy skips directory symlinks (as `compute-generator.copyDir`
   * does for `.next`), so escaping/cyclic directory symlinks are harmless and
   * must not be flagged. Defaults to true.
   */
  followDirectorySymlinks?: boolean;
}

/**
 * Scans source directories (e.g. `public/`, the framework build output) for
 * symlinks whose targets escape the project root, BEFORE those files are
 * copied into the deployment bundle.
 *
 * This closes a gap left by output-only scanning on adapters that copy with
 * `fs.copyFile` / `copyFileSync`, which dereference symlinks — the link is
 * followed and the target's contents are written into the bundle as a plain
 * file, so no symlink survives for `scanForExternalSymlinks` to catch even
 * though data outside the project was exfiltrated. Adapters copying with
 * `fs-extra` (symlink-preserving) are already covered by the output scan and
 * do not need this.
 *
 * `sourceDirs` entries that do not exist are skipped silently — callers pass
 * the full set of candidate directories and not all apply to every project (an
 * app may have no `public/`, for instance). An entry may be a plain path
 * (directory symlinks are followed, matching a dereferencing copy) or a
 * `SourceDirSpec` opting out of that when the consuming copy skips directory
 * symlinks (e.g. `.next`, copied by `compute-generator.copyDir`).
 *
 * A source directory whose own path resolves outside the project root (e.g.
 * `public/` is itself a symlink to an external directory) is rejected up front.
 * Resolving it and walking its tree would treat the external location as
 * in-repo and only flag symlinks *nested* inside it, while the dereferencing
 * copy inlines the whole external subtree — so the top-level escape must be a
 * violation on its own.
 */
export function scanSourceForExternalSymlinks(
  projectRoot: string,
  sourceDirs: Array<string | SourceDirSpec>,
): FilepathValidationResult {
  let realProjectRoot: string;
  try {
    realProjectRoot = realpathSync(projectRoot);
  } catch {
    return {
      violations: [
        {
          filePath: projectRoot,
          reason: "project root does not exist or is not accessible",
        },
      ],
      checkedPaths: 0,
    };
  }

  const violations: FilepathViolation[] = [];
  let checkedPaths = 0;

  for (const entry of sourceDirs) {
    const sourceDir = typeof entry === "string" ? entry : entry.dir;
    const followDirectorySymlinks =
      typeof entry === "string"
        ? true
        : (entry.followDirectorySymlinks ?? true);

    let realSourceDir: string;
    try {
      realSourceDir = realpathSync(sourceDir);
    } catch {
      continue;
    }

    if (!isPathInside(realProjectRoot, realSourceDir)) {
      violations.push({
        filePath: path.relative(projectRoot, sourceDir) || sourceDir,
        reason: `source directory resolves outside the project root (target: ${realSourceDir})`,
      });
      checkedPaths++;
      continue;
    }

    const result = scanTreeForEscapingSymlinks(
      realSourceDir,
      realProjectRoot,
      "the project root",
      followDirectorySymlinks,
    );
    violations.push(...result.violations);
    checkedPaths += result.checkedPaths;
  }

  return { violations, checkedPaths };
}

export function validateFilepaths(
  outputDir: string,
  manifest?: ManifestPathFields,
): FilepathValidationResult {
  const symlinkResult = scanForExternalSymlinks(outputDir);
  const manifestViolations = manifest
    ? validateManifestFilepaths(manifest)
    : [];
  return {
    violations: [...manifestViolations, ...symlinkResult.violations],
    checkedPaths: symlinkResult.checkedPaths,
  };
}

export function formatFilepathViolations(
  violations: FilepathViolation[],
): string {
  if (violations.length === 0) return "";

  const lines: string[] = [
    "",
    `FILEPATH VALIDATION FAILED: Found ${violations.length} path(s) that reference locations outside the app:`,
    "",
  ];

  for (const violation of violations) {
    lines.push(`  ${violation.filePath}`);
    lines.push(`    ${violation.reason}`);
  }

  lines.push("");
  lines.push(
    "  All filepaths in the deployment output must resolve to locations inside the app.",
  );
  lines.push(
    "  Remove absolute paths, '..' traversal, and symlinks that point outside the project.",
  );
  lines.push("");

  return lines.join("\n");
}

export function assertValidFilepaths(
  result: FilepathValidationResult,
  logPrefix: string,
  outputDir?: string,
): void {
  if (result.violations.length > 0) {
    if (outputDir) {
      rmSync(outputDir, { recursive: true, force: true });
    }
    throw new Error(
      `${logPrefix} ${formatFilepathViolations(result.violations)}`,
    );
  }
}
