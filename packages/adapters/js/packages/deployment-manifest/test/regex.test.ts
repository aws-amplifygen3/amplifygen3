import { describe, it, expect } from "vitest";
import { assertValidRegex } from "../src/regex.js";

describe("assertValidRegex", () => {
  it.each([
    "^/.*$",
    "^/api/(?<id>[^/]+)$",
    "^(?!/_astro/)(?!.*\\.[^/]*$).*$",
    "(?<=/a)b",
    "(a)\\1",
    "^/\\p{L}+$",
  ])("accepts `%s`", (pattern) => {
    expect(() => assertValidRegex(pattern)).not.toThrow();
  });

  it.each(["^/api/(unclosed", "[abc"])("rejects `%s`", (pattern) => {
    expect(() => assertValidRegex(pattern)).toThrow(
      `Regex pattern rejected by Amplify's fancy-regex engine: "${pattern}" — `,
    );
  });
});
