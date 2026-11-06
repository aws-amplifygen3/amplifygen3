/**
 * Produces a self-contained adapter at dist/index.js plus dist/node_modules/.
 *
 * SvelteKit's adapter contract requires the customer to import the adapter
 * from svelte.config.js, so we ship a Node-importable artifact rooted at
 * dist/index.js — not the dist/bundle/opennext/cli.mjs build command the
 * Next.js adapter ships for its OpenNext post-build path.
 *
 * Goal: customer's `npm install` of the adapter (whether via `file:` path
 * today or a published registry tomorrow) requires no transitive deps.
 * Customers do not list esbuild, fs-extra, or the sibling workspace packages in their
 * package.json — they only write `import adapter from
 * '@aws-amplifygen3/adapter-sveltekit'` in svelte.config.js.
 *
 * Algorithm (mirrors packages/astro/src/scripts/esbuild-bundle.ts; the only
 * difference is the output layout):
 * 1. tsc has already compiled dist/index.js with normal imports.
 * 2. esbuild bundles dist/index.js in place. fs-extra and the workspace
 *    packages whose imports can be statically inlined are inlined.
 *    - @sveltejs/kit is external (peer dep, supplied by customer's app).
 *    - esbuild and @aws-amplifygen3/deployment-manifest/regex are external
 *      because they load co-located binaries at runtime: esbuild detects
 *      bundling and refuses; the regex entry point loads its fancy-regex
 *      .wasm via __dirname + readFileSync.
 *    - @aws-amplifygen3/nodejs-server-runtime is external because we ship
 *      proxy-entrypoint.ts as source and esbuild it inside the customer's
 *      `vite build`; that nested esbuild needs the server runtime resolvable
 *      next to the source.
 * 3. Copy proxy-entrypoint.ts to dist/runtime/ so compute_bundler.ts can
 *    locate it via its searchPaths.
 * 4. Vendor the workspace packages and their transitive deps into
 *    dist/node_modules/. Node's resolver walks up from dist/index.js and
 *    finds them — npm's `file:` install does not hoist transitive deps
 *    reliably, so we cannot rely on the customer's own node_modules for
 *    those. esbuild is the exception: it is a declared dependency and is
 *    never vendored, because its native binary is platform-specific and
 *    version-locked to its JS (see VENDORED_PACKAGES).
 */

import esbuild from "esbuild";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "node:url";
import {
  copyPackageWithDeps,
  isPlatformBinaryPackage,
  verifyOutsideWorkspace,
} from "@aws-amplifygen3/bundle-tools";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const EXTERNAL_PACKAGES = [
  "@sveltejs/kit",
  "@aws-amplifygen3/deployment-manifest/regex",
  "@aws-amplifygen3/nodejs-server-runtime",
  "esbuild",
];

const RUNTIME_FILES = ["proxy-entrypoint.ts", "handler.js"];

/**
 * Packages copied into dist/node_modules/ alongside the bundled dist/index.js
 * via copyPackageWithDeps's transitive walker.
 *
 * @sveltejs/kit is intentionally not vendored — it's a peer dep and must come
 * from the customer's own node_modules so versions match.
 *
 * esbuild is intentionally not vendored either. Its JS layer refuses a native
 * binary of a different patch version, and the binary is platform-specific, so
 * a vendored pair only works on the platform that built this package and only
 * while the consumer's lockfile happens to resolve the same patch. It is a
 * declared dependency instead; the consumer's install provides a matched pair
 * for its own platform.
 *
 * Which esbuild dist/index.js reaches is not left to the resolver's luck: vite
 * plants its own esbuild under packages/sveltekit/node_modules, so after
 * bundling, verifyOutsideWorkspace loads dist/index.js from a copy outside the
 * workspace beside a consumer-shaped node_modules and fails the build unless
 * esbuild resolves from there at the declared version.
 */
const VENDORED_PACKAGES = [
  "@aws-amplifygen3/deployment-manifest",
  "@aws-amplifygen3/nodejs-server-runtime",
];

export interface BundleOptions {
  /** Root directory of the sveltekit adapter package. Defaults to auto-detected from __dirname. */
  packageDir?: string;
  /** Root directory of the monorepo. Defaults to two levels up from packageDir. */
  monorepoRoot?: string;
}

/**
 * Produces a self-contained bundle at `<packageDir>/dist/index.js` plus
 * vendored deps under `<packageDir>/dist/node_modules/`. Exported for
 * testability.
 */
export function createBundle(options: BundleOptions = {}): void {
  const packageDir = options.packageDir ?? resolveDefaultPackageDir();
  const monorepoRoot =
    options.monorepoRoot ?? path.resolve(packageDir, "..", "..");
  const distDir = path.join(packageDir, "dist");
  const entrypoint = path.join(distDir, "index.js");
  const searchRoots = [packageDir, monorepoRoot];

  if (!fs.existsSync(entrypoint)) {
    throw new Error(
      `Expected tsc output at ${entrypoint}. Run \`tsc\` before bundling.`,
    );
  }

  // Step 1: Bundle JS with esbuild, overwriting tsc's dist/index.js.
  esbuild.buildSync({
    entryPoints: [entrypoint],
    bundle: true,
    platform: "node",
    target: "node20",
    format: "esm",
    outfile: entrypoint,
    allowOverwrite: true,
    external: EXTERNAL_PACKAGES,
    loader: { ".node": "copy" },
    define: {
      __filename: "import.meta.filename",
      __dirname: "import.meta.dirname",
    },
    banner: {
      js: `import { createRequire as __bundleCreateRequire } from 'module'; const require = __bundleCreateRequire(import.meta.url);`,
    },
  });

  // Step 2: Copy runtime files. compute_bundler.ts (now inlined into
  // dist/index.js) reads proxy-entrypoint.ts from disk via searchPaths
  // resolved relative to its own __dirname (= dist/).
  const runtimeDir = path.join(distDir, "runtime");
  fs.mkdirSync(runtimeDir, { recursive: true });
  for (const filename of RUNTIME_FILES) {
    const src = path.join(packageDir, "src", "runtime", filename);
    if (!fs.existsSync(src)) {
      throw new Error(`Required runtime file not found: ${src}`);
    }
    fs.copyFileSync(src, path.join(runtimeDir, filename));
  }

  // Step 3: Vendor external packages + their transitive deps into
  // dist/node_modules/. Mirrors astro's approach.
  const vendorDir = path.join(distDir, "node_modules");
  fs.rmSync(vendorDir, { recursive: true, force: true });
  copyPackageWithDeps(VENDORED_PACKAGES, {
    searchRoots,
    destNodeModules: vendorDir,
    exclude: isPlatformBinaryPackage,
  });

  // Load dist/index.js from a copy outside the workspace beside a
  // consumer-shaped node_modules. This is where "which esbuild" is decided:
  // vite plants its own esbuild under packages/sveltekit/node_modules, and only
  // from outside the workspace is it certain that dist/index.js reaches the
  // consumer's copy at the declared version.
  verifyOutsideWorkspace({
    packageDir,
    artifactDir: "dist",
    searchRoots,
    entry: "index.js",
    expectDefault: "function",
    expectFunctions: ["build"],
  });

  const totalSize = formatDirectorySize(distDir);
  console.log(`esbuild bundle: dist/, total: ${totalSize}`);
}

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

function resolveDefaultPackageDir(): string {
  return path.resolve(__dirname, "..", "..");
}

const isDirectRun =
  typeof process !== "undefined" &&
  process.argv[1] &&
  __filename === path.resolve(process.argv[1]);

if (isDirectRun) {
  createBundle();
}
