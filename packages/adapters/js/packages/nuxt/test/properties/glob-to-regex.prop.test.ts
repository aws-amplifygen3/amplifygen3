import { describe, it, expect } from "vitest";
import { globToRegex } from "../../src/glob-to-regex.js";

/**
 * Property-style tests for globToRegex.
 * Uses parameterized test cases instead of random generation
 * to validate invariants across a representative set of inputs.
 */

const GLOB_PATTERNS = [
  "/api/**",
  "/blog/*",
  "/_nuxt/**",
  "/assets/*.css",
  "/**/foo/*",
  "/a/b/c",
  "/file.txt",
  "/**",
  "/*",
  "/docs/**/guide",
  "/users/*/profile",
  "/a+b",
  "/a?b",
  "/a$b",
  "/a{b}c",
  "/a(b)c",
  "/a|b",
  "/a[b]c",
  "/a\\b",
];

const LITERAL_PATHS = [
  "/foo",
  "/foo/bar",
  "/foo/bar/baz",
  "/a/b/c/d/e",
  "/my-page",
  "/users/123",
  "/api/v2/items",
];

describe("globToRegex property tests", () => {
  describe("anchoring invariant", () => {
    it.each(GLOB_PATTERNS)(
      "output starts with ^ and ends with $ for %s",
      (pattern) => {
        const result = globToRegex(pattern);
        expect(result.startsWith("^")).toBe(true);
        expect(result.endsWith("$")).toBe(true);
      },
    );
  });

  describe("valid regex invariant", () => {
    it.each(GLOB_PATTERNS)(
      "output compiles as a valid regex for %s",
      (pattern) => {
        const result = globToRegex(pattern);
        expect(() => new RegExp(result)).not.toThrow();
      },
    );
  });

  describe("literal path identity", () => {
    it.each(LITERAL_PATHS)("literal path %s matches itself exactly", (path) => {
      const result = globToRegex(path);
      const re = new RegExp(result);
      expect(re.test(path)).toBe(true);
    });
  });

  describe("** matches multi-segment paths", () => {
    const cases = [
      {
        glob: "/api/**",
        paths: ["/api/users", "/api/users/123", "/api/a/b/c"],
      },
      { glob: "/docs/**", paths: ["/docs/guide", "/docs/guide/intro"] },
      {
        glob: "/_nuxt/**",
        paths: ["/_nuxt/entry.js", "/_nuxt/chunks/deep/file.js"],
      },
    ];

    for (const { glob, paths } of cases) {
      it.each(paths)(`${glob} matches %s`, (testPath) => {
        const re = new RegExp(globToRegex(glob));
        expect(re.test(testPath)).toBe(true);
      });
    }
  });

  describe("* matches single segment only", () => {
    const cases = [
      {
        glob: "/blog/*",
        shouldMatch: ["/blog/post", "/blog/123"],
        shouldNotMatch: ["/blog/a/b", "/blog/a/b/c"],
      },
      {
        glob: "/users/*/profile",
        shouldMatch: ["/users/alice/profile", "/users/123/profile"],
        shouldNotMatch: ["/users/a/b/profile"],
      },
    ];

    for (const { glob, shouldMatch, shouldNotMatch } of cases) {
      it.each(shouldMatch)(`${glob} matches single-segment %s`, (testPath) => {
        const re = new RegExp(globToRegex(glob));
        expect(re.test(testPath)).toBe(true);
      });

      it.each(shouldNotMatch)(
        `${glob} does NOT match multi-segment %s`,
        (testPath) => {
          const re = new RegExp(globToRegex(glob));
          expect(re.test(testPath)).toBe(false);
        },
      );
    }
  });
});
