// Builds every workspace package in dependency order.
//
// `npm run build --workspaces` runs in the order of the `workspaces` array and
// ignores dependency edges (verified with npm 10), so a package could build
// before one it imports. This script derives the order from each package's
// declared dependencies plus the workspace imports in its build scripts
// (`src/scripts/*.ts`), which are devDependencies of the repository root and
// therefore not visible in the package's own manifest.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = JSON.parse(readFileSync("package.json", "utf8"));
export const packages = new Map(); // name -> { dir, manifest, deps: Set<name> }

for (const dir of root.workspaces) {
  const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  packages.set(manifest.name, { dir, manifest, deps: new Set() });
}

// Bare specifiers in static imports, `require()` and `import()`. The package
// name is the first segment (two for a scoped name); subpath imports resolve
// to the same package. Specifiers built at runtime are not visible here.
const IMPORT =
  /(?:from\s+|\brequire\(\s*|\bimport\(\s*)["']((?:@[^/"']+\/)?[^./"'][^/"']*)/g;
for (const pkg of packages.values()) {
  const declared = [
    ...Object.keys(pkg.manifest.dependencies ?? {}),
    ...Object.keys(pkg.manifest.devDependencies ?? {}),
    ...Object.keys(pkg.manifest.peerDependencies ?? {}),
  ];
  for (const name of declared) if (packages.has(name)) pkg.deps.add(name);
  const scripts = join(pkg.dir, "src", "scripts");
  if (existsSync(scripts)) {
    for (const entry of readdirSync(scripts, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const source = readFileSync(join(scripts, entry.name), "utf8");
      for (const [, name] of source.matchAll(IMPORT)) {
        if (packages.has(name)) pkg.deps.add(name);
      }
    }
  }
}

export function buildOrder() {
  const order = [];
  const state = new Map(); // name -> "visiting" | "done"
  const visit = (name, path) => {
    if (state.get(name) === "done") return;
    if (state.get(name) === "visiting") {
      throw new Error(`dependency cycle: ${[...path, name].join(" -> ")}`);
    }
    state.set(name, "visiting");
    for (const dep of packages.get(name).deps) visit(dep, [...path, name]);
    state.set(name, "done");
    order.push(name);
  };
  for (const name of packages.keys()) visit(name, []);
  return order;
}

// Run when executed directly (`node scripts/build-workspaces.mjs`), not when
// imported for its `buildOrder` export. Compare real filesystem paths: the URL
// pathname is percent-encoded and carries a leading slash on Windows, so a
// raw string comparison against argv[1] would silently skip the build.
const invokedDirectly =
  process.argv[1] !== undefined &&
  realpathSync(process.argv[1]) ===
    realpathSync(fileURLToPath(import.meta.url));

// Invoke npm through the current Node binary rather than by name: on Windows
// the executable is `npm.cmd`, and Node refuses to spawn `.cmd` files without
// a shell. npm exports its own entry point as `npm_execpath` for every script
// it runs; when run outside npm, fall back to the platform's executable.
export const npm = process.env.npm_execpath
  ? { command: process.execPath, prefix: [process.env.npm_execpath] }
  : { command: process.platform === "win32" ? "npm.cmd" : "npm", prefix: [] };

if (invokedDirectly) {
  for (const name of buildOrder()) {
    const { dir, manifest } = packages.get(name);
    if (!manifest.scripts?.build) continue;
    console.log(`\n> ${name} build (${dir})`);
    execFileSync(npm.command, [...npm.prefix, "run", "build"], {
      cwd: dir,
      stdio: "inherit",
    });
  }
}
