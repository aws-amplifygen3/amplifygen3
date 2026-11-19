import esbuild from "esbuild";
import path from "path";
import fs from "fs";
import { builtinModules } from "module";
import { fileURLToPath } from "url";
import { spawnSync } from "child_process";
import {
  isPlatformBinaryPackage,
  publishedFileFilter,
  readPackageJson,
  resolvePackage,
  verifyOutsideWorkspace,
  type PackageJson,
} from "@aws-amplifygen3/bundle-tools";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const packageDir = path.resolve(__dirname, "..", "..");
const monorepoRoot = path.resolve(packageDir, "..", "..");
const bundleOutputDir = path.join(packageDir, "dist", "bundle");
const bundleEntry = path.join(bundleOutputDir, "adapter.mjs");
const cliEntry = path.join(bundleOutputDir, "cli.mjs");
const bundleNodeModules = path.join(bundleOutputDir, "node_modules");
const searchRoots = [packageDir, monorepoRoot];

/**
 * Packages left external to esbuild but vendored whole into the bundle's own
 * `node_modules` (via `copyPackages`), so they resolve at runtime without esbuild
 * having to statically link them.
 *
 * `@mapbox/node-pre-gyp` is pulled in by `@vercel/nft`, which requires it at the
 * top of `analyze.js` as a native-binary *locator* — nft needs it present to
 * recognize `.node` references while tracing. Its CLI, however, does a dynamic
 * `require('./' + command)` and ships an `.html` asset, neither of which esbuild
 * can bundle. Vendoring the real package sidesteps that while keeping the locator
 * surface nft actually uses available at runtime.
 */
const VENDORED_EXTERNAL_PACKAGES = ["@mapbox/node-pre-gyp"];

/**
 * Optional dependencies that a bundled package `require()`s only on a code path
 * this adapter never takes, and which are not installed. `@mapbox/node-pre-gyp`
 * references `aws-sdk`, `mock-aws-s3`, and `nock` from its S3-publish and mock
 * helpers — machinery used when *building* a native module, never when merely
 * tracing files. They are marked external so esbuild does not fail resolving
 * them at bundle time, and excluded from the unsatisfied-import check below
 * because their absence is expected: the require sites are guarded / unreached
 * at runtime.
 */
const OPTIONAL_ABSENT_PACKAGES = ["aws-sdk", "mock-aws-s3", "nock"];

const EXTERNAL_PACKAGES = [
  "esbuild",
  ...VENDORED_EXTERNAL_PACKAGES,
  ...OPTIONAL_ABSENT_PACKAGES,
];

/** Source templates the bundled code reads from disk when emitting a compute. */
const RUNTIME_FILES = ["launcher-entry.ts"];

const NODE_BUILTINS = new Set(builtinModules);

fs.rmSync(bundleOutputDir, { recursive: true, force: true });

const build = esbuild.buildSync({
  entryPoints: [path.join(packageDir, "dist", "adapter.js")],
  bundle: true,
  platform: "node",
  target: "node20",
  format: "esm",
  outfile: bundleEntry,
  external: EXTERNAL_PACKAGES,
  loader: { ".node": "copy" },
  metafile: true,
  define: {
    __filename: "import.meta.filename",
    __dirname: "import.meta.dirname",
  },
  banner: {
    js: `import { createRequire as __bundleCreateRequire } from 'module'; const require = __bundleCreateRequire(import.meta.url);`,
  },
});

// Must sit beside adapter.mjs: import.meta.dirname resolves the runtime
// templates and vendored node_modules relative to it. esbuild hoists the
// inherited shebang above the banner, so chmod alone makes this executable.
const cliBuild = esbuild.buildSync({
  entryPoints: [path.join(packageDir, "dist", "cli.js")],
  bundle: true,
  platform: "node",
  target: "node20",
  format: "esm",
  outfile: cliEntry,
  external: EXTERNAL_PACKAGES,
  // jsonc-parser's "main" is a UMD wrapper that receives require as a factory
  // parameter, so esbuild cannot link its relative requires and defers them to
  // runtime, where they resolve against dist/bundle and fail. Its ESM entry
  // uses static imports that inline. Aliased rather than set via mainFields so
  // every other package still resolves exactly as it does in adapter.mjs.
  alias: { "jsonc-parser": "jsonc-parser/lib/esm/main.js" },
  loader: { ".node": "copy" },
  metafile: true,
  define: {
    __filename: "import.meta.filename",
    __dirname: "import.meta.dirname",
  },
  banner: {
    js: `import { createRequire as __bundleCreateRequire } from 'module'; const require = __bundleCreateRequire(import.meta.url);`,
  },
});
fs.chmodSync(cliEntry, 0o755);

function dependencyNames(manifest: PackageJson | null): string[] {
  if (manifest === null) {
    return [];
  }
  return [
    ...Object.keys(manifest.dependencies ?? {}),
    ...Object.keys(manifest.optionalDependencies ?? {}),
  ];
}

/**
 * Copies each package and its transitive dependencies into the bundle so the
 * published payload resolves them from its own `node_modules` rather than from
 * a root-hoisted install that only exists in this workspace. An optional
 * dependency that is not installed for this platform is genuinely absent, so it
 * is skipped rather than treated as an error.
 */
function copyPackages(names: readonly string[]): Set<string> {
  const copied = new Set<string>();
  const queue = [...names];

  while (queue.length > 0) {
    const name = queue.shift();
    if (name === undefined || copied.has(name)) {
      continue;
    }
    // Declared dependencies with platform-specific binaries come from the
    // consumer's install, never from the bundle.
    if (isPlatformBinaryPackage(name)) {
      continue;
    }
    const source = resolvePackage(name, searchRoots);
    if (source === null) {
      continue;
    }
    copied.add(name);
    fs.cpSync(source, path.join(bundleNodeModules, name), {
      filter: publishedFileFilter(source, searchRoots, isPlatformBinaryPackage),
      recursive: true,
      dereference: true,
    });
    queue.push(...dependencyNames(readPackageJson(source)));
  }

  return copied;
}

const bundleRuntimeDir = path.join(bundleOutputDir, "runtime");
const rootExportRuntimeDir = path.join(packageDir, "dist", "runtime");

// Neither copy is redundant: each serves a different caller directory, and only
// the bundle one is exercised in this workspace. From dist/index.js the search
// falls through to ../src/runtime, which the published tarball excludes, so
// dropping the root-export copy breaks packageServer() at deploy time with
// nothing here failing first.
for (const dir of [bundleRuntimeDir, rootExportRuntimeDir]) {
  fs.mkdirSync(dir, { recursive: true });
}

for (const filename of RUNTIME_FILES) {
  const source = path.join(packageDir, "src", "runtime", filename);
  if (!fs.existsSync(source)) {
    throw new Error(`Required runtime file not found: ${source}`);
  }
  for (const dir of [bundleRuntimeDir, rootExportRuntimeDir]) {
    fs.copyFileSync(source, path.join(dir, filename));
  }
}

const bundleSource = fs.readFileSync(bundleEntry, "utf8");

const SIDECAR_REFERENCE = /\$\{import\.meta\.dirname\}\/([\w.-]+)/g;
const sidecarNames = new Set(
  [...bundleSource.matchAll(SIDECAR_REFERENCE)].map((match) => match[1]),
);

const bundledModuleDirs = new Set(
  Object.keys(build.metafile.inputs).map((input) =>
    path.dirname(path.resolve(input)),
  ),
);

function findSidecar(name: string): string {
  for (const dir of bundledModuleDirs) {
    const candidate = path.join(dir, name);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    `Bundle reads "${name}" from its own directory at runtime, but no bundled module ships it. Searched ${bundledModuleDirs.size} bundled module directories.`,
  );
}

for (const name of sidecarNames) {
  fs.copyFileSync(findSidecar(name), path.join(bundleOutputDir, name));
}

// Not redundant with esbuild inlining: the runtime/ templates are compiled by
// the bundled code at package time, so their imports resolve from disk. The
// vendored externals are copied whole; the package's own declared dependencies
// are copied with their transitive graph. `esbuild` is a declared dependency
// but is not vendored (see isPlatformBinaryPackage): the consumer's install
// provides a JS-and-binary pair for its own platform.
// `OPTIONAL_ABSENT_PACKAGES` are intentionally left out: they are not installed
// and are never reached at runtime, so there is nothing to vendor.
const copiedPackages = copyPackages([
  ...VENDORED_EXTERNAL_PACKAGES,
  ...dependencyNames(readPackageJson(packageDir)),
]);

const BARE_IMPORT = /(?:^|\n)\s*import[^"']*["']([^."'][^"']*)["']/g;
for (const filename of RUNTIME_FILES) {
  const source = fs.readFileSync(path.join(bundleRuntimeDir, filename), "utf8");
  for (const [, specifier] of source.matchAll(BARE_IMPORT)) {
    const name = packageNameOf(specifier);
    if (NODE_BUILTINS.has(name) || name.startsWith("node:")) {
      continue;
    }
    if (
      !isPlatformBinaryPackage(name) &&
      !fs.existsSync(path.join(bundleNodeModules, name))
    ) {
      throw new Error(
        `Runtime template "${filename}" imports "${name}", which is not shipped in the bundle. Compiling it during packaging would fail outside this workspace.`,
      );
    }
  }
}

function packageNameOf(specifier: string): string {
  const segments = specifier.split("/");
  return specifier.startsWith("@")
    ? segments.slice(0, 2).join("/")
    : segments[0];
}

const externalImports = [
  ...Object.values(build.metafile.outputs),
  ...Object.values(cliBuild.metafile.outputs),
].flatMap((output) => output.imports.map((entry) => entry.path));
const optionalAbsent = new Set(OPTIONAL_ABSENT_PACKAGES);
const unsatisfied = new Set(
  externalImports
    .filter((specifier) => !specifier.startsWith("node:"))
    .map(packageNameOf)
    .filter(
      (name) =>
        !NODE_BUILTINS.has(name) &&
        !copiedPackages.has(name) &&
        // Declared dependencies the consumer's install provides.
        !isPlatformBinaryPackage(name) &&
        // Expected-absent optional requires reached on no code path here.
        !optionalAbsent.has(name),
    ),
);
if (unsatisfied.size > 0) {
  throw new Error(
    `Bundle imports packages that are not shipped inside it, so it would only run inside this workspace: ${[...unsatisfied].join(", ")}`,
  );
}

// The bundle is the published artifact. Verified from a copy OUTSIDE the
// workspace beside a consumer-shaped node_modules (see verifyOutsideWorkspace):
// in place, bare specifiers would resolve through the workspace and hide
// exactly the defect this guards against.
verifyOutsideWorkspace({
  packageDir,
  artifactDir: path.join("dist", "bundle"),
  searchRoots,
  entry: "adapter.mjs",
  expectFunctions: ["packageServer", "contributeServer"],
  expectStrings: ["ADAPTER_NAME"],
  also: (artifactCopy) => {
    // The CLI reaches modules adapter.mjs never imports (the config reader and
    // its jsonc-parser dependency), so importing the adapter alone would leave
    // that graph unverified. Rejecting a verb loads the whole module graph
    // before any argument parsing, which is the cheapest proof it resolves here.
    const cliResult = spawnSync(
      process.execPath,
      [path.join(artifactCopy, "cli.mjs"), "definitely-not-a-verb"],
      { encoding: "utf8" },
    );
    if (cliResult.status === 0) {
      throw new Error(
        "Bundled CLI accepted an invalid verb instead of reporting usage.",
      );
    }
    if (!cliResult.stderr.includes("Usage: adapter-nodejs build")) {
      throw new Error(
        `Bundled CLI failed outside the workspace before it could report usage (exit ${String(cliResult.status)}): ${cliResult.stderr.trim()}`,
      );
    }
  },
});

function directorySizeBytes(dir: string): number {
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const absolute = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      total += directorySizeBytes(absolute);
    } else if (entry.isFile()) {
      total += fs.statSync(absolute).size;
    }
  }
  return total;
}

const totalSize = `${(directorySizeBytes(bundleOutputDir) / 1024 / 1024).toFixed(1)}M`;
console.log(
  `esbuild bundle: dist/bundle/adapter.mjs + cli.mjs (+${sidecarNames.size} sidecar, ${copiedPackages.size} packages), total: ${totalSize}`,
);
