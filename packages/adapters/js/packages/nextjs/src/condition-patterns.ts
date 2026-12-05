import { replaceAnyCharClass } from "./route-regex.js";

const LITERAL_COOKIE_VALUE = /^[\x20-\x7e]+$/;
const REGEX_SYNTAX = /[.*+?^${}()|[\]\\";%]/;
const NEVER_MATCH = "(?!)";
const ANY_COOKIE_VALUE = "[^;]*";
const PRESENT_COOKIE_VALUE = String.raw`(?:[^;\s"]|"(?:[^;"][^;]|"\s*[^;\s]))[^;]*`;

export function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function anchorHeaderName(name: string): string {
  return `^${escapeRegex(name.toLowerCase())}$`;
}

export function anchorKey(name: string): string {
  return `^${escapeRegex(name)}$`;
}

export const COOKIE_HEADER_KEY = anchorHeaderName("cookie");

export function anchorValue(value: string): string {
  return `^${replaceAnyCharClass(value)}$`;
}

function hasAnchorOutsideClass(pattern: string): boolean {
  let inClass = false;
  for (let i = 0; i < pattern.length; i += 1) {
    const char = pattern[i];
    if (char === "\\") {
      i += 1;
    } else if (inClass) {
      inClass = char !== "]";
    } else if (char === "[") {
      inClass = true;
    } else if (char === "^" || char === "$") {
      return true;
    }
  }
  return false;
}

export function anchorHostValue(value: string, negated: boolean): string {
  const stripped = value.replace(/^\^/, "").replace(/(?<!\\)\$$/, "");
  if (hasAnchorOutsideClass(stripped)) {
    console.warn(
      `Middleware matcher host condition '${value}' has anchors inside the pattern, so middleware runs more often than Next would run it.`,
    );
    return negated ? NEVER_MATCH : "(?i)^.+(?::\\d+)?$";
  }
  return `(?i)^${replaceAnyCharClass(stripped)}(?::\\d+)?$`;
}

function isLiteralCookieValue(value: string): boolean {
  return (
    LITERAL_COOKIE_VALUE.test(value) &&
    !REGEX_SYNTAX.test(value) &&
    value === value.trim()
  );
}

function warnRegexCookie(name: string, kind: "has" | "missing"): void {
  console.warn(
    `Middleware matcher ${kind} condition on cookie '${name}' has a regex value, so middleware runs more often than Next would run it.`,
  );
}

function literalCookieValuePattern(value: string): string {
  const chars = Array.from(value).map((char) => {
    const hex = char.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0");
    const lastDigit = Array.from(
      new Set([hex[1].toLowerCase(), hex[1].toUpperCase()]),
    ).join("");
    return `(?:${escapeRegex(char)}|%${hex[0]}[${lastDigit}])`;
  });
  const pattern = chars.join("");
  return `(?:"${pattern}"|${pattern})`;
}

function firstCookiePair(name: string, valuePattern: string): string {
  const escaped = escapeRegex(name);
  return `^(?:(?!\\s*${escaped}\\s*=)[^;]*;)*\\s*${escaped}\\s*=\\s*${valuePattern}\\s*(?:;|$)`;
}

function cookiePair(name: string, valuePattern: string): string {
  return `(?:^|;\\s*)${escapeRegex(name)}\\s*=\\s*${valuePattern}\\s*(?:;|$)`;
}

export function hasCookiePattern(
  name: string,
  value: string | undefined,
): string {
  if (value === undefined || value === "") {
    return cookiePair(name, PRESENT_COOKIE_VALUE);
  }
  if (isLiteralCookieValue(value)) {
    return cookiePair(name, literalCookieValuePattern(value));
  }
  warnRegexCookie(name, "has");
  return cookiePair(name, ANY_COOKIE_VALUE);
}

export function missingCookiePattern(
  name: string,
  value: string | undefined,
): string {
  if (value === undefined || value === "") {
    return firstCookiePair(name, PRESENT_COOKIE_VALUE);
  }
  if (isLiteralCookieValue(value)) {
    return firstCookiePair(name, literalCookieValuePattern(value));
  }
  warnRegexCookie(name, "missing");
  return NEVER_MATCH;
}

export function assignOnce(
  target: Record<string, string>,
  key: string,
  pattern: string,
): void {
  if (key in target) {
    throw new Error(
      `Conflicting conditions: more than one condition on '${key}' in one has/missing entry. ` +
        "Use transformConditionEntries to emit one entry per condition.",
    );
  }
  target[key] = pattern;
}

export function presenceOr(
  value: string | undefined,
  fallback: string,
): string {
  return value === undefined || value === "" ? fallback : value;
}
