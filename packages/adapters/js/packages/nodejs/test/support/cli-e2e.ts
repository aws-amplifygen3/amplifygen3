import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const supportDir = path.dirname(fileURLToPath(import.meta.url));

/**
 * The published binary, not the TypeScript sources. `package.json` declares this
 * exact path as `bin`, so driving it is what makes these suites an outside-in
 * proof: they exercise the same artifact a customer installs, including its
 * bundling and its `createRequire` banner. A source-level invocation can pass
 * while the bundle is broken.
 */
export const CLI_BUNDLE = path.resolve(
  supportDir,
  "..",
  "..",
  "dist",
  "bundle",
  "cli.mjs",
);

export interface CliRun {
  readonly status: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly error: Error | undefined;
}

export function requireBundledCli(buildHint: string): void {
  if (existsSync(CLI_BUNDLE)) return;
  throw new Error(`Bundled CLI not found at ${CLI_BUNDLE}. ${buildHint}`);
}

/**
 * Spawns the bundled CLI with stdout and stderr captured SEPARATELY.
 *
 * Keeping the streams apart is load-bearing for every negative case: a combined
 * buffer lets a success marker be matched inside a stack frame that merely
 * echoes adapter source, which reads as a false pass.
 *
 * `runProjectBuild` imposes no timeout of its own, so `timeoutMs` is the only
 * bound on a customer build script and every caller must supply one.
 */
export function spawnBundledCli(options: {
  readonly args: readonly string[];
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly env?: NodeJS.ProcessEnv;
}): CliRun {
  const result: SpawnSyncReturns<string> = spawnSync(
    process.execPath,
    [CLI_BUNDLE, ...options.args],
    {
      cwd: options.cwd,
      encoding: "utf8",
      timeout: options.timeoutMs,
      env: options.env,
    },
  );

  return {
    status: result.status,
    signal: result.signal,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error,
  };
}

export interface CompletedCliRun {
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * `spawnBundledCli` plus the two harness failures that must not be read as the
 * behaviour under test: a spawn that never started, and a spawn killed on
 * timeout. Both throw with stderr attached, so a hang reports as a hang instead
 * of surfacing as an ordinary non-zero status.
 */
export function spawnBundledCliChecked(options: {
  readonly args: readonly string[];
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly buildHint: string;
}): CompletedCliRun {
  requireBundledCli(options.buildHint);

  const run = spawnBundledCli(options);

  if (run.error) {
    throw new Error(
      `Failed to run ${CLI_BUNDLE}: ${run.error.message}\nstderr:\n${run.stderr}`,
    );
  }
  if (run.status === null) {
    throw new Error(
      `Bundled CLI was terminated by signal ${run.signal ?? "unknown"} ` +
        `after ${options.timeoutMs}ms.\nstderr:\n${run.stderr}`,
    );
  }

  return { status: run.status, stdout: run.stdout, stderr: run.stderr };
}

/**
 * `process.env` without the two recursion sentinels, so an outer invocation
 * always starts from a known depth regardless of what spawned the test runner.
 */
export function envWithoutRecursionSentinels(): NodeJS.ProcessEnv {
  const { AMPLIFY_NODEJS_BUILD_ACTIVE, AMPLIFY_NODEJS_BUILD_DEPTH, ...rest } =
    process.env;
  return rest;
}

/**
 * The actionable message is always stderr line 1. Assertions read only that
 * line: an unexpected failure (or `--verbose`) still appends stack frames, and a
 * substring searched across all of stderr could match inside a source line
 * echoed by the trace and pass for the wrong reason.
 */
export function firstStderrLine(run: { readonly stderr: string }): string {
  return run.stderr.split("\n")[0] ?? "";
}

/** Content digest of every file under a directory, for byte-identity checks. */
export function snapshotTree(root: string): string {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const absolute = path.join(entry.parentPath, entry.name);
      const digest = createHash("md5")
        .update(readFileSync(absolute))
        .digest("hex");
      return `${path.relative(root, absolute)}:${digest}`;
    })
    .sort()
    .join("\n");
}

/** Abandoned `.amplify.staging-*` siblings, which a partial publish leaves behind. */
export function stagingLeftovers(projectRoot: string): string[] {
  return readdirSync(projectRoot).filter((entry) =>
    entry.startsWith(".amplify.staging-"),
  );
}

export function artifactPath(
  projectRoot: string,
  ...segments: string[]
): string {
  return path.join(projectRoot, ".amplify", ...segments);
}
