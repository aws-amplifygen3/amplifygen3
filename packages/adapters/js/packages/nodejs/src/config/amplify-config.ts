import { readFileSync, statSync } from "node:fs";
import * as path from "node:path";

import type { ParseError } from "jsonc-parser";
import { parse, printParseErrorCode } from "jsonc-parser";

import { toPosixSeparators } from "../types.js";

/**
 * Reads the customer's `amplify.jsonc` (or `amplify.json`) into a typed value for
 * the build command.
 *
 * Two deliberate non-behaviours, both load-bearing:
 *
 * 1. **An absent config file is not an error.** Command-line flags can supply
 *    everything this module would otherwise read, so absence is reported
 *    (`configPath: null`) rather than judged. Only the orchestrator sees both
 *    the file and the flags, so only the orchestrator can decide that there is
 *    "no entrypoint anywhere" — and only it can name both remedies in the
 *    resulting message. A file that EXISTS but is unusable does throw.
 *
 * 2. **No entrypoint is ever inferred here.** Requiring an explicit
 *    `entrypoint` is the point of this reader: `inferServerEntrypoint` reads
 *    only `main` and `type` and never `exports`, so it is blind to modern
 *    packages that omit `main`; it also cannot tell a source entry from a
 *    build-output entry, so a transpiled project whose runtime entry is
 *    `dist/server.js` would be guessed wrong. `packageServer` keeps its own
 *    inference for library and adapter callers; this module does not use it.
 *
 * Server names, entrypoint traversal, and route-prefix syntax are NOT validated
 * here — `normalizeServers` in `../types.js` already owns all of that, and a
 * second validator would eventually disagree with the first.
 */

/** Raised when a config file exists but cannot be read as an Amplify config. */
export class AmplifyConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AmplifyConfigError";
  }
}

/** A single `servers.<name>` entry, converted to camelCase. */
export interface AmplifyServerConfig {
  readonly entrypoint: string;
  readonly routes?: readonly string[];
  readonly staticDirectory?: string;
  /**
   * Project-relative files or directories packaged with the server beyond its
   * traced dependency closure. A directory includes its whole subtree.
   */
  readonly include?: readonly string[];
}

/** The subset of the Amplify config that the build command consumes. */
export interface AmplifyConfigResult {
  /** Absolute path to the file that was read, or `null` when none exists. */
  readonly configPath: string | null;
  readonly outputDirectory: string;
  readonly servers: ReadonlyMap<string, AmplifyServerConfig>;
}

/** Checked in order; the first that exists as a regular file wins. */
const CONFIG_FILENAMES = ["amplify.jsonc", "amplify.json"] as const;

const DEFAULT_OUTPUT_DIRECTORY = ".amplify";

export function readAmplifyConfig(projectRoot: string): AmplifyConfigResult {
  const configPath = locateConfigFile(projectRoot);

  if (configPath === null) {
    return {
      configPath: null,
      outputDirectory: DEFAULT_OUTPUT_DIRECTORY,
      servers: new Map(),
    };
  }

  const root = parseConfigFile(configPath);

  return {
    configPath,
    outputDirectory: readOutputDirectory(root, configPath),
    servers: readServers(root, configPath),
  };
}

function locateConfigFile(projectRoot: string): string | null {
  for (const filename of CONFIG_FILENAMES) {
    const candidate = path.resolve(projectRoot, filename);
    if (isRegularFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

function isRegularFile(candidate: string): boolean {
  try {
    return statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function parseConfigFile(configPath: string): Record<string, unknown> {
  let text: string;
  try {
    text = readFileSync(configPath, "utf8");
  } catch (error) {
    throw new AmplifyConfigError(
      `Failed to read ${configPath}: ${error instanceof Error ? error.message : String(error)}.`,
    );
  }

  const errors: ParseError[] = [];
  const parsed: unknown = parse(text, errors, { allowTrailingComma: true });

  const first = errors[0];
  if (first !== undefined) {
    throw new AmplifyConfigError(
      `Failed to parse ${configPath}: ${printParseErrorCode(first.error)} ` +
        `at offset ${first.offset} (length ${first.length}).`,
    );
  }

  if (!isRecord(parsed)) {
    throw new AmplifyConfigError(
      `Invalid ${configPath}: expected a JSON object at the top level, received ${describeValue(parsed)}.`,
    );
  }

  return parsed;
}

function readOutputDirectory(
  root: Record<string, unknown>,
  configPath: string,
): string {
  const deploy = root["deploy"];
  if (deploy === undefined) {
    return DEFAULT_OUTPUT_DIRECTORY;
  }

  if (!isRecord(deploy)) {
    throw new AmplifyConfigError(
      `Invalid "deploy" in ${configPath}: expected an object, received ${describeValue(deploy)}.`,
    );
  }

  const outputDirectory = deploy["output_directory"];
  if (outputDirectory === undefined) {
    return DEFAULT_OUTPUT_DIRECTORY;
  }

  if (typeof outputDirectory !== "string") {
    throw new AmplifyConfigError(
      `Invalid "deploy.output_directory" in ${configPath}: expected a string, received ${describeValue(outputDirectory)}.`,
    );
  }

  // An empty value is treated as "unset" rather than as an error: it names no
  // directory, so the default is the only sensible reading.
  return outputDirectory.trim().length === 0
    ? DEFAULT_OUTPUT_DIRECTORY
    : outputDirectory;
}

function readServers(
  root: Record<string, unknown>,
  configPath: string,
): ReadonlyMap<string, AmplifyServerConfig> {
  const servers = new Map<string, AmplifyServerConfig>();

  const declared = root["servers"];
  if (declared === undefined) {
    return servers;
  }

  if (!isRecord(declared)) {
    throw new AmplifyConfigError(
      `Invalid "servers" in ${configPath}: expected an object mapping server names to declarations, received ${describeValue(declared)}.`,
    );
  }

  for (const [name, declaration] of Object.entries(declared)) {
    servers.set(name, readServer(name, declaration, configPath));
  }

  return servers;
}

function readServer(
  name: string,
  declaration: unknown,
  configPath: string,
): AmplifyServerConfig {
  if (!isRecord(declaration)) {
    throw new AmplifyConfigError(
      `Invalid server "${name}" in ${configPath}: expected an object declaring an "entrypoint", received ${describeValue(declaration)}.`,
    );
  }

  const entrypoint = declaration["entrypoint"];
  if (typeof entrypoint !== "string" || entrypoint.trim().length === 0) {
    throw new AmplifyConfigError(
      `Server "${name}" in ${configPath} must declare a non-empty string "entrypoint" ` +
        `(received ${describeValue(entrypoint)}). The entrypoint is required and never inferred.`,
    );
  }

  const routes = declaration["routes"];
  if (routes !== undefined && !isStringArray(routes)) {
    throw new AmplifyConfigError(
      `Invalid "routes" for server "${name}" in ${configPath}: expected an array of strings, received ${describeValue(routes)}.`,
    );
  }

  const include = declaration["include"];
  if (include !== undefined && !isStringArray(include)) {
    throw new AmplifyConfigError(
      `Invalid "include" for server "${name}" in ${configPath}: expected an array of project-relative path strings, received ${describeValue(include)}.`,
    );
  }

  const staticDirectory = declaration["static_directory"];
  if (
    staticDirectory !== undefined &&
    (typeof staticDirectory !== "string" || staticDirectory.trim().length === 0)
  ) {
    throw new AmplifyConfigError(
      `Invalid "static_directory" for server "${name}" in ${configPath}: expected a non-empty string, received ${describeValue(staticDirectory)}.`,
    );
  }

  // Normalized here, not in `normalizeServers`: the build pre-flight and the
  // destructive-path guard read THIS type, so a later fix never reaches them and
  // they resolve a different file than the packager.
  //
  // Existence stays unchecked: the entrypoint commonly points into a build output
  // that only exists once the customer build has run.
  return {
    entrypoint: toPosixSeparators(entrypoint),
    ...(routes === undefined ? {} : { routes: [...routes] }),
    ...(include === undefined
      ? {}
      : { include: include.map(toPosixSeparators) }),
    ...(staticDirectory === undefined
      ? {}
      : { staticDirectory: toPosixSeparators(staticDirectory) }),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is readonly string[] {
  return (
    Array.isArray(value) && value.every((entry) => typeof entry === "string")
  );
}

/** Human-readable type name used in error messages. */
function describeValue(value: unknown): string {
  if (value === null) {
    return "null";
  }
  if (value === undefined) {
    return "no value";
  }
  if (Array.isArray(value)) {
    return "an array";
  }
  return `a ${typeof value}`;
}
