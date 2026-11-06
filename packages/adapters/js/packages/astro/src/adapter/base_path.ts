/**
 * Pattern helpers for an app's `base`.
 *
 * A request arrives at the DEPLOYED path while Astro describes its routes without the
 * base, and three things have to agree about that translation: the manifest's routes, the
 * middleware matchers, and the route table middleware attributes a request with.
 *
 * Kept out of manifest_generator.ts because that module loads the fancy-regex binding at
 * import time, which the build-time integration deliberately defers.
 */

/**
 * Escapes a literal pathname for embedding in a route pattern. Anything from user config
 * needs it: an unescaped `.` matches any character, and `+` or `(` breaks the pattern.
 */
export function escapeRegexLiteral(literal: string): string {
  return literal.replace(/[.+*?^${}()|[\]\\]/g, "\\$&");
}

/** Prepend basePath to a regex source that starts with `^`. */
export function prependBasePath(basePath: string, regexSource: string): string {
  if (!basePath) return regexSource;
  return `^${escapeRegexLiteral(basePath)}${regexSource.slice(1)}`;
}

/**
 * The index route of a based app, which answers BOTH `/docs` and `/docs/`.
 *
 * Astro's index pattern is `^\/$`, and prefixing the base gives `^/docs\/$` — leaving the
 * bare base, the URL everything links to, matching nothing.
 */
export function basedIndexPattern(basePath: string): string {
  return `^${escapeRegexLiteral(basePath)}(?:\\/)?$`;
}

/**
 * Every path a based app owns, after the leading `^`: `/docs` and `/docs/about` are its
 * own; `/`, `/favicon.ico` and `/docsxyz` are not.
 */
export function underBase(basePath: string): string {
  return `${escapeRegexLiteral(basePath)}(?:\\/.*)?$`;
}
