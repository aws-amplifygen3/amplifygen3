import { statSync } from "node:fs";
import path from "node:path";

import type {
  AmplifyConfigResult,
  AmplifyServerConfig,
} from "../config/amplify-config.js";
import {
  assertPackageableSymlinks,
  traceIncludeSet,
} from "../compute-emitter.js";
import { readAmplifyConfig } from "../config/amplify-config.js";
import type { TraceSelection } from "../dependency-trace.js";
import type { PackageServerOptions } from "../index.js";
import { packageServer } from "../index.js";
import { resolveEntrypointModuleSystem } from "../infer-entrypoint.js";
import { assertStaticAssetsPackageable } from "../static-assets.js";
import { toPosixSeparators } from "../types.js";
import { AmplifyBuildConfigError } from "./guards.js";
import { resolveBuildPlan } from "./resolve-plan.js";
import {
  invokedFromOwnBuildScript,
  isProjectBuildInFlight,
  runProjectBuild,
} from "./run-project-build.js";

/**
 * Parsed command-line options. The CLI remaps `parseArgs` output into this
 * shape, so the CLI, this orchestrator, and both test files reference one type.
 */
export interface BuildFlags {
  readonly entrypoint?: string;
  readonly routes?: readonly string[];
  readonly staticDir?: string;
  readonly outputDir?: string;
  readonly serverName?: string;
  /**
   * `--no-trace`. When set, packages the whole project instead of the traced
   * dependency closure. Tracing is on by default and is not configurable from
   * `amplify.jsonc`: opting out is a deliberate per-build action, not project state.
   */
  readonly noTrace?: boolean;
}

export interface RunBuildOptions {
  readonly projectRoot: string;
  readonly flags: BuildFlags;
}

interface ResolvedInputs {
  readonly servers: ReadonlyMap<string, AmplifyServerConfig>;
  readonly outputDirectory: string;
  /**
   * Divergence between the flag and the config output directory, emitted both
   * before the build and again after packaging.
   */
  readonly outputDivergence: string | null;
  /**
   * Resolved `trace` setting: `false` when `--no-trace` was passed, otherwise
   * `undefined` to leave the emitter default (trace and prune).
   */
  readonly trace: boolean | undefined;
}

const DEFAULT_SERVER_NAME = "default";
const DEFAULT_CONFIG_FILENAME = "amplify.jsonc";

/**
 * Build and package the customer's project.
 *
 * Two orderings here are load-bearing, not stylistic:
 *
 * - **Config and flag validation runs BEFORE the customer build.** A mistyped
 *   `static_directory` or a `/`-shadowed route is detectable from the config
 *   alone in milliseconds. Running a multi-minute customer build first and only
 *   then rejecting the config is a worse experience.
 *
 * - **The customer build runs BEFORE `packageServer`.** `resolveStaticAssets`
 *   requires the static directory to exist, and a transpiled entrypoint such as
 *   `dist/server.js` only appears once the customer's build has produced it.
 *
 * Residual window, accepted rather than designed around: the guards run before
 * the customer build, so a build script could in principle change what a
 * validated path means afterwards (replacing `.amplify` with a symlink, say).
 * Re-running the guards afterwards would not close it either, since any check is
 * followed by a gap before use. The blast radius is small — `rmSync` on a
 * top-level symlink removes the link, not the target's contents — and the
 * alternative is an unbounded re-validation loop.
 */
export async function runBuild(options: RunBuildOptions): Promise<void> {
  const { projectRoot, flags } = options;

  if (isProjectBuildInFlight(projectRoot)) {
    console.info(
      `The Amplify adapter is already building ${projectRoot}, so this nested invocation from its build script exits without packaging. The outer invocation packages the project.`,
    );
    return;
  }

  const config = readAmplifyConfig(projectRoot);
  const resolved = resolveInputs(config, flags, projectRoot);

  if (resolved.outputDivergence !== null) {
    console.warn(resolved.outputDivergence);
  }

  if (resolved.servers.size === 0) {
    throw noEntrypointError(projectRoot, config.configPath);
  }

  const basePlan = resolveBuildPlan({
    projectRoot,
    outputDirectory: resolved.outputDirectory,
    servers: resolved.servers,
    ...(resolved.trace === undefined ? {} : { trace: resolved.trace }),
  });

  if (invokedFromOwnBuildScript(projectRoot)) {
    console.info(
      `Started from ${projectRoot}'s own build script, so that script is not run again.`,
    );
  } else {
    await runProjectBuild({ projectRoot });
  }

  assertEntrypointsAreFiles(projectRoot, resolved.servers);
  assertEntrypointScopesResolve(projectRoot, resolved.servers);

  // Trace once, after the customer build has produced any generated entrypoint,
  // and share the result between the symlink pre-flight and the packaging copy.
  // Computing it in both places would risk them disagreeing about which links
  // are in scope; a single set keeps the early rejection and the copy identical.
  const include = await resolveBuildInclude(
    resolved.servers,
    projectRoot,
    resolved.trace,
  );
  const plan: PackageServerOptions = { ...basePlan, include };

  await assertPackageableSymlinks(projectRoot, plan.outputDir, include);
  if (plan.staticAssetsDir !== undefined) {
    await assertStaticAssetsPackageable(
      projectRoot,
      plan.staticAssetsDir,
      plan.outputDir,
    );
  }

  const result = await packageServer(plan);

  console.info(
    `Packaged ${result.classification} (compute: ${result.computeNames.join(", ")}) into ${result.outputDir}.`,
  );

  if (resolved.outputDivergence !== null) {
    console.warn(resolved.outputDivergence);
  }
}

/**
 * Flag-versus-config precedence, resolved here and nowhere else.
 *
 * Precedence is all-or-nothing per concern. `--entrypoint` defines the whole
 * server from flags; without it, the per-server flags have no server to attach
 * to and are rejected. Flags are never merged field-by-field into a
 * config-declared server: with two declared servers there is no defensible
 * answer to which one `--static-dir` attaches to.
 */
function resolveInputs(
  config: AmplifyConfigResult,
  flags: BuildFlags,
  projectRoot: string,
): ResolvedInputs {
  const outputDirectory = flags.outputDir ?? config.outputDirectory;

  return {
    servers: resolveServers(config, flags),
    outputDirectory,
    outputDivergence: describeOutputDivergence(
      config,
      flags,
      outputDirectory,
      projectRoot,
    ),
    // Flag-only: `--no-trace` forces tracing off, and `undefined` otherwise
    // leaves the emitter's trace-and-prune default. There is no config key.
    trace: flags.noTrace === true ? false : undefined,
  };
}

function resolveServers(
  config: AmplifyConfigResult,
  flags: BuildFlags,
): ReadonlyMap<string, AmplifyServerConfig> {
  const { entrypoint } = flags;

  if (entrypoint === undefined) {
    assertNoOrphanedFlags(flags);
    return config.servers;
  }

  if (config.servers.size > 0) {
    const declared = [...config.servers]
      .map(([name, server]) => `"${name}" -> "${server.entrypoint}"`)
      .join(", ");
    console.warn(
      `--entrypoint "${entrypoint}" defines the server entirely from flags, so the "servers" block in ` +
        `${config.configPath ?? DEFAULT_CONFIG_FILENAME} is ignored for this build (it declares ${declared}). ` +
        "Drop --entrypoint to build from the config instead.",
    );
  }

  // Not redundant with `readAmplifyConfig`: flags bypass it entirely.
  const server: AmplifyServerConfig = {
    entrypoint: toPosixSeparators(entrypoint),
    ...(flags.routes === undefined ? {} : { routes: flags.routes }),
    ...(flags.staticDir === undefined
      ? {}
      : { staticDirectory: toPosixSeparators(flags.staticDir) }),
  };

  return new Map([[flags.serverName ?? DEFAULT_SERVER_NAME, server]]);
}

/**
 * `--route`, `--static-dir`, and `--server-name` all describe a server that only
 * `--entrypoint` can create. Rejecting them is deliberate and must not be
 * softened to a silent ignore or a warn-and-proceed: a customer passing
 * `--static-dir public` with the entrypoint in config would otherwise receive a
 * compute-only artifact whose static site never serves, with no diagnostic.
 */
function assertNoOrphanedFlags(flags: BuildFlags): void {
  const orphaned: string[] = [];
  if (flags.routes !== undefined) {
    orphaned.push("--route");
  }
  if (flags.staticDir !== undefined) {
    orphaned.push("--static-dir");
  }
  if (flags.serverName !== undefined) {
    orphaned.push("--server-name");
  }

  if (orphaned.length === 0) {
    return;
  }

  const flagList = orphaned.join(", ");
  const plural = orphaned.length === 1 ? "" : "s";
  throw new AmplifyBuildConfigError(
    `${flagList} describe${orphaned.length === 1 ? "s" : ""} a server, but no --entrypoint was given, so the flag${plural} ` +
      "would have no server to attach to. Either add --entrypoint <path> to define the whole server from flags, " +
      `or move the setting${plural} into the "servers.<name>" block in ${DEFAULT_CONFIG_FILENAME} and drop ${flagList}.`,
  );
}

/**
 * The traced include set for this build, or `null` when tracing is disabled.
 *
 * Exactly one server reaches here — `resolveBuildPlan` rejects more than one —
 * so the set is that server's dependency closure. Computed once so the symlink
 * pre-flight and the packaging copy share it; the compute name is only used to
 * attribute the unresolved-reference warning.
 */
async function resolveBuildInclude(
  servers: ReadonlyMap<string, AmplifyServerConfig>,
  projectRoot: string,
  trace: boolean | undefined,
): Promise<TraceSelection | null> {
  const [entry] = servers.values();
  const [name] = servers.keys();
  if (entry === undefined || name === undefined) {
    // Unreachable: the caller has already rejected an empty server map.
    return null;
  }
  return traceIncludeSet(
    projectRoot,
    entry.entrypoint,
    name,
    trace,
    entry.include,
  );
}

/**
 * The reconciliation notice for a divergent `--output-dir`. This stays a warning
 * rather than the hard error used for orphaned flags: a scratch build to an
 * alternate directory (`--output-dir /tmp/inspect`) is a legitimate deliberate
 * local action, whereas an orphaned `--static-dir` has no coherent meaning.
 */
function describeOutputDivergence(
  config: AmplifyConfigResult,
  flags: BuildFlags,
  outputDirectory: string,
  projectRoot: string,
): string | null {
  if (
    flags.outputDir === undefined ||
    config.configPath === null ||
    config.outputDirectory === flags.outputDir
  ) {
    return null;
  }

  return (
    `--output-dir "${outputDirectory}" overrides "deploy.output_directory": "${config.outputDirectory}" in ${config.configPath}. ` +
    `The artifact is written to ${path.resolve(projectRoot, outputDirectory)}, while a subsequent deploy packages ` +
    `"${config.outputDirectory}", so the two must be reconciled before deploying.`
  );
}

/**
 * The "no entrypoint from either source" error. It lives here because only this
 * layer sees both the config file and the flags.
 */
function noEntrypointError(
  projectRoot: string,
  configPath: string | null,
): AmplifyBuildConfigError {
  const readFrom =
    configPath ?? path.join(projectRoot, DEFAULT_CONFIG_FILENAME);
  const location =
    configPath === null
      ? `no config file was found at ${readFrom}`
      : `${readFrom} declares no "servers"`;

  return new AmplifyBuildConfigError(
    `No server entrypoint was declared: ${location}, and no --entrypoint was passed. ` +
      "Either pass --entrypoint <path>, or declare a server in the config file:\n" +
      '  {\n    "servers": {\n      "default": { "entrypoint": "server.js" }\n    }\n  }',
  );
}

/**
 * Pre-flight for every declared entrypoint, between the customer build and
 * packaging.
 *
 * `packageServer` deletes the output directory (`src/index.ts:185`) before
 * `emitCompute` performs its own equivalent check
 * (`src/compute-emitter.ts:201-206`), so without this pre-flight a bad
 * entrypoint destroys the customer's previous artifact before reporting the
 * mistake. The `isFile` semantics below are byte-for-byte those of
 * `src/compute-emitter.ts:55-61`, which is the check this anticipates:
 * `existsSync` is deliberately NOT used, because it returns true for a directory
 * and the two checks would then disagree on `entrypoint: "dist"` — the natural
 * slip when the customer meant `dist/server.js`. A broken symlink behaves the
 * same way and is covered by the same semantics.
 */
function assertEntrypointsAreFiles(
  projectRoot: string,
  servers: ReadonlyMap<string, AmplifyServerConfig>,
): void {
  for (const [name, server] of servers) {
    const absolute = path.resolve(projectRoot, server.entrypoint);
    if (!isFile(absolute)) {
      throw new AmplifyBuildConfigError(
        `Server "${name}" declares entrypoint "${server.entrypoint}", but ${absolute} is not a file. ` +
          'Point the entrypoint at the server file the build produces (for example "dist/server.js", not "dist").',
      );
    }
  }
}

/**
 * The discarded return is the point: this calls the packager's OWN resolver purely for
 * its `PackageScopeError`, which the packager itself reaches only after the previous
 * artifact is deleted. A copy of the check here could drift from that one.
 */
function assertEntrypointScopesResolve(
  projectRoot: string,
  servers: ReadonlyMap<string, AmplifyServerConfig>,
): void {
  for (const [, server] of servers) {
    resolveEntrypointModuleSystem(projectRoot, server.entrypoint);
  }
}

function isFile(candidate: string): boolean {
  try {
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}
