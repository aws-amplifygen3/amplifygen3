/**
 * Stages the runtime files and vendored dependencies the integration needs
 * under dist/bundle/ so they are available in the published package.
 *
 * The integration's ComputeGenerator runs esbuild at the customer's `astro
 * build` time to bundle the compute entrypoint. It resolves the runtime .ts
 * sources from dist/bundle/runtime/ and their transitive deps from
 * dist/bundle/node_modules/, so both must ship with the package.
 *
 * Algorithm:
 * 1. Copy runtime files (proxy-entrypoint.ts, middleware-adapter.ts,
 *    middleware-http-server.ts, middleware-proxy-entrypoint.ts,
 *    astro-middleware.ts, bundle-files.ts, client-address.ts) into dist/bundle/runtime/.
 * 2. Recursively resolve and copy all external packages and their transitive
 *    deps from the monorepo node_modules into dist/bundle/node_modules/.
 *    - Symlinks are dereferenced (workspace packages are symlinks).
 *    - .bin directories are skipped (not needed for programmatic usage).
 *    - Nested node_modules inside packages are scanned for additional deps.
 *    - Packages with platform-specific native binaries (esbuild, @esbuild/*)
 *      are not vendored: they are declared dependencies, so the consumer's
 *      install provides a JS-and-binary pair matching its own platform.
 */

import path from "path";
import fs from "fs";
import { fileURLToPath } from "node:url";
import {
  copyPackageWithDeps,
  isPlatformBinaryPackage,
  readPackageJson,
  verifyOutsideWorkspace,
} from "@aws-amplifygen3/bundle-tools";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const RUNTIME_FILES = [
  "proxy-entrypoint.ts",
  "middleware-adapter.ts",
  "middleware-http-server.ts",
  "middleware-proxy-entrypoint.ts",
  // The Astro-shaped middleware runner and the bundle-file reader it imports: both
  // are bundled into the middleware compute at build time, so their sources ship.
  "astro-middleware.ts",
  "bundle-files.ts",
  "client-address.ts",
];

export interface BundleOptions {
  /** Root directory of the astro adapter package. Defaults to auto-detected from __dirname. */
  packageDir?: string;
  /** Root directory of the monorepo. Defaults to two levels up from packageDir. */
  monorepoRoot?: string;
}

/**
 * Produces a self-contained bundle at `<packageDir>/dist/bundle/`.
 * Exported for testability.
 */
export function createBundle(options: BundleOptions = {}): void {
  const packageDir = options.packageDir ?? resolveDefaultPackageDir();
  const monorepoRoot =
    options.monorepoRoot ?? path.resolve(packageDir, "..", "..");

  const bundleOutputDir = path.join(packageDir, "dist", "bundle");
  fs.rmSync(bundleOutputDir, { recursive: true, force: true });

  const bundleNodeModules = path.join(bundleOutputDir, "node_modules");
  const searchRoots = [packageDir, monorepoRoot];

  // Step 1: Copy runtime files
  const runtimeDir = path.join(bundleOutputDir, "runtime");
  fs.mkdirSync(runtimeDir, { recursive: true });

  for (const filename of RUNTIME_FILES) {
    const src = path.join(packageDir, "src", "runtime", filename);
    if (!fs.existsSync(src)) {
      throw new Error(`Required runtime file not found: ${src}`);
    }
    fs.copyFileSync(src, path.join(runtimeDir, filename));
  }

  // Step 2: Copy the adapter's declared dependencies and their transitive
  // deps. esbuild is among them but is excluded below: it is a declared
  // dependency the consumer's install provides, never vendored.
  const astroPackageJson = readPackageJson(packageDir);
  if (!astroPackageJson) {
    throw new Error(`Could not read package.json at ${packageDir}`);
  }
  const allPackagesToCopy = Object.keys(astroPackageJson.dependencies ?? {});
  copyPackageWithDeps(allPackagesToCopy, {
    searchRoots,
    destNodeModules: bundleNodeModules,
    exclude: isPlatformBinaryPackage,
  });

  // The published artifact is dist/ (dist/index.js plus the vendored
  // dist/bundle/node_modules). Load it from a copy outside the workspace beside
  // a consumer-shaped node_modules, so every bare import must resolve from the
  // artifact or from the declared platform-binary dependencies — not through
  // this workspace's node_modules.
  verifyOutsideWorkspace({
    packageDir,
    artifactDir: "dist",
    searchRoots,
    entry: "index.js",
    expectDefault: "function",
  });

  const totalSize = formatDirectorySize(bundleOutputDir);
  console.log(`adapter bundle: dist/bundle/, total: ${totalSize}`);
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
  // When compiled: __dirname = <pkg>/dist/scripts
  return path.resolve(__dirname, "..", "..");
}

// Run directly when executed as a script
const isDirectRun =
  typeof process !== "undefined" &&
  process.argv[1] &&
  __filename === path.resolve(process.argv[1]);

if (isDirectRun) {
  createBundle();
}
