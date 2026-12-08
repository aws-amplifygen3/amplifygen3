/**
 * Converts a Nitro glob pattern to an anchored regex string.
 *
 * Conversion rules:
 * - `**` → `.*`  (match any path segments)
 * - `*`  → `[^/]*` (match single path segment)
 * - Regex special characters are escaped in literal segments
 * - Output is anchored with `^` prefix and `$` suffix
 *
 * The function processes the glob token-by-token to avoid
 * double-conversion issues (e.g., `**` must be handled before `*`).
 */
export function globToRegex(glob: string): string {
  return compilePattern(glob, false);
}

/** Nitro patterns have named segments; concrete prerendered paths do not. */
export function routePatternToRegex(pattern: string, baseURL = "/"): string {
  const hasParameters = pattern.split("/").some((part) => /^:\w+$/.test(part));
  const normalized = hasParameters ? pattern.replace(/\/$/, "") : pattern;
  const source = compilePattern(normalized, true).slice(1, -1);
  const base = baseURL === "/" ? "" : baseURL.replace(/\/$/, "");
  return `${globToRegex(base).slice(0, -1)}${source}${hasParameters ? "/?" : ""}$`;
}

/**
 * Nitro names the catch-all of a `[...slug]` handler file (`/api/**:slug`),
 * and its router matches that route exactly like `/api/**`; the name only
 * labels the parameter. For server handler routes only: in a route-rule key,
 * Nitro's rule matcher does not read `**:name` as a catch-all.
 */
export function withoutCatchAllName(route: string): string {
  return route.replace(/\/\*\*:[^/]+$/, "/**");
}

function compilePattern(glob: string, parameters: boolean): string {
  let regex = "";
  let i = 0;

  while (i < glob.length) {
    const char = glob[i];

    if (parameters && char === ":" && (i === 0 || glob[i - 1] === "/")) {
      const end = glob.indexOf("/", i);
      const segmentEnd = end === -1 ? glob.length : end;
      if (/^:\w+$/.test(glob.slice(i, segmentEnd))) {
        i = segmentEnd;
        regex += "[^/]+";
        continue;
      }
    }

    if (char === "*") {
      if (i + 1 < glob.length && glob[i + 1] === "*") {
        // `**` → match any path segments
        if (regex.endsWith("/")) {
          // `/**` — make the slash optional so `/api/**` matches `/api`
          // and mid-pattern `/**/` allows zero-segment matching
          regex = regex.slice(0, -1) + "(/.*)?";
        } else {
          regex += ".*";
        }
        i += 2;
      } else {
        // `*` → match single path segment (no `/`)
        regex += "[^/]*";
        i += 1;
      }
    } else if (isRegexSpecialChar(char)) {
      // Escape regex special characters in literal segments
      regex += "\\" + char;
      i += 1;
    } else {
      regex += char;
      i += 1;
    }
  }

  return "^" + regex + "$";
}

const REGEX_SPECIAL_CHARS = new Set([
  ".",
  "+",
  "?",
  "^",
  "$",
  "{",
  "}",
  "(",
  ")",
  "|",
  "[",
  "]",
  "\\",
]);

function isRegexSpecialChar(char: string): boolean {
  return REGEX_SPECIAL_CHARS.has(char);
}
