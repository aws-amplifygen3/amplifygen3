import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * A package's build scripts (`src/scripts/*.ts`) may import other workspace
 * packages. Those imports resolve through the workspace's root node_modules
 * whether or not anything declares them, so an undeclared one works until the
 * install layout changes. Every such import must be declared: in the package
 * itself, or — for private build tooling that must not appear in a published
 * manifest — in the repository root.
 */
interface Manifest {
  name: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
}

const root = JSON.parse(readFileSync("package.json", "utf8")) as Manifest & {
  workspaces: string[];
};
const workspaces = new Map<string, { dir: string; manifest: Manifest }>();
for (const dir of root.workspaces) {
  const manifest = JSON.parse(
    readFileSync(join(dir, "package.json"), "utf8"),
  ) as Manifest;
  workspaces.set(manifest.name, { dir, manifest });
}

// Bare specifiers in static imports, `require()` and `import()`. The package
// name is the first segment (two for a scoped name); subpath imports resolve
// to the same package. Specifiers built at runtime are not visible here.
const IMPORT =
  /(?:from\s+|\brequire\(\s*|\bimport\(\s*)["']((?:@[^/"']+\/)?[^./"'][^/"']*)/g;

function declared(manifest: Manifest): Set<string> {
  return new Set([
    ...Object.keys(manifest.dependencies ?? {}),
    ...Object.keys(manifest.devDependencies ?? {}),
    ...Object.keys(manifest.peerDependencies ?? {}),
  ]);
}

describe("workspace dependencies", () => {
  it("declares every workspace package a build script imports", () => {
    const rootDeclared = declared(root);
    const offenders: string[] = [];
    for (const { dir, manifest } of workspaces.values()) {
      const scripts = join(dir, "src", "scripts");
      if (!existsSync(scripts)) continue;
      const own = declared(manifest);
      for (const entry of readdirSync(scripts, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const source = readFileSync(join(scripts, entry.name), "utf8");
        for (const [, name] of source.matchAll(IMPORT)) {
          if (!workspaces.has(name)) continue;
          if (own.has(name) || rootDeclared.has(name)) continue;
          offenders.push(
            `${dir}/src/scripts/${entry.name} imports undeclared ${name}`,
          );
        }
      }
    }
    expect(offenders, offenders.join("\n")).toEqual([]);
  });

  it("declares private workspace tooling at the root, not in published packages", () => {
    // A published manifest keeps its devDependencies, so a private package
    // (never on npm) must not be declared by a package that is.
    const offenders: string[] = [];
    for (const { dir, manifest } of workspaces.values()) {
      if ((manifest as { private?: boolean }).private) continue;
      for (const name of declared(manifest)) {
        const target = workspaces.get(name);
        if (target && (target.manifest as { private?: boolean }).private) {
          offenders.push(`${dir} declares private workspace package ${name}`);
        }
      }
    }
    expect(offenders, offenders.join("\n")).toEqual([]);
  });
});
