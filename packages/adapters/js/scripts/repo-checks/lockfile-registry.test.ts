import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * Every tarball in the lockfile must come from the public npm registry. The
 * internal build installs from a local registry, and an `npm install` run
 * while it is active records that registry's URL for any entry it adds or
 * re-resolves. Such a lockfile installs here and nowhere else: the exported
 * repository's CI fails on `npm ci` before it tests anything.
 */
const PUBLIC_REGISTRY = "https://registry.npmjs.org/";

interface LockEntry {
  resolved?: string;
  dependencies?: Record<string, LockEntry>;
}
interface Lockfile {
  packages?: Record<string, LockEntry>;
  dependencies?: Record<string, LockEntry>;
}

function resolvedUrls(lock: Lockfile): Map<string, string[]> {
  const byUrl = new Map<string, string[]>();
  // Workspace links resolve to a relative path (`packages/astro`), not a URL.
  const add = (where: string, url: string | undefined) => {
    if (url && /^[a-z][a-z0-9+.-]*:/i.test(url))
      byUrl.set(url, [...(byUrl.get(url) ?? []), where]);
  };
  for (const [path, entry] of Object.entries(lock.packages ?? {})) {
    add(`packages[${path}]`, entry.resolved);
  }
  const walk = (deps: Record<string, LockEntry>, prefix: string) => {
    for (const [name, entry] of Object.entries(deps)) {
      add(`${prefix}${name}`, entry.resolved);
      if (entry.dependencies) walk(entry.dependencies, `${prefix}${name} > `);
    }
  };
  walk(lock.dependencies ?? {}, "dependencies: ");
  return byUrl;
}

describe("package-lock.json", () => {
  const lock = JSON.parse(
    readFileSync("package-lock.json", "utf8"),
  ) as Lockfile;

  it("resolves every tarball from the public npm registry", () => {
    const offenders = [...resolvedUrls(lock)]
      .filter(([url]) => !url.startsWith(PUBLIC_REGISTRY))
      .map(([url, where]) => `${url}  (${where.join(", ")})`);
    expect(
      offenders,
      `lockfile entries resolved outside ${PUBLIC_REGISTRY}; re-resolve them with the public registry:\n  ${offenders.join("\n  ")}`,
    ).toEqual([]);
  });
});
