const ROOT_PREFIX = "/";
const FORBIDDEN_PREFIX_CHARACTERS = /[?#*\s]/;

export class RoutePrefixError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RoutePrefixError";
  }
}

/**
 * Rejects a route prefix that is not an anchored literal path.
 *
 * Called from `normalizeServers` so a malformed prefix is rejected at
 * declaration time. Previously this ran only when building static-with-api
 * routes, so the same `routes: ["not-a-path"]` was rejected for a server
 * fronting static output and accepted for a standalone one.
 */
export function validateRoutePrefix(
  computeName: string,
  declaredPrefix: string,
): void {
  if (declaredPrefix.length === 0) {
    throw new RoutePrefixError(
      `Server "${computeName}": route prefix must not be empty.`,
    );
  }

  if (!declaredPrefix.startsWith("/")) {
    throw new RoutePrefixError(
      `Server "${computeName}": route prefix "${declaredPrefix}" must be a rooted path starting with "/".`,
    );
  }

  if (FORBIDDEN_PREFIX_CHARACTERS.test(declaredPrefix)) {
    throw new RoutePrefixError(
      `Server "${computeName}": route prefix "${declaredPrefix}" must be a literal path without whitespace, wildcards, query, or fragment characters.`,
    );
  }

  const withoutTrailingSlash = stripTrailingSlash(declaredPrefix);
  if (withoutTrailingSlash === ROOT_PREFIX) {
    return;
  }

  for (const segment of withoutTrailingSlash.slice(1).split("/")) {
    if (segment.length === 0) {
      throw new RoutePrefixError(
        `Server "${computeName}": route prefix "${declaredPrefix}" must not contain empty path segments.`,
      );
    }
    if (segment === "." || segment === "..") {
      throw new RoutePrefixError(
        `Server "${computeName}": route prefix "${declaredPrefix}" must not contain relative path segments.`,
      );
    }
  }
}

function stripTrailingSlash(declaredPrefix: string): string {
  return declaredPrefix.length > 1 && declaredPrefix.endsWith("/")
    ? declaredPrefix.slice(0, -1)
    : declaredPrefix;
}

export function normalizePrefix(
  computeName: string,
  declaredPrefix: string,
): string {
  validateRoutePrefix(computeName, declaredPrefix);
  return stripTrailingSlash(declaredPrefix);
}

export function isRootPrefix(declaredPrefix: string): boolean {
  return stripTrailingSlash(declaredPrefix) === ROOT_PREFIX;
}
