import { describe, it, expect } from "vitest";
import { replaceAnyCharClass } from "../src/route-regex.js";

describe("replaceAnyCharClass", () => {
  it.each([
    ["a bare any-character class", "[^]", "[\\s\\S]"],
    ["a wildcard group", "([^]+)", "([\\s\\S]+)"],
    ["several classes", "(?:[^]+)/(?:[^]*)", "(?:[\\s\\S]+)/(?:[\\s\\S]*)"],
    ["a class under a lookahead", "(?!\\/b\\/)[^]", "(?!\\/b\\/)[\\s\\S]"],
    ["an ordinary negated class", "[^/]+", "[^/]+"],
    ["no class at all", "^\\/docs$", "^\\/docs$"],
    ["an escaped literal", "\\[\\^\\]", "\\[\\^\\]"],
  ])("rewrites %s", (_name, input, expected) => {
    expect(replaceAnyCharClass(input)).toBe(expected);
  });
});
