import { posix, win32 } from "node:path";

import { validateRoutePrefix } from "./routes/prefix.js";

export const SERVER_NAME_PATTERN = /^[a-z][a-z0-9-]*$/;

export const RESERVED_SERVER_NAMES = ["middleware"] as const;

export const DEFAULT_SERVER_NAME = "default";

export interface ServerDeclaration {
  entrypoint: string;
  routes?: string[];
}

export type ServersConfig = Record<string, ServerDeclaration>;

export interface NormalizedServer {
  computeName: string;
  entrypoint: string;
  routePrefixes: string[];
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
  if (!declared || declared.trim().length === 0) {
    throw new Error(`Server "${name}": entrypoint must not be empty.`);
  }

  const entrypoint = toPosixSeparators(declared);

  if (entrypoint.startsWith("/") || WINDOWS_ROOTED_RE.test(entrypoint)) {
    throw new Error(
      `Server "${name}": entrypoint "${declared}" must be a path relative to the project, not a rooted one. Drive letters, UNC shares, and leading slashes are all rejected.`,
    );
  }

  const normalized = normalizePath(entrypoint);
  if (
    normalized.startsWith("..") ||
    normalized.includes("/..") ||
    normalized === ".."
  ) {
    throw new Error(
      `Server "${name}": entrypoint "${declared}" escapes the project directory via parent traversal.`,
    );
  }

  return entrypoint;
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

    return {
      computeName: name,
      entrypoint,
      routePrefixes,
    };
  });
}
