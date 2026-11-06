import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { fork } from "node:child_process";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

import { compileOpenNextConfig } from "@opennextjs/aws/build/compileConfig.js";
import { normalizeOptions } from "@opennextjs/aws/build/helper.js";
import { showWarningOnWindows } from "@opennextjs/aws/build/utils.js";
import logger from "@opennextjs/aws/logger.js";
import { OpenNextConfig } from "@opennextjs/aws/types/open-next";

export const nextAppDir = process.cwd();

/**
 * Print headers and warnings for the CLI.
 *
 * @param command
 */
export function printHeaders(command: string) {
  showWarningOnWindows();
}

/** The config used when the app has no open-next.config.ts of its own. */
export const DEFAULT_OPEN_NEXT_CONFIG =
  'export default { default: { override: { wrapper: "node", converter: "node" } } };';

/**
 * Compile the OpenNext config.
 *
 * An app's own open-next.config.ts is used when present. Otherwise the
 * default is written to a temporary directory and compiled from there: it was
 * written into the project root, which left an OpenNext file in the customer's
 * repository on every build, the native (Next >= 16.2) path included. OpenNext
 * reads only the file it is given and resolves the app from `cwd` and
 * `config.appPath`, so the config's location does not matter.
 *
 * @param configPath Path to the app's config file. Absolute or relative to cwd.
 * @returns OpenNext config and the build directory containing open-next.config.mjs.
 */
export async function compileConfig(configPath: string) {
  if (existsSync(configPath)) {
    return compileOpenNextConfig(configPath, { compileEdge: true });
  }
  const tmp = mkdtempSync(path.join(os.tmpdir(), "amplify-opennext-config-"));
  try {
    const defaultPath = path.join(tmp, "open-next.config.ts");
    writeFileSync(defaultPath, DEFAULT_OPEN_NEXT_CONFIG);
    return await compileOpenNextConfig(defaultPath, { compileEdge: true });
  } finally {
    // Only the .ts source lives here. OpenNext compiles into its own temp
    // directory (the returned buildDir), which the build keeps using.
    rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * Normalize the OpenNext options and set the logging level.
 *
 * @param config
 * @param buildDir Directory to use when building the application
 * @returns Normalized options.
 */
export function getNormalizedOptions(
  config: OpenNextConfig,
  buildDir = nextAppDir,
) {
  const require = createRequire(import.meta.url);
  const openNextDistDir = path.dirname(
    require.resolve("@opennextjs/aws/index.js"),
  );

  const options = normalizeOptions(config, openNextDistDir, buildDir);
  logger.setLevel(options.debug ? "debug" : "info");

  return options;
}

export function runNextBuild(
  appPath: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const appRequire = createRequire(path.resolve(appPath, "package.json"));
  const nextBin = appRequire.resolve("next/dist/bin/next");
  return new Promise<void>((resolve, reject) => {
    const child = fork(nextBin, ["build"], {
      cwd: appPath,
      stdio: "inherit",
      env,
    });
    child.on("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`next build exited with code ${code}`));
    });
    child.on("error", reject);
  });
}
