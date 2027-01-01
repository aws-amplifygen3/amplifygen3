import { posix, win32 } from "node:path";

import { validateRoutePrefix } from "./routes/prefix.js";

export const SERVER_NAME_PATTERN = /^[a-z][a-z0-9-]*$/;

export const RESERVED_SERVER_NAMES = ["middleware"] as const;

export const DEFAULT_SERVER_NAME = "default";

export interface ServerDeclaration {
  entrypoint: string;
  routes?: string[];
  /**
   * Project-relative files or directories packaged with the server beyond its
   * traced dependency closure. Use it for files the code selects at runtime
   * (a template, locale or data file picked from a variable), which no static
   * trace can see. A directory includes its whole subtree.
   */
  include?: readonly string[];
}

export type ServersConfig = Record<string, ServerDeclaration>;

export interface NormalizedServer {
  computeName: string;
  entrypoint: string;
  routePrefixes: string[];
  /** Validated project-relative POSIX paths from the declaration's `include`. */
  includePaths: string[];
}

function validateServerName(name: string): void {
  if (!SERVER_NAME_PATTERN.test(name)) {
    throw new Error(
      `Invalid server name "${name}": must match ${SERVER_NAME_PATTERN} (lowercase, starts with letter, alphanumeric and hyphens only).`,
    );
  }
  if ((RESERVED_SERVER_NAMES as readonly string[]).includes(name)) {
    throw new Error(
      `Invalid server name "${name}": "${name}" is reserved and cannot be used as a server name.`,
    );
  }
}

// No slash required after the colon: `C:x` is drive-relative, and any rooted path
// makes `resolve` and `join` disagree, so the pre-flight would validate a different
// file than `emitCompute` packages.
const WINDOWS_ROOTED_RE = /^(?:[A-Za-z]:|\\)/;

/**
 * Separators only, NOT the full `normalizePath`: that strips rooted markers
 * (`/usr/x` to `usr/x`, `\\srv\share\x` to `srv/share/x`), which would defeat the
 * rooted-path rejection below and let an absolute entrypoint through.
 */
export function toPosixSeparators(candidate: string): string {
  return candidate.split(win32.sep).join(posix.sep);
}

function validateEntrypoint(name: string, declared: string): string {
  return validateProjectRelativePath(name, "entrypoint", declared);
}

function validateProjectRelativePath(
  name: string,
  label: string,
  declared: string,
): string {
  if (!declared || declared.trim().length === 0) {
    throw new Error(`Server "${name}": ${label} must not be empty.`);
  }

  const candidate = toPosixSeparators(declared);

  if (candidate.startsWith("/") || WINDOWS_ROOTED_RE.test(candidate)) {
    throw new Error(
      `Server "${name}": ${label} "${declared}" must be a path relative to the project, not a rooted one. Drive letters, UNC shares, and leading slashes are all rejected.`,
    );
  }

  const normalized = normalizePath(candidate);
  if (
    normalized.startsWith("..") ||
    normalized.includes("/..") ||
    normalized === ".."
  ) {
    throw new Error(
      `Server "${name}": ${label} "${declared}" escapes the project directory via parent traversal.`,
    );
  }

  return candidate;
}

function normalizePath(p: string): string {
  const parts = p.split(/[/\\]/);
  const resolved: string[] = [];
  for (const part of parts) {
    if (part === "." || part === "") continue;
    if (part === "..") {
      if (resolved.length === 0 || resolved[resolved.length - 1] === "..") {
        resolved.push("..");
      } else {
        resolved.pop();
      }
    } else {
      resolved.push(part);
    }
  }
  return resolved.join("/") || ".";
}

export function normalizeServers(config: ServersConfig): NormalizedServer[] {
  const entries = Object.entries(config);
  if (entries.length === 0) {
    throw new Error("Servers configuration must declare at least one server.");
  }

  return entries.map(([name, declaration]) => {
    validateServerName(name);
    const entrypoint = validateEntrypoint(name, declaration.entrypoint);

    if (declaration.routes !== undefined && declaration.routes.length === 0) {
      throw new Error(
        `Server "${name}": "routes" is an empty list, so no request could ever reach this server. Declare at least one prefix such as "/api", or omit "routes" to claim every path.`,
      );
    }

    const routePrefixes = declaration.routes ? [...declaration.routes] : ["/"];

    // Must stay here, not in route construction: routes are only built from
    // prefixes on the static-with-api path, so validating there leaves a
    // standalone server's prefixes unchecked.
    for (const prefix of routePrefixes) {
      validateRoutePrefix(name, prefix);
    }

    const includePaths = (declaration.include ?? []).map((candidate) =>
      validateProjectRelativePath(name, "include entry", candidate),
    );

    return {
      computeName: name,
      entrypoint,
      routePrefixes,
      includePaths,
    };
  });
}
