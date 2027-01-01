import { statSync } from "node:fs";

import type {
  ManagedCompute,
  RouteConfiguration,
} from "@aws-amplifygen3/deployment-manifest";

import {
  classifyWorkload,
  WorkloadConfigurationError,
  type FrameworkBuildOutput,
} from "./classify.js";
import { emitCompute } from "./compute-emitter.js";
import type { TraceSelection } from "./dependency-trace.js";
import {
  inferServerEntrypoint,
  resolveEntrypointModuleSystem,
} from "./infer-entrypoint.js";
import { buildStandaloneRoutes } from "./routes/standalone.js";
import { buildApiPrefixRoutes } from "./routes/static-with-api.js";
import {
  normalizeServers,
  type NormalizedServer,
  type ServersConfig,
} from "./types.js";

export interface ContributeServerOptions {
  readonly projectRoot: string;
  /**
   * Artifact root the calling adapter already created and owns. This call
   * writes only inside `<outputDir>/compute/<computeName>/`.
   */
  readonly outputDir: string;
  readonly servers?: ServersConfig;
  /** The caller's own build output, or `null` when it produced none. */
  readonly framework?: FrameworkBuildOutput | null;
  /** Set when the caller serves static output the declared server fronts, without a framework build. */
  readonly hasStaticOrigin?: boolean;
  /**
   * When `false`, packages the whole project instead of the traced dependency
   * closure. Escape hatch for a project whose real dependencies a static trace
   * cannot see. Defaults to `true` (trace and prune). Ignored when `include` is
   * supplied.
   */
  readonly trace?: boolean;
  /**
   * A precomputed trace selection to use as-is (see
   * `EmitComputeOptions.include`). When omitted, it is derived from `trace`. The
   * build orchestrator supplies this so its symlink pre-flight and the copy share
   * one trace.
   */
  readonly include?: TraceSelection | null;
  /**
   * Extra Node resolution conditions the deployed runtime enables (see
   * `EmitComputeOptions.runtimeConditions`): the calling adapter's declared
   * runtime contract, so conditional `exports`/`imports` branches trace the
   * way that runtime resolves them.
   */
  readonly runtimeConditions?: readonly string[];
  /**
   * The contributor condition sets the union above was built from (see
   * `EmitComputeOptions.runtimeConditionGroups`).
   */
  readonly runtimeConditionGroups?: readonly (readonly string[])[];
  /**
   * The working directory the application expects, app-root-relative POSIX
   * (see `EmitComputeOptions.workingDirectory`).
   */
  readonly workingDirectory?: string;
  /**
   * Further directories guaranteed to exist in the artifact (see
   * `EmitComputeOptions.applicationDirectories`).
   */
  readonly applicationDirectories?: readonly string[];
}

/**
 * Plain data for the caller to compose into the manifest it owns.
 *
 * `compute` merges into the manifest's `compute` map. Prefix `routes` go
 * **ahead of** the caller's static catch-all, because route matching is
 * first-match-wins, both in hosting and in the local emulator. A root route
 * (`"/"`) goes after the caller's static plan (see `buildContributionRoutes`).
 */
export interface ServerContribution {
  readonly compute: Record<string, ManagedCompute>;
  readonly routes: RouteConfiguration[];
  readonly computeNames: string[];
}

/** The two workloads this package can contribute a compute for. */
export type ContributableKind = "standalone-server" | "static-with-api";

export interface ResolvedContribution {
  readonly kind: ContributableKind;
  readonly server: NormalizedServer;
}

export interface ResolveContributionInput {
  readonly projectRoot: string;
  readonly servers?: ServersConfig;
  readonly framework?: FrameworkBuildOutput | null;
  readonly hasStaticOrigin?: boolean;
}

function assertNever(classification: never): never {
  throw new Error(
    `Unhandled workload classification: ${JSON.stringify(classification)}`,
  );
}

function frameworkOnlyError(
  framework: FrameworkBuildOutput,
): WorkloadConfigurationError {
  return new WorkloadConfigurationError(
    `${framework.name} produces its own server output, so it is packaged by the ${framework.name} adapter rather than the generic server packager. ` +
      `Declare servers.<name>.entrypoint in amplify.jsonc only when deploying a plain Node server instead of ${framework.name}.`,
  );
}

/**
 * Resolves which server this package contributes, before any filesystem write.
 *
 * Both entry points share this so an unsupported workload — notably a caller
 * whose own build already produces a server compute — fails identically and
 * with the same message, rather than silently yielding a second compute entry.
 */
export function resolveContribution(
  input: ResolveContributionInput,
): ResolvedContribution {
  const servers = input.servers ? normalizeServers(input.servers) : [];
  const classification = classifyWorkload({
    framework: input.framework ?? null,
    servers,
    hasStaticOrigin: input.hasStaticOrigin ?? false,
    inference: () => inferServerEntrypoint(input.projectRoot),
  });

  switch (classification.kind) {
    case "standalone-server":
      return { kind: "standalone-server", server: classification.server };
    case "static-with-api":
      return { kind: "static-with-api", server: classification.server };
    case "framework-only":
      throw frameworkOnlyError(classification.framework);
    case "unsupported-multi-compute":
      throw new WorkloadConfigurationError(classification.message);
    default:
      return assertNever(classification);
  }
}

/**
 * Routes for one resolved server, in the order the caller must keep them.
 *
 * A standalone server owns every path. A server fronting static output owns
 * only its declared prefixes. Without a root route the returned list carries
 * no catch-all, and the caller's own static route remains the fallback and
 * must stay last. A root route (`"/"`) may be declared alongside prefixes
 * here, because the caller composes the routes around its own static plan.
 * The prefix routes must go before that plan and the root route after it.
 */
export function buildContributionRoutes(
  resolved: ResolvedContribution,
): RouteConfiguration[] {
  switch (resolved.kind) {
    case "standalone-server":
      return buildStandaloneRoutes(resolved.server);
    case "static-with-api":
      return buildApiPrefixRoutes(resolved.server, {
        rootComposesWithPrefixes: true,
      });
    default:
      return assertNever(resolved.kind);
  }
}

/**
 * Rejects an output directory this call would otherwise have to create.
 *
 * A contributing caller has already produced its artifact root as part of its
 * own build, so a missing root means the call site is wrong rather than that a
 * directory is missing. Creating it here would make this package a second
 * owner of a lifecycle it must not participate in.
 */
function assertCallerOutputDirectory(outputDir: string): void {
  let stats: ReturnType<typeof statSync>;
  try {
    stats = statSync(outputDir);
  } catch {
    throw new WorkloadConfigurationError(
      `The caller's output directory "${outputDir}" does not exist. ` +
        "contributeServer writes only inside <outputDir>/compute/ and never creates, clears, or recreates the output directory; " +
        "create it as part of your own build before contributing a server.",
    );
  }

  if (!stats.isDirectory()) {
    throw new WorkloadConfigurationError(
      `The caller's output directory "${outputDir}" is not a directory.`,
    );
  }
}

async function emitContribution(
  options: ContributeServerOptions,
  server: NormalizedServer,
): Promise<Record<string, ManagedCompute>> {
  const { projectRoot } = options;
  const { computeName, entrypoint } = server;

  const compute = await emitCompute({
    projectRoot,
    outputDir: options.outputDir,
    computeName,
    serverEntry: entrypoint,
    moduleSystem: resolveEntrypointModuleSystem(projectRoot, entrypoint),
    trace: options.trace,
    includePaths: server.includePaths,
    runtimeConditions: options.runtimeConditions,
    ...(options.runtimeConditionGroups === undefined
      ? {}
      : { runtimeConditionGroups: options.runtimeConditionGroups }),
    ...(options.workingDirectory === undefined
      ? {}
      : { workingDirectory: options.workingDirectory }),
    ...(options.applicationDirectories === undefined
      ? {}
      : { applicationDirectories: options.applicationDirectories }),
    ...(options.include === undefined ? {} : { include: options.include }),
  });

  return { [computeName]: compute };
}

/**
 * Contributes one server compute to an artifact directory the caller owns.
 *
 * Intended for a framework or static adapter calling from inside its own build
 * hook, once its own output already exists. Ownership is strict:
 *
 * - **The caller owns `deployment-manifest.json`.** This call never reads,
 *   writes, merges, or deletes it, and returns plain data to compose instead.
 * - **The caller owns the output directory lifecycle.** This call writes only
 *   inside `<outputDir>/compute/<computeName>/` and never creates, clears, or
 *   recreates `outputDir` itself.
 * - **Prefix `routes` must be inserted ahead of the caller's static
 *   catch-all**, since matching is first-match-wins. A root route (`"/"`)
 *   goes after the caller's static plan.
 * - **Route prefixes are preserved verbatim.** A prefix is anchored, never
 *   rewritten, so the customer's server receives `/api/users` exactly as sent.
 *
 * Rejects a caller whose own build already produces a server compute: Amplify
 * supports one application server per deployment plus middleware.
 */
export async function contributeServer(
  options: ContributeServerOptions,
): Promise<ServerContribution> {
  const resolved = resolveContribution(options);
  const routes = buildContributionRoutes(resolved);

  assertCallerOutputDirectory(options.outputDir);

  return {
    compute: await emitContribution(options, resolved.server),
    routes,
    computeNames: [resolved.server.computeName],
  };
}
