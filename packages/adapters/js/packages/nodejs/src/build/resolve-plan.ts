import path from "node:path";

import { unsupportedMultiComputeMessage } from "../classify.js";
import type { AmplifyServerConfig } from "../config/amplify-config.js";
import type { TraceSelection } from "../dependency-trace.js";
import type { PackageServerOptions } from "../index.js";
import type {
  NormalizedServer,
  ServerDeclaration,
  ServersConfig,
} from "../types.js";
import { assertStaticAssetsShape } from "../static-assets.js";
import { normalizeServers } from "../types.js";
import {
  AmplifyBuildConfigError,
  assertEntrypointTraceable,
  assertOutputDirectorySafe,
  assertStaticNotShadowed,
  assertStaticOutsideOutput,
} from "./guards.js";

/**
 * Already-resolved build inputs. The orchestrator decides whether command-line
 * flags or the `amplify.jsonc` block won and hands the winner down, so precedence
 * lives in exactly one place and never here. `servers` is therefore always
 * non-empty on this path, which is why the returned options never carry
 * `servers: undefined` and never re-enable `packageServer`'s inference branch.
 */
export interface BuildPlanInput {
  readonly projectRoot: string;
  /** Declared spelling, resolved against `projectRoot`. */
  readonly outputDirectory: string;
  readonly servers: ReadonlyMap<string, AmplifyServerConfig>;
  /** `false` when `--no-trace` was passed; `undefined` uses the default. */
  readonly trace?: boolean;
  /**
   * Precomputed trace selection, shared with the symlink pre-flight so both
   * passes agree. Forwarded as-is to `packageServer`.
   */
  readonly include?: TraceSelection | null;
}

interface DeclaredStaticAssets {
  readonly serverName: string;
  readonly directory: string;
}

/**
 * Turns resolved build inputs into `PackageServerOptions`, rejecting every
 * customer configuration mistake that packaging would otherwise report late,
 * opaquely, or destructively.
 *
 * The step order is load-bearing and is numbered below. Two orderings in
 * particular are not stylistic:
 *
 * - The multi-`static_directory` rejection runs BEFORE `normalizeServers`,
 *   because `classifyWorkload` (called from `contributeServer`) rejects more
 *   than one server first with a message about "one application
 *   server per deployment plus middleware" that never mentions static output.
 *   Reported in that order, the customer goes looking for the wrong mistake.
 *
 * - `normalizeServers` runs BEFORE the shadowing guard, because it is what
 *   applies the `routes` -> `routePrefixes` default of `["/"]`. The guard
 *   reads `routePrefixes`, so
 *   guarding earlier would silently miss the most common form of the mistake: a
 *   customer who simply omitted `routes` and thereby claimed every path in front
 *   of their own static tree.
 */
export function resolveBuildPlan(input: BuildPlanInput): PackageServerOptions {
  const { projectRoot, outputDirectory, servers, trace, include } = input;

  // (1) The artifact root, absolute. `packageServer` receives this as `outputDir`.
  const outputDir = path.resolve(projectRoot, outputDirectory);

  // (2) and (3)
  const staticAssets = resolveDeclaredStaticAssets(servers);

  // (4) `ServerDeclaration` has no static field, so the per-entry declaration is
  // stripped here rather than passed through.
  const serversConfig = toServersConfig(servers);

  // (5) The destructive-path guard, and the only thing in front of
  // `packageServer`'s unconditional
  // `rmSync(outputDir, { recursive: true, force: true })`. Every declared
  // entrypoint is passed:
  // more than one server is still legal at this point, and a first-entry-only
  // check would let an output directory containing the second server's
  // entrypoint through to the deletion. The declared spelling is passed rather
  // than the absolute path so the rejection quotes what the customer wrote.
  assertOutputDirectorySafe({
    projectRoot,
    outputDirectory,
    entrypoints: Object.values(serversConfig).map(
      (declaration) => declaration.entrypoint,
    ),
    ...(staticAssets === undefined
      ? {}
      : { staticDirectory: staticAssets.directory }),
  });

  // (6) Applies the `["/"]` route default. Server names, entrypoint traversal,
  // and prefix syntax are validated here and are deliberately not re-checked.
  const normalizedServers = normalizeServersOrReject(serversConfig);

  // (6a) Deliberately duplicates `classifyWorkload`'s one-server limit. That one
  // lives inside `packageServer`, which the CLI reaches only AFTER spawning the
  // customer's build, so a config that can never succeed would mutate the
  // workspace first.
  if (normalizedServers.length > 1) {
    throw new AmplifyBuildConfigError(
      unsupportedMultiComputeMessage(null, normalizedServers),
    );
  }

  // (6b) Tracing keeps a TypeScript entrypoint but skips its imports, and would
  // say so only as a warning after the customer build. Rejected here instead;
  // the guard itself skips `--no-trace`.
  for (const server of normalizedServers) {
    assertEntrypointTraceable(server, trace);
  }

  // (7) Both guards return early when no static directory is declared, so the
  // compute-only path reaches them safely.
  if (staticAssets !== undefined) {
    // (7a) Shape only — existence must stay after the build that creates the directory.
    assertStaticAssetsShape(projectRoot, staticAssets.directory);

    for (const server of normalizedServers) {
      if (server.computeName === staticAssets.serverName) {
        assertStaticNotShadowed(server, staticAssets.directory);
      }
    }

    assertStaticOutsideOutput(
      projectRoot,
      staticAssets.directory,
      outputDirectory,
    );
  }

  // (8) `staticAssetsDir` is top-level, not per-server, and is omitted entirely
  // when undeclared: `hasStaticOrigin` keys purely on the key being present,
  // so an explicit `undefined` would still
  // read as declared.
  return {
    projectRoot,
    outputDir,
    servers: serversConfig,
    ...(staticAssets === undefined
      ? {}
      : { staticAssetsDir: staticAssets.directory }),
    ...(trace === undefined ? {} : { trace }),
    ...(include === undefined ? {} : { include }),
  };
}

// `normalizeServers` reports customer mistakes with a plain `Error`, which the
// CLI cannot distinguish from an adapter bug, so it renders with a stack trace.
// Rewrapping (message verbatim) puts it in the same typed class as every other
// rejection here. The predicate is constructor identity, not `instanceof`:
// `instanceof Error` would also swallow a `TypeError` from a real bug.
function normalizeServersOrReject(config: ServersConfig): NormalizedServer[] {
  try {
    return normalizeServers(config);
  } catch (error) {
    if (isPlainError(error)) {
      throw new AmplifyBuildConfigError(error.message);
    }
    throw error;
  }
}

function isPlainError(error: unknown): error is Error {
  return error instanceof Error && error.constructor === Error;
}

/**
 * Steps 2 and 3: the single static declaration, or a rejection naming
 * `static_directory` when more than one server claims to front the static
 * output.
 */
function resolveDeclaredStaticAssets(
  servers: ReadonlyMap<string, AmplifyServerConfig>,
): DeclaredStaticAssets | undefined {
  const declared: DeclaredStaticAssets[] = [];

  for (const [serverName, declaration] of servers) {
    if (declaration.staticDirectory !== undefined) {
      declared.push({ serverName, directory: declaration.staticDirectory });
    }
  }

  if (declared.length > 1) {
    const owners = declared
      .map(({ serverName, directory }) => `"${serverName}" -> "${directory}"`)
      .join(", ");

    throw new AmplifyBuildConfigError(
      `Servers ${owners} each declare a "static_directory", but a deployment has one static asset root. ` +
        "Only one server may front the static output. " +
        'Remove "static_directory" from every server except the one that serves the static site.',
    );
  }

  return declared[0];
}

/**
 * Step 4: the plain `ServersConfig` `packageServer` consumes. Arrays are copied
 * so the returned options never alias the caller's configuration.
 */
function toServersConfig(
  servers: ReadonlyMap<string, AmplifyServerConfig>,
): ServersConfig {
  const config: ServersConfig = {};

  for (const [serverName, declaration] of servers) {
    const entry: ServerDeclaration = { entrypoint: declaration.entrypoint };
    if (declaration.routes !== undefined) {
      entry.routes = [...declaration.routes];
    }
    if (declaration.include !== undefined) {
      entry.include = [...declaration.include];
    }
    config[serverName] = entry;
  }

  return config;
}
