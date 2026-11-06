import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  SNAPSHOT_PATH,
  currentSnapshot,
  readSnapshot,
} from "../bundled-inputs.mjs";

type Snapshot = Record<string, { version: string; inputs: string[] }>;

/** Package names released by the pending changesets. */
function packagesWithChangesets(): Set<string> {
  const names = new Set<string>();
  for (const file of readdirSync(".changeset")) {
    if (!file.endsWith(".md") || file === "README.md") continue;
    const text = readFileSync(join(".changeset", file), "utf8");
    const frontmatter = text.split("---")[1] ?? "";
    for (const line of frontmatter.split("\n")) {
      const match = /^"?(@?[^"\s:]+)"?\s*:/.exec(line.trim());
      if (match) names.add(match[1]);
    }
  }
  return names;
}

/** Entries are lockfile paths, unique per copy, so a set difference is exact. */
function diff(before: string[], after: string[]): string[] {
  const b = new Set(before);
  const a = new Set(after);
  return [
    ...before.filter((x) => !a.has(x)).map((x) => `- ${x}`),
    ...after.filter((x) => !b.has(x)).map((x) => `+ ${x}`),
  ];
}

/**
 * A package that bundles its dependencies publishes different bytes when the
 * lockfile resolves them differently, so that change needs a changeset like a
 * source change. The snapshot records the inputs as of the last release.
 *
 * `npm run version` runs this after `changeset version` and before refreshing
 * the snapshot, with BUNDLED_INPUTS_RELEASING set: the changesets are consumed
 * by then, so a package whose version moved in that run stands in for its
 * changeset, and a bundler whose inputs moved because a vendored workspace
 * package was bumped, without being bumped itself, is the failure.
 */
describe("bundled inputs", () => {
  const releasing = process.env.BUNDLED_INPUTS_RELEASING === "1";
  const current = currentSnapshot() as Snapshot;
  const recorded = readSnapshot(SNAPSHOT_PATH) as Snapshot;
  const pending = packagesWithChangesets();

  it("detects the packages that vendor with @aws-amplifygen3/bundle-tools", () => {
    // Pinned so that a package gaining or losing its bundle step shows up here
    // as a deliberate edit rather than silently leaving the check.
    expect(Object.keys(current).sort()).toEqual([
      "@aws-amplifygen3/adapter-astro",
      "@aws-amplifygen3/adapter-nextjs",
      "@aws-amplifygen3/adapter-nodejs",
      "@aws-amplifygen3/adapter-sveltekit",
    ]);
  });

  it("snapshot covers exactly the bundling packages", () => {
    expect(Object.keys(recorded).sort()).toEqual(Object.keys(current).sort());
  });

  for (const [name, now] of Object.entries(current)) {
    it(`${name}: a lockfile change to bundled inputs carries a changeset`, () => {
      const was = recorded[name];
      if (releasing && was.version !== now.version) return;
      expect(
        was.version,
        `${name} is at ${now.version} but the snapshot was taken at ${was.version}; run: npm run bundled-inputs:update`,
      ).toBe(now.version);

      const changes = diff(was.inputs, now.inputs);
      if (changes.length === 0 || pending.has(name)) return;
      expect.fail(
        [
          `${name} vendors dependencies whose resolved versions changed since ${was.version}:`,
          ...changes.map((line) => `  ${line}`),
          `Add a changeset for ${name} (patch, e.g. "Bump bundled dependencies") with: npx changeset`,
        ].join("\n"),
      );
    });
  }
});
