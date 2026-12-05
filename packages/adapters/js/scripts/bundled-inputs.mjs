#!/usr/bin/env node
/**
 * Bundled inputs: the dependency versions a package vendors into its published
 * tarball. A package whose build bundles its dependencies with
 * `@aws-amplifygen3/bundle-tools` (see `isBundlingPackage`) ships different bytes whenever `package-lock.json`
 * resolves one of them differently, even though nothing under `packages/` changed.
 * Such a change is a release and needs a changeset like any other.
 *
 * `scripts/repo-checks/bundled-inputs.json` is the snapshot taken at the last
 * release. `npm run check` compares the lockfile against it (see
 * `scripts/repo-checks/bundled-inputs.test.ts`); `npm run version` refreshes
 * it together with the version bump.
 *
 *   node scripts/bundled-inputs.mjs            print the current inputs
 *   node scripts/bundled-inputs.mjs --update   rewrite the snapshot
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const SNAPSHOT_PATH = join(
  repoRoot,
  "scripts/repo-checks/bundled-inputs.json",
);

const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));

/**
 * The vendoring in this repo is done by `@aws-amplifygen3/bundle-tools`, so a package
 * bundles when one of its build scripts (`src/scripts/*.ts`) imports it. The
 * tool is private root tooling and never declared in a published manifest,
 * which is why the signal is the import and not a dependency field.
 */
export function isBundlingPackage(workspaceDir, root = repoRoot) {
  const scriptsDir = join(root, workspaceDir, "src", "scripts");
  if (!existsSync(scriptsDir)) return false;
  return readdirSync(scriptsDir).some(
    (file) =>
      /\.[cm]?[jt]s$/.test(file) &&
      /["']@aws-amplifygen3\/bundle-tools["']/.test(
        readFileSync(join(scriptsDir, file), "utf8"),
      ),
  );
}

/** Workspace directories in root package.json order. */
export function workspaceDirs(root = repoRoot) {
  const workspaces = readJson(join(root, "package.json")).workspaces ?? [];
  return workspaces.flatMap((pattern) => {
    if (!pattern.endsWith("/*")) return [pattern];
    const parent = pattern.slice(0, -2);
    return readdirSync(join(root, parent), { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => `${parent}/${e.name}`);
  });
}

/**
 * Resolves `dep` as npm would for the package installed at `fromPath`
 * (a key of the lockfile's `packages` map): nearest `node_modules` first,
 * then each parent. Returns the lockfile key or undefined.
 */
function resolveDep(packages, fromPath, dep) {
  let base = fromPath;
  for (;;) {
    const key = base ? `${base}/node_modules/${dep}` : `node_modules/${dep}`;
    if (packages[key]) return key;
    if (!base) return undefined;
    const idx = base.lastIndexOf("/node_modules/");
    base = idx === -1 ? "" : base.slice(0, idx);
  }
}

/**
 * The vendored closure of one workspace package, as the bundler copies it: its
 * `dependencies` and `optionalDependencies`, plus workspace packages named in
 * `devDependencies` (vendored source, as the sveltekit adapter does with the
 * server runtime) and the packages named in `amplifyVendoredDependencies`
 * (registry packages vendored from devDependencies so the consumer does not
 * install them again), followed transitively through both dependency kinds. An
 * optional dependency the lockfile did not install (another platform's
 * binary) is skipped, as npm skipped it. Workspace links resolve to their
 * `packages/<x>` entry.
 *
 * Returns sorted `<lockfile key>@<version>` strings. The key is the install
 * path, so two vendored copies of one package stay two entries and a copy
 * moving between nesting levels is a change, as it is in the tarball.
 */
export function bundledInputs(lock, workspaceDir, root = repoRoot) {
  const packages = lock.packages;
  const manifest = readJson(join(root, workspaceDir, "package.json"));
  const seen = new Set();
  const queue = [];

  const enqueue = (fromPath, dep, { optional = false } = {}) => {
    let key = resolveDep(packages, fromPath, dep);
    if (!key) {
      if (optional) return;
      throw new Error(
        `${workspaceDir}: cannot resolve ${dep} from ${fromPath || "<root>"}`,
      );
    }
    if (packages[key].link) key = packages[key].resolved;
    if (seen.has(key)) return;
    seen.add(key);
    queue.push(key);
  };
  const enqueueDeps = (fromPath, entry) => {
    for (const dep of Object.keys(entry.dependencies ?? {}))
      enqueue(fromPath, dep);
    for (const dep of Object.keys(entry.optionalDependencies ?? {}))
      enqueue(fromPath, dep, { optional: true });
  };

  enqueueDeps(workspaceDir, manifest);
  for (const dep of manifest.amplifyVendoredDependencies ?? []) {
    enqueue(workspaceDir, dep);
  }
  for (const dep of Object.keys(manifest.devDependencies ?? {})) {
    const key = resolveDep(packages, workspaceDir, dep);
    if (key && packages[key].link) enqueue(workspaceDir, dep);
  }
  while (queue.length) {
    const key = queue.shift();
    enqueueDeps(key, packages[key]);
  }

  return [...seen]
    .map((key) => {
      const version =
        packages[key].version ??
        readJson(join(root, key, "package.json")).version;
      return `${key}@${version}`;
    })
    .sort();
}

/** Snapshot shape: `{ [packageName]: { version, inputs } }` for bundling packages. */
export function currentSnapshot(root = repoRoot) {
  const lock = readJson(join(root, "package-lock.json"));
  const snapshot = {};
  for (const dir of workspaceDirs(root)) {
    const manifest = readJson(join(root, dir, "package.json"));
    if (manifest.private || !isBundlingPackage(dir, root)) continue;
    snapshot[manifest.name] = {
      version: manifest.version,
      inputs: bundledInputs(lock, dir, root),
    };
  }
  if (Object.keys(snapshot).length === 0) {
    throw new Error(
      "no bundling package found: nothing under packages/*/src/scripts imports @aws-amplifygen3/bundle-tools",
    );
  }
  return snapshot;
}

export function readSnapshot(path = SNAPSHOT_PATH) {
  return readJson(path);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const snapshot = currentSnapshot();
  if (process.argv.includes("--update")) {
    writeFileSync(SNAPSHOT_PATH, JSON.stringify(snapshot, null, 2) + "\n");
    console.log(`wrote ${SNAPSHOT_PATH}`);
  } else {
    console.log(JSON.stringify(snapshot, null, 2));
  }
}
