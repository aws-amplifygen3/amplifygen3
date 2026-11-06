import type { InferenceResult } from "./infer-entrypoint.js";
import { isRootPrefix } from "./routes/prefix.js";
import { DEFAULT_SERVER_NAME, normalizeServers } from "./types.js";
import type { NormalizedServer } from "./types.js";

export type FrameworkName =
  "Next.js" | "Nuxt.js" | "SvelteKit" | "Remix" | "Astro";

/**
 * Middleware is deliberately absent: it is the framework adapter's own
 * `compute/middleware` and `middleware.preCache` manifest section, always legal
 * beside one application server, so it cannot change any decision here. The one
 * cross-adapter hazard is a name collision, which `RESERVED_SERVER_NAMES` blocks
 * at declaration time.
 */
export interface FrameworkBuildOutput {
  name: FrameworkName;
  hasServerCompute: boolean;
}

export interface ClassifyWorkloadInput {
  framework: FrameworkBuildOutput | null;
  servers: NormalizedServer[];
  /** Whether static output exists for the declared server to front. A framework build is one source of this, never the only one. */
  hasStaticOrigin: boolean;
  /** Lazy: inference can reject a package scope, which must not fail a caller that declared its servers. */
  inference: () => InferenceResult;
}

export type WorkloadClassification =
  | {
      kind: "standalone-server";
      server: NormalizedServer;
    }
  | {
      kind: "static-with-api";
      framework: FrameworkBuildOutput | null;
      server: NormalizedServer;
    }
  | {
      kind: "framework-only";
      framework: FrameworkBuildOutput;
    }
  | {
      kind: "unsupported-multi-compute";
      framework: FrameworkBuildOutput | null;
      servers: NormalizedServer[];
      message: string;
    };

export class WorkloadConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkloadConfigurationError";
  }
}

/** Exported so the CLI's earlier rejection reuses this wording instead of copying it. */
export function unsupportedMultiComputeMessage(
  framework: FrameworkBuildOutput | null,
  servers: NormalizedServer[],
): string {
  const serverNames = servers
    .map((server) => `"${server.computeName}"`)
    .join(", ");
  const workload = framework?.hasServerCompute
    ? `${framework.name} server compute and declared server${servers.length === 1 ? "" : "s"} ${serverNames}`
    : `declared servers ${serverNames}`;
  const nativeRoutes = framework
    ? `${framework.name}'s native API routes`
    : "a framework's native API routes";

  return (
    `Cannot deploy ${workload} together. ` +
    "Amplify supports one application server per deployment plus middleware. " +
    `Use ${nativeRoutes}, consolidate into one server, or deploy the API as its own Amplify project.`
  );
}

function unsupported(
  framework: FrameworkBuildOutput | null,
  servers: NormalizedServer[],
): WorkloadClassification {
  return {
    kind: "unsupported-multi-compute",
    framework,
    servers,
    message: unsupportedMultiComputeMessage(framework, servers),
  };
}

function inferredServer(inference: InferenceResult): NormalizedServer {
  if (inference.kind === "ambiguous") {
    throw new WorkloadConfigurationError(
      `Multiple server entrypoint candidates were found: ${inference.candidates.join(", ")}. Declare servers.<name>.entrypoint in amplify.jsonc to select the application server explicitly.`,
    );
  }

  if (inference.kind === "none") {
    throw new WorkloadConfigurationError(
      "No server entrypoint was found. Declare servers.<name>.entrypoint in amplify.jsonc to identify the application server.",
    );
  }

  return normalizeInferredEntrypoint(inference.entrypoint);
}

/**
 * `package.json.main` is customer-authored and may be absolute or escape the
 * project. Unvalidated, `emitCompute` bakes it into the launcher's server entry,
 * where an escaping path collapses to one outside `app/` that no copy ever
 * placed in the artifact — a green build that fails at cold start naming a path
 * the customer never wrote.
 */
function normalizeInferredEntrypoint(entrypoint: string): NormalizedServer {
  try {
    return normalizeServers({ [DEFAULT_SERVER_NAME]: { entrypoint } })[0];
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new WorkloadConfigurationError(
      `Inferred server entrypoint "${entrypoint}" cannot be packaged: ${reason} ` +
        "Declare servers.<name>.entrypoint in amplify.jsonc with a path inside the project.",
    );
  }
}

/**
 * A standalone server has no static origin behind it, so narrowing its prefixes
 * leaves every other path with nothing to serve. Honoring the declaration would
 * emit a deployment with unroutable paths; ignoring it silently gives the
 * customer the opposite of what they asked for.
 */
function assertStandaloneOwnsEveryPath(server: NormalizedServer): void {
  const narrowed = server.routePrefixes.filter(
    (prefix) => !isRootPrefix(prefix),
  );

  if (narrowed.length === 0) {
    return;
  }

  const declared = narrowed.map((prefix) => `"${prefix}"`).join(", ");

  throw new WorkloadConfigurationError(
    `Server "${server.computeName}" declares route prefixes ${declared}, but no static origin serves the paths outside them: no static directory is declared and no framework produced static output. ` +
      `Declare a static directory so it serves the paths outside ${declared}, or remove "routes" — a standalone server owns every path.`,
  );
}

export function classifyWorkload(
  input: ClassifyWorkloadInput,
): WorkloadClassification {
  const { framework, servers } = input;

  if (servers.length > 1) {
    return unsupported(framework, servers);
  }

  if (framework?.hasServerCompute && servers.length === 1) {
    return unsupported(framework, servers);
  }

  if (servers.length === 0) {
    if (framework) {
      return { kind: "framework-only", framework };
    }

    if (input.hasStaticOrigin) {
      throw new WorkloadConfigurationError(
        "Static output was supplied without a declared server, so the server entrypoint would be inferred. " +
          "An inferred server owns every request path, which would leave every static asset unreachable. " +
          'Declare servers.<name> with explicit routes such as ["/api"] so the server owns only its own paths.',
      );
    }

    return {
      kind: "standalone-server",
      server: inferredServer(input.inference()),
    };
  }

  const server = servers[0];
  const frontsStaticOutput = framework !== null || input.hasStaticOrigin;

  if (frontsStaticOutput) {
    return { kind: "static-with-api", framework, server };
  }

  assertStandaloneOwnsEveryPath(server);
  return { kind: "standalone-server", server };
}
