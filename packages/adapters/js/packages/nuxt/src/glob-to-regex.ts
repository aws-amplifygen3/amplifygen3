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
  let regex = "";
  let i = 0;

  while (i < glob.length) {
    const char = glob[i];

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
