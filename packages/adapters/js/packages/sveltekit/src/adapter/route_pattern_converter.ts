import { assertValidRegex } from "@aws-amplifygen3/deployment-manifest/regex";

const REGEX_SPECIAL_CHARS = /[.+^${}|[\]\\]/g;

type SegmentKind = "static" | "param" | "rest" | "optional" | "optional_rest";

interface ParsedSegment {
  kind: SegmentKind;
  value?: string;
}

export function convertRoutePattern(routePath: string): string {
  if (!routePath || typeof routePath !== "string") {
    throw new Error(
      `[sveltekit] Manifest generation failed: Invalid route pattern: must be a non-empty string`,
    );
  }

  validateBrackets(routePath);

  const segments = routePath.split("/");
  const parsed: ParsedSegment[] = [];

  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i];

    if (i === 0 && segment === "") {
      continue;
    }

    if (segment.match(/^\[\[\.\.\.([^\]]+)\]\]$/)) {
      parsed.push({ kind: "optional_rest" });
    } else if (segment.match(/^\[\[([^\].]+)\]\]$/)) {
      parsed.push({ kind: "optional" });
    } else if (segment.match(/^\[\.\.\.([^\]]+)\]$/)) {
      parsed.push({ kind: "rest" });
    } else if (segment.match(/^\[([^\].]+)\]$/)) {
      parsed.push({ kind: "param" });
    } else {
      parsed.push({ kind: "static", value: segment });
    }
  }

  if (parsed.length === 0) {
    return "^/$";
  }

  let result = "";

  for (let i = 0; i < parsed.length; i++) {
    const seg = parsed[i];
    const isFirst = result === "";
    const isLast = i === parsed.length - 1;

    switch (seg.kind) {
      case "static":
        result += "/" + seg.value!.replace(REGEX_SPECIAL_CHARS, "\\$&");
        break;
      case "param":
        result += "/([^/]+)";
        break;
      case "rest":
        result += "/(.+)";
        break;
      case "optional":
        if (isFirst && isLast) {
          result = "/(?:([^/]+))?";
        } else {
          result += "(?:/([^/]+))?";
        }
        break;
      case "optional_rest":
        if (isFirst && isLast) {
          result = "/(?:(.*))?";
        } else {
          result += "(?:/(.*))?";
        }
        break;
    }
  }

  return "^" + result + "$";
}

export function validateRouteRegex(pattern: string): void {
  try {
    assertValidRegex(pattern);
  } catch (err) {
    throw new Error(
      `[sveltekit] Manifest generation failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function validateBrackets(routePath: string): void {
  // Unbalanced brackets are reported as such; counting is one linear pass.
  let open = 0;
  let close = 0;
  for (const ch of routePath) {
    if (ch === "[") open++;
    else if (ch === "]") close++;
  }
  if (open !== close) throw mismatched(routePath);

  // One linear pass over the characters. A valid group is `[name]`,
  // `[...name]`, `[[name]]` or `[[...name]]`, where `name` is non-empty and
  // contains no `]`, and a plain `[name]` contains no `.` either. Anything
  // else involving a bracket is a malformed pattern.
  let i = 0;
  while (i < routePath.length) {
    const ch = routePath[i];
    if (ch === "]") {
      throw invalid(routePath);
    }
    if (ch !== "[") {
      i++;
      continue;
    }
    const optional = routePath[i + 1] === "[";
    let j = i + (optional ? 2 : 1);
    const rest = routePath.startsWith("...", j);
    if (rest) j += 3;
    const nameStart = j;
    while (
      j < routePath.length &&
      routePath[j] !== "]" &&
      routePath[j] !== "["
    ) {
      j++;
    }
    const name = routePath.slice(nameStart, j);
    const closes = optional ? "]]" : "]";
    if (
      name.length === 0 ||
      !routePath.startsWith(closes, j) ||
      (!rest && name.includes("."))
    ) {
      throw invalid(routePath);
    }
    i = j + closes.length;
  }
}

function mismatched(routePath: string): Error {
  return new Error(
    `[sveltekit] Manifest generation failed: Mismatched brackets in route pattern: "${routePath}"`,
  );
}

function invalid(routePath: string): Error {
  return new Error(
    `[sveltekit] Manifest generation failed: Improperly nested brackets in route pattern: "${routePath}"`,
  );
}
