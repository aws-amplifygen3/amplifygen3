/**
 * Prepends baseURL to a pattern if baseURL is not "/" and not empty.
 * Strips trailing slash from baseURL to avoid double slashes.
 */
export function prependBaseURL(pattern: string, baseURL: string): string {
  if (!baseURL || baseURL === "/") {
    return pattern;
  }
  const base = baseURL.endsWith("/") ? baseURL.slice(0, -1) : baseURL;
  return base + pattern;
}
