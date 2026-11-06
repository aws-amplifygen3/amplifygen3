import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export type PackageManager = "npm" | "pnpm" | "yarn" | "bun";

// Lockfile precedence within a single directory (first match wins):
// pnpm-lock.yaml → yarn.lock → bun.lockb / bun.lock → package-lock.json
const LOCKFILE_MAP: ReadonlyArray<readonly [string, PackageManager]> = [
  ["pnpm-lock.yaml", "pnpm"],
  ["yarn.lock", "yarn"],
  ["bun.lockb", "bun"],
  ["bun.lock", "bun"],
  ["package-lock.json", "npm"],
] as const;

/**
 * Detect the package manager for a project by walking from `projectRoot` up
 * through each parent directory to the filesystem root. Returns on the first
 * directory containing any recognized lockfile (nearest-directory-wins).
 *
 * The walk-up handles workspaces where the lockfile lives at the repo root
 * while the project sits in e.g. `apps/<name>/`.
 *
 * Stop condition: the filesystem root (when `dirname(dir) === dir`).
 * Returns `"npm"` when no lockfile is found anywhere.
 *
 * Note: the caller always runs the build script with `cwd` = projectRoot,
 * even when the lockfile was found in an ancestor directory.
 */
export function detectPackageManager(projectRoot: string): PackageManager {
  let dir = resolve(projectRoot);

  for (;;) {
    for (const [lockfile, manager] of LOCKFILE_MAP) {
      if (existsSync(join(dir, lockfile))) {
        return manager;
      }
    }

    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  return "npm";
}

/**
 * Returns the argv tail for running the project's `build` script under the
 * given package manager. Currently all four use `["run", "build"]`; this
 * indirection exists so a future tool with different argv has one place to
 * change.
 */
export function runScriptArgs(_manager: PackageManager): readonly string[] {
  return ["run", "build"];
}
