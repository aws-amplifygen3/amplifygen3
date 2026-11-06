import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Reads a file the build placed at the root of a compute bundle.
 *
 * Deliberately independent of any single anchor: measured on a deployment,
 * `LAMBDA_TASK_ROOT` is unset in this runtime, so a lookup that trusted it (or only
 * `cwd`) found nothing. The module's own location cannot be wrong, so the search
 * walks up from it as well — the runtime is bundled a few levels deep and the exact
 * depth varies with the bundler's chunking.
 *
 * A miss returns null: the callers treat an absent file as "this build did not ship
 * that feature", which is a normal state, not an error.
 */
export async function readBundleFile(filename: string): Promise<string | null> {
  for (const root of bundleRoots()) {
    try {
      return await readFile(join(root, filename), "utf-8");
    } catch {
      // Try the next root.
    }
  }
  return null;
}

/**
 * Directories a bundled file may live in, most authoritative first: the Lambda task
 * root when set, the working directory, then each ancestor of this module.
 */
export function bundleRoots(): string[] {
  const roots: string[] = [];
  const taskRoot = process.env.LAMBDA_TASK_ROOT;
  if (typeof taskRoot === "string" && taskRoot !== "") roots.push(taskRoot);
  roots.push(process.cwd());

  let dir = dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 5; depth++) {
    roots.push(dir);
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return [...new Set(roots)];
}
