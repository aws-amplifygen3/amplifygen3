/**
 * Produces a self-contained bundle at dist/bundle/ that can run in Docker
 * without npm install. The package ships two entry points that share one
 * vendored node_modules:
 *
 * - dist/bundle/adapter.mjs: the native adapter (Next.js deployment adapters
 *   API), which Next.js loads through `adapterPath`.
 * - dist/bundle/opennext/cli.mjs (the `adapter-nextjs` build command) and
 *   build.mjs: select the native adapter or the OpenNext compatibility path by
 *   Next.js version. They sit in their own directory because both entry points
 *   look their runtime templates up in runtime/ beside themselves, and the two
 *   template sets share file names but not contents.
 *
 * 1. esbuild each entry. esbuild stays external because it locates its native
 *    binary relative to its JS entry; @opennextjs/aws stays external because it
 *    loads patch files relative to its own __dirname.
 * 2. Copy each entry's runtime templates into runtime/ beside it.
 * 3. Recursively copy the external packages and the packages named in
 *    package.json `amplifyVendoredDependencies`, with their transitive deps,
 *    into dist/bundle/node_modules/ — except packages with platform-specific
 *    native binaries (esbuild, @esbuild/*, @ast-grep/*). Those are the only
 *    `dependencies`, so the consumer's install provides a JS-and-binary pair
 *    that matches its own platform; a vendored copy would match only the
 *    platform that built this package.
 *
 *    The vendored packages are devDependencies, not dependencies: a package
 *    listed in both places is installed again at the consumer's top level,
 *    where npm also installs its required peers. For @opennextjs/aws that is
 *    a second Next.js, which the bundle never loads.
 */

import esbuild from "esbuild";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";
import {
  copyPackageWithDeps,
  isPlatformBinaryPackage,
  readPackageJson,
  verifyOutsideWorkspace,
} from "@aws-amplifygen3/bundle-tools";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const packageDir = path.resolve(__dirname, "..", "..");
const monorepoRoot = path.resolve(packageDir, "..", "..");
const bundleOutputDir = path.join(packageDir, "dist", "bundle");
fs.rmSync(bundleOutputDir, { recursive: true, force: true });
const bundleNodeModules = path.join(bundleOutputDir, "node_modules");
const opennextBundleDir = path.join(bundleOutputDir, "opennext");
const searchRoots = [packageDir, monorepoRoot];

// esbuild and @ast-grep/napi are declared in lockstep with @opennextjs/aws
// (esbuild at its exact pin, @ast-grep/napi at an exact version its patches
// are tested with): the vendored OpenNext resolves both from the consumer
// root, and `npx` would install the newest version a range allows. An
// OpenNext upgrade must move both; the verifyOutsideWorkspace probe below
// fails the build if @ast-grep/napi is dropped, and the esbuild version check
// fails it if the pins diverge.
const EXTERNAL_PACKAGES = ["esbuild", "@opennextjs/aws"];

// Left external but not copied on their own: the owning package is already a
// dependency and gets vendored whole. The regex entry point loads its .wasm
// relative to its own file, which inlining would break.
const EXTERNAL_SUBPATHS = ["@aws-amplifygen3/deployment-manifest/regex"];

// @mapbox/node-pre-gyp (reached via @vercel/nft) require()s these three only
// from its mock/test helpers (lib/mock/*, lib/util/s3_setup.js), which the
// adapter never executes. They are devDependencies of that package and are not
// installed, so esbuild cannot resolve them and fails the whole bundle. Marking
// them external leaves the unreachable require() unresolved instead.
const UNRESOLVABLE_OPTIONAL_REQUIRES = ["nock", "mock-aws-s3", "aws-sdk"];

const NATIVE_RUNTIME_FILES = [
  "proxy-entrypoint.ts",
  "middleware-proxy-entrypoint.ts",
  "middleware-adapter.ts",
  "i18n-middleware.ts",
  "middleware-http-server.ts",
  "amplify-cache-handler.cjs",
];

const OPENNEXT_RUNTIME_FILES = [
  "proxy-entrypoint.ts",
  "middleware-adapter.ts",
  "middleware-http-server.ts",
  "middleware-proxy-entrypoint.ts",
  "isr-cache-handler.cjs",
];

function bundleEntry(entry: string, outfile: string): void {
  esbuild.buildSync({
    entryPoints: [path.join(packageDir, "dist", entry)],
    bundle: true,
    platform: "node",
    target: "node20",
    format: "esm",
    outfile,
    external: [
      ...EXTERNAL_PACKAGES,
      ...EXTERNAL_SUBPATHS,
      ...UNRESOLVABLE_OPTIONAL_REQUIRES,
    ],
    loader: { ".node": "copy", ".html": "text" },
    define: {
      __filename: "import.meta.filename",
      __dirname: "import.meta.dirname",
    },
    banner: {
      js: `import { createRequire as __bundleCreateRequire } from 'module'; const require = __bundleCreateRequire(import.meta.url);`,
    },
  });
}

function copyRuntimeFiles(
  sourceDir: string,
  destDir: string,
  filenames: string[],
): void {
  fs.mkdirSync(destDir, { recursive: true });
  for (const filename of filenames) {
    const src = path.join(sourceDir, filename);
    if (!fs.existsSync(src)) {
      throw new Error(`Required runtime file not found: ${src}`);
    }
    fs.copyFileSync(src, path.join(destDir, filename));
  }
}

// 1–2. Native adapter
bundleEntry("adapter.js", path.join(bundleOutputDir, "adapter.mjs"));
copyRuntimeFiles(
  path.join(packageDir, "src", "runtime"),
  path.join(bundleOutputDir, "runtime"),
  NATIVE_RUNTIME_FILES,
);

// 3. The package entry. `next.config.js` names this package as `adapterPath`
// and Next does `import(require.resolve(adapterPath))`, which lands on
// dist/index.js. tsc emits it as a re-export of dist/adapter.js, whose compute
// generator looks for its runtime templates in `src/runtime/` one level up:
// present in this repository, absent from the published package, which ships
// them only beside the bundle in dist/bundle/runtime/. Point the entry at the
// bundle, the same file the build command hands Next (see
// resolveNextAdapterPath in opennext/build.ts). Types are unaffected:
// dist/index.d.ts still describes adapter.ts, which the bundle mirrors.
fs.writeFileSync(
  path.join(packageDir, "dist", "index.js"),
  [
    "// Rewritten by scripts/esbuild-bundle.ts: the published entry is the",
    "// self-contained bundle, whose runtime templates sit beside it.",
    'export { default } from "./bundle/adapter.mjs";',
    'export { default as adapter } from "./bundle/adapter.mjs";',
    "",
  ].join("\n"),
);

// 1–2. Build command. The src/opennext/cli.ts shebang survives tsc into
// dist/opennext/cli.js and esbuild hoists it above the banner, so chmod alone
// makes cli.mjs directly executable.
bundleEntry(
  path.join("opennext", "build.js"),
  path.join(opennextBundleDir, "build.mjs"),
);
const cliOutfile = path.join(opennextBundleDir, "cli.mjs");
bundleEntry(path.join("opennext", "cli.js"), cliOutfile);
fs.chmodSync(cliOutfile, 0o755);
copyRuntimeFiles(
  path.join(packageDir, "src", "opennext", "runtime"),
  path.join(opennextBundleDir, "runtime"),
  OPENNEXT_RUNTIME_FILES,
);

// 3. Copy external packages + dependencies and their transitive deps
const adapterPackageJson = readPackageJson(packageDir);
if (!adapterPackageJson) {
  throw new Error(`Could not read package.json at ${packageDir}`);
}
const vendoredPackages: string[] =
  (adapterPackageJson as { amplifyVendoredDependencies?: string[] })
    .amplifyVendoredDependencies ?? [];
const installedByConsumer = Object.keys(
  adapterPackageJson.dependencies ?? {},
).filter((name) => !isPlatformBinaryPackage(name));
if (installedByConsumer.length > 0) {
  throw new Error(
    `package.json dependencies must list only platform-binary packages; ` +
      `vendor these instead (amplifyVendoredDependencies + devDependencies): ` +
      installedByConsumer.join(", "),
  );
}
const allPackagesToCopy = [...EXTERNAL_PACKAGES, ...vendoredPackages];
copyPackageWithDeps(allPackagesToCopy, {
  searchRoots,
  destNodeModules: bundleNodeModules,
  exclude: isPlatformBinaryPackage,
});

// Load the bundle from a copy outside the workspace beside a consumer-shaped
// node_modules, so every bare import resolves from the bundle or from the
// declared platform-binary dependencies (esbuild, @ast-grep/napi via the
// vendored OpenNext) — never through this workspace.
verifyOutsideWorkspace({
  packageDir,
  artifactDir: path.join("dist", "bundle"),
  searchRoots,
  entry: "adapter.mjs",
  // The Next.js adapter contract is an object of hooks.
  expectDefault: { methods: ["modifyConfig", "onBuildComplete"] },
  // The OpenNext path is where the vendored @opennextjs/aws loads, and its
  // static import graph reaches @ast-grep/napi — the dependency this package
  // declares on OpenNext's behalf so the bundled copy can resolve it from the
  // consumer root. Loading build.mjs walks that whole graph without running a
  // build (cli.mjs would), so a dropped declaration fails here.
  entries: [
    { entry: path.join("opennext", "build.mjs"), expectFunctions: ["build"] },
  ],
});

const totalSize = formatDirectorySize(bundleOutputDir);
console.log(
  `esbuild bundle: dist/bundle/adapter.mjs + dist/bundle/opennext/, total: ${totalSize}`,
);

function formatDirectorySize(dir: string): string {
  let bytes = 0;
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        bytes += fs.statSync(full).size;
      }
    }
  }
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
}
