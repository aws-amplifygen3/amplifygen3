import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative } from "node:path";
import logger from "@opennextjs/aws/logger.js";

const LOG_PREFIX = "[Next.js]";

/**
 * Fails when `appPath` is not a Next.js app. OpenNext's own check requires a
 * `next.config.*` file, which Next treats as optional, so an app without one
 * built locally and failed here with "next.config.js not found". A config file
 * counts; otherwise `next` must be a dependency or resolvable from the app.
 */
export function assertNextjsApp(
  appPath: string,
  packageJsonPath: string = join(appPath, "package.json"),
): void {
  if (hasNextConfig(appPath)) return;
  if (dependsOnNext(packageJsonPath)) return;
  // A hoisted or peer `next` is absent from the app's package.json but
  // resolves from the app directory.
  if (resolvesNext(appPath)) return;
  throw new Error(
    `${LOG_PREFIX} ${appPath} is not a Next.js app: no next.config.*, and "next" is neither a dependency in ${packageJsonPath} nor resolvable from the app directory. Run the build from the Next.js app directory.`,
  );
}

function dependsOnNext(packageJsonPath: string): boolean {
  try {
    const pkg = JSON.parse(readFileSync(packageJsonPath, "utf-8")) as Record<
      string,
      Record<string, string> | undefined
    >;
    return ["dependencies", "devDependencies", "peerDependencies"].some(
      (field) => Boolean(pkg[field]?.next),
    );
  } catch {
    return false;
  }
}

function resolvesNext(appPath: string): boolean {
  try {
    createRequire(join(appPath, "package.json")).resolve("next/package.json");
    return true;
  } catch {
    return false;
  }
}

function hasNextConfig(appPath: string): boolean {
  return ["ts", "mts", "cts", "js", "mjs", "cjs"].some((ext) =>
    existsSync(join(appPath, `next.config.${ext}`)),
  );
}

// A static `import`/`export ... from`, a dynamic `import()` or a `require()` of
// @opennextjs/aws or one of its subpaths.
const OPENNEXT_IMPORT =
  /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)["']@opennextjs\/aws(?:\/[^"']*)?["']/;

// Block and line comments. Stripping them can over-match (a `//` inside a
// string), which only hides an import from this check and leaves the build's
// own error; it can never make a config that builds fail here.
const COMMENTS = /\/\*[\s\S]*?\*\/|\/\/[^\n]*/g;

// `import type ... from "m"` and `export type ... from "m"`.
const TYPE_ONLY_STATEMENT =
  /\b(?:import|export)\s+type\b[^;"']*?\bfrom\s*["'][^"']*["']/g;
// `import { ... } from "m"` with braces and nothing else before `from`.
const NAMED_IMPORT = /\bimport\s*\{([^}]*)\}\s*from\s*["'][^"']*["']/g;

/**
 * Removes the imports that compiling the config erases, so they need no
 * installed package: `import type`, `export type`, and named imports whose
 * every specifier is marked `type`. A statement that also imports a value
 * stays, and is checked.
 */
function withoutTypeOnlyImports(source: string): string {
  return source
    .replace(TYPE_ONLY_STATEMENT, "")
    .replace(NAMED_IMPORT, (statement, specifiers: string) => {
      const names = specifiers
        .split(",")
        .map((name) => name.trim())
        .filter(Boolean);
      return names.length > 0 && names.every((name) => /^type\s/.test(name))
        ? ""
        : statement;
    });
}

export interface OpenNextConfigImportCheckOptions {
  /**
   * The OpenNext version to tell the app to install. Called only when the
   * check fails. Defaults to the version of the copy this adapter runs.
   */
  vendoredVersion?: () => string;
  /** Resolves `specifier` from `fromDir` the way Node does. For tests. */
  resolve?: (specifier: string, fromDir: string) => string;
}

/**
 * Fails, with the fix, when the app's open-next.config.ts imports
 * @opennextjs/aws but the app does not install it. The adapter runs its own
 * vendored copy of OpenNext and installs nothing into the app, so the config
 * resolves the import from the app like any other import. Without this check
 * the build fails later with a bare "Cannot find module" from Next.js's type
 * check or "Could not resolve" from compiling the config.
 *
 * Only open-next.config.ts itself is read: an import that the config reaches
 * through one of the app's own files is not seen here, and fails with the
 * build's own error as before.
 */
export function assertOpenNextConfigImportsResolve(
  appPath: string,
  options: OpenNextConfigImportCheckOptions = {},
): void {
  const configPath = join(appPath, "open-next.config.ts");
  if (!existsSync(configPath)) return;
  // Type-only imports are skipped: compiling the config erases them, and
  // Next.js's type check, when it runs, reports them itself. Failing here
  // would break an app that turns that check off and built before.
  const source = withoutTypeOnlyImports(
    readFileSync(configPath, "utf-8").replace(COMMENTS, ""),
  );
  if (!OPENNEXT_IMPORT.test(source)) return;
  if (appResolvesOpenNext(appPath, options.resolve ?? resolveFrom)) return;
  const version = describeVendoredVersion(
    options.vendoredVersion ?? vendoredOpenNextVersion,
  );
  throw new Error(
    `${LOG_PREFIX} open-next.config.ts imports @opennextjs/aws, which your app does not install. ` +
      `The adapter runs its own copy of OpenNext and does not add one to your app. ` +
      `Add it to your app's devDependencies, at the version the adapter runs:\n\n` +
      `  npm install --save-dev @opennextjs/aws@${version}\n`,
  );
}

function resolveFrom(specifier: string, fromDir: string): string {
  return createRequire(join(fromDir, "package.json")).resolve(specifier);
}

/**
 * Whether the app resolves @opennextjs/aws, asked of the module resolver rather
 * than read off disk, so every install layout counts (npm, pnpm, hoisted
 * workspaces, Yarn Plug'n'Play). The package exports only `./*` under dist/,
 * so ask for a file it exports. A copy whose exports omit that file is still
 * installed.
 */
function appResolvesOpenNext(
  appPath: string,
  resolve: (specifier: string, fromDir: string) => string,
): boolean {
  try {
    resolve("@opennextjs/aws/index.js", appPath);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code !== "MODULE_NOT_FOUND";
  }
}

/** The vendored version for the error message; never throws. */
function describeVendoredVersion(lookup: () => string): string {
  try {
    return lookup();
  } catch {
    return "<the version in node_modules/@aws-amplifygen3/adapter-nextjs/dist/bundle/node_modules/@opennextjs/aws/package.json>";
  }
}

/** The version of the @opennextjs/aws this module resolves (the vendored copy, once bundled). */
function vendoredOpenNextVersion(): string {
  const entry = createRequire(import.meta.url).resolve(
    "@opennextjs/aws/index.js",
  );
  const pkg = JSON.parse(
    readFileSync(join(dirname(entry), "..", "package.json"), "utf-8"),
  ) as { version?: string };
  if (!pkg.version) throw new Error("vendored @opennextjs/aws has no version");
  return pkg.version;
}

/**
 * Recreates the build directory from the compiled-config temp directory.
 * `fs.cpSync` reports a failure as a bare EACCES/EPERM with the one path it
 * stopped at; the message here names the copy and, when the recursive copy
 * fails, retries file by file so the error points at the file that failed.
 */
export function initOutputDir(options: {
  outputDir: string;
  buildDir: string;
  tempBuildDir: string;
}): void {
  const { outputDir, buildDir, tempBuildDir } = options;
  rmSync(outputDir, { recursive: true, force: true });
  mkdirSync(buildDir, { recursive: true });
  try {
    cpSync(tempBuildDir, buildDir, { recursive: true });
    return;
  } catch (err) {
    logger.warn(
      `${LOG_PREFIX} Recursive copy ${tempBuildDir} -> ${buildDir} failed (${describeError(err)}); copying file by file.`,
    );
  }
  // cpSync may have copied part of the tree (and dereferenced symlinks) before
  // failing; start the fallback from an empty directory.
  rmSync(buildDir, { recursive: true, force: true });
  mkdirSync(buildDir, { recursive: true });
  copyTreeByEntry(tempBuildDir, buildDir);
}

/** Copies a tree entry by entry, recreating directories and symlinks. */
export function copyTreeByEntry(from: string, to: string): void {
  for (const entry of readdirSync(from, {
    recursive: true,
    withFileTypes: true,
  })) {
    const src = join(entry.parentPath ?? entry.path, entry.name);
    const dest = join(to, relative(from, src));
    try {
      if (entry.isDirectory()) {
        mkdirSync(dest, { recursive: true });
      } else if (entry.isSymbolicLink()) {
        mkdirSync(dirname(dest), { recursive: true });
        rmSync(dest, { recursive: true, force: true });
        symlinkSync(readlinkSync(src), dest);
      } else if (entry.isFile()) {
        mkdirSync(dirname(dest), { recursive: true });
        copyFileSync(src, dest);
      }
    } catch (err) {
      throw new Error(
        `${LOG_PREFIX} Could not copy ${src} to ${dest}: ${describeError(err)}`,
      );
    }
  }
}

function describeError(err: unknown): string {
  if (err instanceof Error) {
    const code = (err as NodeJS.ErrnoException).code;
    return code ? `${code}: ${err.message}` : err.message;
  }
  return String(err);
}
