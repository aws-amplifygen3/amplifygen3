/**
 * Route `source` patterns are matched against the platform's canonicalized
 * request path: percent-escapes of RFC 3986 unreserved characters are decoded,
 * every other escape is kept encoded with uppercase hex, raw bytes outside the
 * pchar set are percent-encoded, slash runs collapse, and the trailing slash
 * is never stripped. A pchar sub-delim therefore reaches matching in both
 * spellings (raw when sent raw, encoded when sent encoded), so patterns for
 * those characters must accept either. Everything else has exactly one
 * canonical spelling.
 */

const UNRESERVED = /[A-Za-z0-9\-._~]/;
// pchar minus unreserved and pct-encoded: sub-delims / ":" / "@".
const PCHAR_SPECIAL = /[!$&'()*+,;=:@]/;
const REGEX_SPECIALS = new Set([
  "\\",
  "^",
  "$",
  ".",
  "|",
  "?",
  "*",
  "+",
  "(",
  ")",
  "[",
  "]",
  "{",
  "}",
]);

function encodeChar(char: string): string {
  if (char === "%") return "%25";
  const encoded = encodeURIComponent(char).toUpperCase();
  return encoded === char ? percentEncode(char) : encoded;
}

function percentEncode(char: string): string {
  return [...Buffer.from(char, "utf8")]
    .map((byte) => `%${byte.toString(16).toUpperCase().padStart(2, "0")}`)
    .join("");
}

/** Canonical request-path spelling of a decoded URL path (raw sub-delims). */
export function canonicalPath(decodedPath: string): string {
  let out = "";
  for (const char of decodedPath) {
    if (char === "/" || UNRESERVED.test(char) || PCHAR_SPECIAL.test(char)) {
      out += char;
      continue;
    }
    out += encodeChar(char);
  }
  return out;
}

export function escapeRegex(literal: string): string {
  let out = "";
  for (const char of literal) {
    out += REGEX_SPECIALS.has(char) ? `\\${char}` : char;
  }
  return out;
}

/**
 * Regex fragment matching one decoded URL path in every spelling the
 * platform's canonicalization can present it as.
 */
export function canonicalPathFragment(decodedPath: string): string {
  let out = "";
  for (const char of decodedPath) {
    if (char === "/" || UNRESERVED.test(char)) {
      out += escapeRegex(char);
      continue;
    }
    if (PCHAR_SPECIAL.test(char)) {
      out += `(?:${escapeRegex(char)}|${encodeChar(char)})`;
      continue;
    }
    out += escapeRegex(encodeChar(char));
  }
  return out;
}

/**
 * Normalizes Vite's resolved `base` to a decoded absolute path with leading
 * and trailing slash. Vite uses the base verbatim in built URLs, so browsers
 * request its percent-escapes as written (`/my%20app/` stays `%20`). Decoding
 * here lets the regular canonical encoding reproduce that same spelling
 * instead of double-encoding the `%`. A relative base (`./`, `''`) serves from
 * the root. An absolute URL base serves from the URL's path (the host is
 * CDN-side).
 */
export function normalizeBase(rawBase: string): string {
  let base = rawBase;
  if (/^https?:\/\//.test(base)) {
    base = new URL(base).pathname;
  } else if (base.startsWith("//")) {
    // Scheme-relative CDN base: the host is CDN-side, the path is ours.
    base = new URL(`https:${base}`).pathname;
  }
  if (base === "" || base === "." || base === "./") {
    base = "/";
  }
  if (!base.startsWith("/")) {
    base = `/${base.replace(/^\.\//, "")}`;
  }
  if (!base.endsWith("/")) {
    base += "/";
  }
  return decodePercentRuns(base);
}

/**
 * Decodes runs of valid percent-escapes. Anything that cannot decode cleanly
 * (a stray `%`, broken UTF-8) stays untouched, and so does any run containing
 * `%2F`, because an encoded slash would change the path's segmentation.
 */
export function decodePercentRuns(encoded: string): string {
  return encoded.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
    if (/%2F/i.test(run)) return run;
    try {
      return decodeURIComponent(run);
    } catch {
      return run;
    }
  });
}
