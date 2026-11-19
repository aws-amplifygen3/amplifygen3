import { spawn } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";

import type { PackageManager } from "./package-manager.js";
import { detectPackageManager, runScriptArgs } from "./package-manager.js";

const WINDOWS_CMD_SHIMS_REQUIRE_SHELL = process.platform === "win32";

/** A failure of the customer's own build script, or of the guards around it. */
export class ProjectBuildError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProjectBuildError";
  }
}

export interface RunProjectBuildOptions {
  /** Absolute path to the project whose `build` script should run. */
  readonly projectRoot: string;
}

/**
 * Newline-joined set of canonical project roots whose build script is currently
 * in flight in this process tree. Deliberately NOT shared with the OpenNext
 * adapter's equivalent sentinel, which uses a different variable name: a
 * monorepo holding both a Next.js app and a generic Node app inherits the
 * environment through one root `turbo build`, and a shared set would let one
 * adapter's in-flight entry suppress the other adapter's build entirely.
 */
const BUILD_ACTIVE_ENV = "AMPLIFY_NODEJS_BUILD_ACTIVE";

/**
 * Nesting depth of adapter-invoked builds, incremented for each spawned child.
 *
 * What this bounds is narrower than it looks. The counter travels by
 * `process.env` inheritance exactly like the path sentinel above, so a build
 * script that clears the environment (`env -i`, a sandboxed task runner) wipes
 * BOTH variables and the counter restarts at zero. The ceiling does NOT rescue
 * that case, and no environment-based guard can: the child simply has no memory
 * of its ancestors. That residual is accepted. It requires a customer to
 * deliberately strip the environment inside their own build script, it affects
 * only their own machine, and the hosted path invokes `deploy.build` exactly
 * once.
 *
 * What the ceiling genuinely bounds is a chain of DISTINCT project roots — A's
 * build script builds B, B's builds C, and so on. The path-keyed sentinel
 * deliberately permits that chain, because each root is legitimately a
 * different project and skipping it would break repo-level build commands.
 * Without a ceiling such a chain has no terminator.
 *
 * Division of labor: the sentinel produces the GOOD outcome (the nested
 * invocation exits and the outer one packages). The ceiling only guarantees
 * TERMINATION of a distinct-root chain; it reports a hard error rather than
 * continuing.
 */
const BUILD_DEPTH_ENV = "AMPLIFY_NODEJS_BUILD_DEPTH";

const MAX_BUILD_DEPTH = 4;

/**
 * True when this project's build script is already running under an outer
 * adapter invocation, which will package the project once the script exits.
 */
/**
 * True when the adapter was started by this project's own `build` script, for
 * example `"build": "node gen.mjs && adapter-nodejs build"`. That script is
 * already running, so running it again would repeat every step before the
 * adapter. npm, pnpm and yarn set `npm_lifecycle_event` to the script name and
 * `npm_package_json` to the package.json whose script it is; requiring that
 * path to be this project's keeps a monorepo root `build` that builds another
 * package from skipping that package's own build.
 */
export function invokedFromOwnBuildScript(
  projectRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (env.npm_lifecycle_event !== "build" || !env.npm_package_json) {
    return false;
  }
  try {
    return (
      realpathSync(env.npm_package_json) ===
      realpathSync(path.join(projectRoot, "package.json"))
    );
  } catch {
    return false;
  }
}

export function isProjectBuildInFlight(projectRoot: string): boolean {
  return activeBuildProjects().has(canonicalProjectKey(projectRoot));
}

/**
 * Run the project's own `build` script. Callers must check
 * `isProjectBuildInFlight` first; the depth ceiling only bounds a chain of
 * distinct projects.
 *
 * A missing build script is a NORMAL outcome, not an error: a plain Express app
 * legitimately has no build step. This is the deliberate divergence from the
 * OpenNext adapter, whose fallback is a bare `next build`. Generic Node has no
 * such universal command, so the safe fallback here is to skip the build and
 * let packaging proceed.
 *
 * Runs no install command — the platform has already installed dependencies —
 * and leaves `process.env` exactly as it found it.
 */
export async function runProjectBuild(
  options: RunProjectBuildOptions,
): Promise<void> {
  const { projectRoot } = options;

  if (!hasBuildScript(path.join(projectRoot, "package.json"))) {
    console.info(
      `No \`build\` script found in ${path.join(projectRoot, "package.json")}; skipping the build step and packaging the project as-is.`,
    );
    return;
  }

  const inFlight = activeBuildProjects();
  const projectKey = canonicalProjectKey(projectRoot);

  const parentDepth = currentBuildDepth();
  const childDepth = parentDepth + 1;
  if (childDepth > MAX_BUILD_DEPTH) {
    throw new ProjectBuildError(
      `Nested Amplify build depth ${childDepth} exceeds the ceiling of ${MAX_BUILD_DEPTH} (${BUILD_DEPTH_ENV}). A chain of project build scripts is invoking the adapter for successively different projects; break the chain so no build script triggers another project's Amplify build.`,
    );
  }

  const manager = detectPackageManager(projectRoot);
  const args = [...runScriptArgs(manager)];
  const command = `${manager} ${args.join(" ")}`;

  const priorActive = process.env[BUILD_ACTIVE_ENV];
  const priorDepth = process.env[BUILD_DEPTH_ENV];

  inFlight.add(projectKey);
  process.env[BUILD_ACTIVE_ENV] = [...inFlight].join("\n");
  process.env[BUILD_DEPTH_ENV] = String(childDepth);

  try {
    await spawnBuild({
      command: manager,
      args,
      projectRoot,
      describedCommand: command,
      env: { ...process.env },
    });
  } finally {
    restoreEnv(BUILD_ACTIVE_ENV, priorActive);
    restoreEnv(BUILD_DEPTH_ENV, priorDepth);
  }
}

interface SpawnBuildRequest {
  readonly command: string;
  readonly args: readonly string[];
  readonly projectRoot: string;
  readonly describedCommand: string;
  readonly env: NodeJS.ProcessEnv;
}

// stdio is inherited so the customer sees their own build output live, in real
// time, rather than a buffered dump after the fact. There is no timeout: a
// long-running build is indistinguishable from a hung one from out here, and
// killing a legitimate slow build would be worse than waiting.
function spawnBuild(request: SpawnBuildRequest): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(request.command, request.args, {
      cwd: request.projectRoot,
      stdio: "inherit",
      env: request.env,
      shell: WINDOWS_CMD_SHIMS_REQUIRE_SHELL,
    });

    child.on("error", (cause: Error) => {
      reject(
        new ProjectBuildError(
          `Failed to start \`${request.describedCommand}\` in ${request.projectRoot}: ${cause.message}`,
        ),
      );
    });

    child.on("exit", (code: number | null, signal: NodeJS.Signals | null) => {
      if (code === 0) {
        resolve();
        return;
      }
      // The exit code is the only success signal that counts. A build script
      // is free to print "Build succeeded" and then exit non-zero; the code
      // decides, never the log text.
      const outcome =
        code === null
          ? `was terminated by signal ${signal ?? "unknown"}`
          : `exited with code ${code}`;
      reject(
        new ProjectBuildError(
          `\`${request.describedCommand}\` ${outcome} in ${request.projectRoot} (package manager: ${request.command}).`,
        ),
      );
    });
  });
}

// True only when package.json defines a non-empty `build` script. An
// unreadable, missing or malformed package.json is treated as having no build
// script rather than as an error, mirroring the tolerant read in the OpenNext
// adapter: the customer's project may legitimately have no build step, and a
// parse failure here must not block packaging.
function hasBuildScript(packageJsonPath: string): boolean {
  try {
    const parsed: unknown = JSON.parse(readFileSync(packageJsonPath, "utf-8"));
    if (typeof parsed !== "object" || parsed === null) {
      return false;
    }
    const { scripts } = parsed as { readonly scripts?: unknown };
    if (typeof scripts !== "object" || scripts === null) {
      return false;
    }
    const { build } = scripts as { readonly build?: unknown };
    return typeof build === "string" && build.trim().length > 0;
  } catch {
    return false;
  }
}

// Canonicalize a project path so the same project referenced through different
// spellings (relative vs absolute, or a symlinked prefix) maps to one recursion
// key. Falls back to the raw path when it cannot be resolved.
function canonicalProjectKey(projectRoot: string): string {
  try {
    return realpathSync(projectRoot);
  } catch {
    return projectRoot;
  }
}

// Parse the in-flight project set from the sentinel (newline-joined paths).
function activeBuildProjects(): Set<string> {
  const raw = process.env[BUILD_ACTIVE_ENV];
  if (!raw) {
    return new Set<string>();
  }
  return new Set(raw.split("\n").filter((entry) => entry.length > 0));
}

// A malformed or absent counter is treated as zero rather than as an error: the
// variable is inherited from an arbitrary parent environment and must never be
// able to break a build by being garbage.
function currentBuildDepth(): number {
  const raw = process.env[BUILD_DEPTH_ENV];
  if (raw === undefined) {
    return 0;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

// Restore an env var to a captured prior value: DELETE it when it was unset
// before, otherwise put the exact original string back. Leaving the literal
// "undefined" behind would poison the guards for every later caller, so the
// delete branch is load-bearing.
function restoreEnv(key: string, priorValue: string | undefined): void {
  if (priorValue === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = priorValue;
  }
}
