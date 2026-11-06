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
  const openCount = (routePath.match(/\[/g) || []).length;
  const closeCount = (routePath.match(/\]/g) || []).length;

  if (openCount !== closeCount) {
    throw new Error(
      `[sveltekit] Manifest generation failed: Mismatched brackets in route pattern: "${routePath}"`,
    );
  }

  const withoutValidPatterns = routePath
    .replace(/\[\[\.\.\.([^\]]+)\]\]/g, "")
    .replace(/\[\[([^\].]+)\]\]/g, "")
    .replace(/\[\.\.\.([^\]]+)\]/g, "")
    .replace(/\[([^\].]+)\]/g, "");

  if (
    withoutValidPatterns.includes("[") ||
    withoutValidPatterns.includes("]")
  ) {
    throw new Error(
      `[sveltekit] Manifest generation failed: Improperly nested brackets in route pattern: "${routePath}"`,
    );
  }
}
