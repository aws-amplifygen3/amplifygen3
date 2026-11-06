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
