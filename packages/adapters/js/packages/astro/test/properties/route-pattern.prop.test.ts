import { describe, it, expect } from "vitest";
import { ManifestGenerator } from "../../src/adapter/manifest_generator";

/**
 * Route pattern round-trip
 *
 * For any valid Astro route pattern (static paths like `/about`,
 * parameterized paths like `/blog/[slug]`, rest paths like `/docs/[...path]`,
 * optional paths like `/lang/[[locale]]`), the generated regex SHALL compile
 * without error, and the original literal route path (with parameters replaced
 * by sample values) SHALL match the generated regex.
 */

const generator = new ManifestGenerator("default");

// --- Representative test cases ---

const staticPaths = [
  "/about",
  "/blog",
  "/docs/api/v1",
  "/pricing",
  "/a",
  "/deep/nested/path/here",
  "/with-dashes",
  "/mix123numbers",
];

const parameterizedPaths = [
  { routePath: "/blog/[slug]", concretePath: "/blog/hello" },
  { routePath: "/users/[id]", concretePath: "/users/42" },
  { routePath: "/users/[id]/posts", concretePath: "/users/abc/posts" },
  { routePath: "/a/[b]/c/[d]", concretePath: "/a/x/c/y" },
  { routePath: "/shop/[category]/[item]", concretePath: "/shop/books/novel1" },
  { routePath: "/[lang]/about", concretePath: "/en/about" },
  { routePath: "/api/[version]/users/[id]", concretePath: "/api/v2/users/99" },
];

const restPaths = [
  { routePath: "/docs/[...path]", concretePath: "/docs/getting/started" },
  { routePath: "/files/[...rest]", concretePath: "/files/a/b/c" },
  { routePath: "/api/v1/[...route]", concretePath: "/api/v1/users/list" },
  { routePath: "/catch/[...all]", concretePath: "/catch/x" },
  { routePath: "/deep/nested/[...slug]", concretePath: "/deep/nested/a/b/c/d" },
];

const optionalPaths = [
  {
    routePath: "/lang/[[locale]]",
    concretePath: "/lang/en",
    basePath: "/lang",
  },
  {
    routePath: "/shop/[[category]]",
    concretePath: "/shop/books",
    basePath: "/shop",
  },
  {
    routePath: "/docs/api/[[version]]",
    concretePath: "/docs/api/v2",
    basePath: "/docs/api",
  },
  { routePath: "/site/[[lang]]", concretePath: "/site/fr", basePath: "/site" },
];

// --- Property Tests ---

describe("Route pattern round-trip", () => {
  it("static paths: generated regex compiles and matches the original path", () => {
    for (const routePath of staticPaths) {
      const regex = generator.convertRoutePattern(routePath);
      const compiled = new RegExp(regex);
      expect(compiled.test(routePath)).toBe(true);
    }
  });

  it("parameterized paths: generated regex compiles and matches concrete path", () => {
    for (const { routePath, concretePath } of parameterizedPaths) {
      const regex = generator.convertRoutePattern(routePath);
      const compiled = new RegExp(regex);
      expect(compiled.test(concretePath)).toBe(true);
    }
  });

  it("rest paths: generated regex compiles and matches concrete path", () => {
    for (const { routePath, concretePath } of restPaths) {
      const regex = generator.convertRoutePattern(routePath);
      const compiled = new RegExp(regex);
      expect(compiled.test(concretePath)).toBe(true);
    }
  });

  it("optional paths: generated regex compiles and matches concrete path with optional present", () => {
    for (const { routePath, concretePath } of optionalPaths) {
      const regex = generator.convertRoutePattern(routePath);
      const compiled = new RegExp(regex);
      expect(compiled.test(concretePath)).toBe(true);
    }
  });

  it("optional paths: generated regex also matches path without optional segment", () => {
    for (const { routePath, basePath } of optionalPaths) {
      const regex = generator.convertRoutePattern(routePath);
      const compiled = new RegExp(regex);
      expect(compiled.test(basePath)).toBe(true);
    }
  });
});
