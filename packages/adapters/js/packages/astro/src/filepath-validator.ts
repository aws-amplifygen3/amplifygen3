import { readdirSync, realpathSync, rmSync } from "node:fs";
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
 */
function scanTreeForEscapingSymlinks(
  scanDir: string,
  containmentRoot: string,
  reasonSuffix: string,
): FilepathValidationResult {
  const violations: FilepathViolation[] = [];
  let checkedPaths = 0;

  function walk(currentDir: string): void {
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
        if (!isPathInside(containmentRoot, realTarget)) {
          violations.push({
            filePath: relativePath,
            reason: `symlink resolves outside ${reasonSuffix} (target: ${realTarget})`,
          });
        }
      } else if (entry.isDirectory()) {
        walk(fullPath);
      }
    }
  }

  walk(scanDir);
  return { violations, checkedPaths };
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
  );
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
 * `sourceDirs` that do not exist are skipped silently — callers pass the full
 * set of candidate directories and not all apply to every project (an app may
 * have no `public/`, for instance).
 */
export function scanSourceForExternalSymlinks(
  projectRoot: string,
  sourceDirs: string[],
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

  for (const sourceDir of sourceDirs) {
    let realSourceDir: string;
    try {
      realSourceDir = realpathSync(sourceDir);
    } catch {
      continue;
    }

    const result = scanTreeForEscapingSymlinks(
      realSourceDir,
      realProjectRoot,
      "the project root",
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
