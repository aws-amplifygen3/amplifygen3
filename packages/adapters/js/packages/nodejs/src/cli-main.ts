import path from "node:path";
import { parseArgs } from "node:util";

import type { BuildFlags, RunBuildOptions } from "./build/build.js";
import { runBuild } from "./build/build.js";
import { AmplifyBuildConfigError } from "./build/guards.js";
import { ProjectBuildError } from "./build/run-project-build.js";
import { WorkloadConfigurationError } from "./classify.js";
import { AmplifyConfigError } from "./config/amplify-config.js";
import { TraceParseError } from "./dependency-trace.js";
import { PackageScopeError } from "./infer-entrypoint.js";
import { RoutePrefixError } from "./routes/static-with-api.js";
import { StaticAssetsError } from "./static-assets.js";

export const USAGE = `Usage: adapter-nodejs build [project-root] [options]

Builds and packages a Node.js server project into an Amplify deployment artifact.
The project root defaults to the current working directory.

Options:
  --entrypoint <path>   Server entry file, relative to the project root. Defines
                        the whole server from flags; a "servers" block in
                        amplify.jsonc is then ignored.
  --route <prefix>      Route prefix the server serves. Repeatable. Requires
                        --entrypoint.
  --static-dir <path>   Static output directory. Requires --entrypoint.
  --server-name <name>  Compute name for the server. Requires --entrypoint.
  --output-dir <path>   Artifact directory. Overrides "deploy.output_directory".
  --no-trace            Package the whole project instead of only the traced
                        dependency closure. Use when a runtime-built
                        require/import hides a real dependency from static
                        analysis.
  --verbose             Print the full stack trace for any failure.
  -h, --help            Print this help and exit.`;

const BUILD_VERB = "build";
const MAX_POSITIONALS = 2;

/** A malformed command line: reported with usage, never as a stack trace. */
class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CliUsageError";
  }
}

// `verbose` is kept out of `BuildFlags` on purpose: it selects how a failure is
// rendered, never what gets built, so `runBuild` cannot observe it.
interface CliBuildRequest {
  readonly build: RunBuildOptions;
  readonly verbose: boolean;
}

export async function runCli(argv: readonly string[]): Promise<number> {
  let request: CliBuildRequest | "help";

  try {
    request = parseCliArgs(argv);
  } catch (error) {
    if (error instanceof CliUsageError) {
      console.error(error.message);
      console.error(USAGE);
      return 1;
    }
    throw error;
  }

  if (request === "help") {
    console.log(USAGE);
    return 0;
  }

  try {
    await runBuild(request.build);
    return 0;
  } catch (error) {
    // The one correct catch-all. The six expected customer conditions listed in
    // EXPECTED_CUSTOMER_ERROR_TYPES reach the customer through here as their
    // message alone; anything else is an adapter bug and keeps its stack.
    console.error(renderFailure(error, request.verbose));
    return 1;
  }
}

function parseCliArgs(argv: readonly string[]): CliBuildRequest | "help" {
  const { values, positionals } = parseOrThrowUsage(argv);

  if (values.help === true) {
    return "help";
  }

  assertPositionals(positionals);

  const flags: BuildFlags = {
    entrypoint: values.entrypoint,
    routes: values.route,
    staticDir: values["static-dir"],
    outputDir: values["output-dir"],
    serverName: values["server-name"],
    // Left undefined (not false) when absent so it round-trips as "unset" like
    // every other optional flag; `runBuild` reads `noTrace === true`.
    noTrace: values["no-trace"],
  };

  const requestedRoot = positionals[1];

  return {
    build: {
      projectRoot:
        requestedRoot === undefined
          ? process.cwd()
          : path.resolve(process.cwd(), requestedRoot),
      flags,
    },
    verbose: values.verbose === true,
  };
}

/**
 * `strict: true` makes `parseArgs` throw on an unknown flag or a flag missing
 * its value. Those are customer typos, so the throw is converted into a usage
 * error rather than surfacing as a stack trace.
 */
function parseOrThrowUsage(argv: readonly string[]) {
  try {
    return parseArgs({
      args: [...argv],
      allowPositionals: true,
      strict: true,
      options: {
        entrypoint: { type: "string" },
        route: { type: "string", multiple: true },
        "static-dir": { type: "string" },
        "output-dir": { type: "string" },
        "server-name": { type: "string" },
        "no-trace": { type: "boolean" },
        verbose: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    } as const);
  } catch (error) {
    if (error instanceof Error) {
      throw new CliUsageError(error.message);
    }
    throw error;
  }
}

/**
 * The verb is required and must be exactly `build`. Tolerating a missing or
 * misspelled verb the way the OpenNext adapter does would read a typo as a
 * directory path and report a confusing "config not found" instead.
 */
function assertPositionals(positionals: readonly string[]): void {
  const verb = positionals[0];

  if (verb === undefined) {
    throw new CliUsageError("Missing command. The only command is `build`.");
  }

  if (verb !== BUILD_VERB) {
    throw new CliUsageError(
      `Unknown command "${verb}". The only command is \`build\`.`,
    );
  }

  if (positionals.length > MAX_POSITIONALS) {
    const extra = positionals
      .slice(MAX_POSITIONALS)
      .map((value) => `"${value}"`)
      .join(", ");
    throw new CliUsageError(
      `\`build\` accepts one optional project root, but received ${extra} as well.`,
    );
  }
}

// Reachable by mistyping a config. A trace for these only leaks the build
// machine's absolute paths, so membership here means "message alone". Anything
// absent is an adapter bug whose trace support needs.
const EXPECTED_CUSTOMER_ERROR_TYPES = [
  AmplifyBuildConfigError,
  ProjectBuildError,
  AmplifyConfigError,
  PackageScopeError,
  RoutePrefixError,
  WorkloadConfigurationError,
  StaticAssetsError,
  TraceParseError,
] as const;

function renderFailure(error: unknown, verbose: boolean): string {
  if (!(error instanceof Error)) {
    return String(error);
  }

  if (!verbose && isExpectedCustomerError(error)) {
    return error.message;
  }

  return error.stack ?? error.message;
}

function isExpectedCustomerError(error: Error): boolean {
  return EXPECTED_CUSTOMER_ERROR_TYPES.some((type) => error instanceof type);
}
