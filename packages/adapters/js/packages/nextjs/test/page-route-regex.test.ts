import { describe, it, expect } from "vitest";
import { assertValidRegex } from "@aws-amplifygen3/deployment-manifest/regex";
import {
  buildComputeRoute as nativeBuildComputeRoute,
  createSlashRedirect as nativeCreateSlashRedirect,
  toRegex as nativeToRegex,
} from "../src/manifest-generator.js";
import {
  buildComputeRoute as opennextBuildComputeRoute,
  createSlashRedirect as opennextCreateSlashRedirect,
  toRegex as opennextToRegex,
  toTrailingSlashRegex as opennextToTrailingSlashRegex,
} from "../src/opennext/adapter/route_transformer.js";

const IMPLEMENTATIONS = [
  {
    name: "native",
    toRegex: nativeToRegex,
    buildComputeRoute: nativeBuildComputeRoute,
    createSlashRedirect: nativeCreateSlashRedirect,
  },
  {
    name: "opennext",
    toRegex: opennextToRegex,
    buildComputeRoute: opennextBuildComputeRoute,
    createSlashRedirect: opennextCreateSlashRedirect,
  },
];

const CATCH_ALL_ROUTES = [
  "/docs/[...slug]",
  "/docs/[[...slug]]",
  "/[...slug]",
  "/[[...slug]]",
  "/[locale]/docs/[...slug]",
];

const ROUTE_CORPUS = [
  ...CATCH_ALL_ROUTES,
  "/",
  "/about",
  "/blog/[slug]",
  "/[a]/[...b]",
  "/[a]/[[...b]]",
  "/a/\\[\\^\\]",
];

const BUILDER_ROUTES = ["/docs/[...slug]", "/docs/[[...slug]]"];

const BUILDER_CONFIGS = [
  {
    name: "no base path, no trailing slash",
    basePath: "",
    trailingSlash: false,
  },
  { name: "no base path, trailing slash", basePath: "", trailingSlash: true },
  {
    name: "base path, no trailing slash",
    basePath: "/base",
    trailingSlash: false,
  },
  { name: "base path, trailing slash", basePath: "/base", trailingSlash: true },
];

function matches(regex: string, urlPath: string): boolean {
  return new RegExp(regex).test(urlPath);
}

describe.each(IMPLEMENTATIONS)("$name toRegex", ({ toRegex }) => {
  it.each(CATCH_ALL_ROUTES)(
    "emits a fancy-regex-valid pattern for %s",
    (route) => {
      const regex = toRegex(route);
      expect(regex).not.toContain("[^]");
      expect(() => assertValidRegex(regex)).not.toThrow();
    },
  );

  it("pins the wildcard encoding", () => {
    expect(toRegex("/docs/[...slug]")).toContain("([\\s\\S]+)");
  });

  it.each([
    ["a nested path", "/docs/[...slug]", "/docs/a/b/c", true],
    ["a single segment", "/docs/[...slug]", "/docs/a", true],
    ["the bare parent", "/docs/[...slug]", "/docs", false],
    ["a sibling prefix", "/docs/[...slug]", "/doc/a", false],
    ["a longer sibling prefix", "/docs/[...slug]", "/docsx/a", false],
    ["optional catch-all, nested", "/docs/[[...slug]]", "/docs/a/b", true],
    ["optional catch-all, single", "/docs/[[...slug]]", "/docs/a", true],
    [
      "optional catch-all, unslashed parent",
      "/docs/[[...slug]]",
      "/docs",
      false,
    ],
    ["optional catch-all, slashed parent", "/docs/[[...slug]]", "/docs/", true],
    [
      "optional catch-all, sibling prefix",
      "/docs/[[...slug]]",
      "/doc/a",
      false,
    ],
    [
      "optional catch-all, longer sibling",
      "/docs/[[...slug]]",
      "/docsx/a",
      false,
    ],
    ["root catch-all, nested", "/[...slug]", "/a/b", true],
    ["mixed dynamic route", "/[a]/[...b]", "/x/y/z", true],
    ["mixed dynamic route, too short", "/[a]/[...b]", "/x", false],
    ["plain dynamic segment", "/blog/[slug]", "/blog/hello", true],
    ["plain dynamic segment, nested", "/blog/[slug]", "/blog/a/b", false],
    ["static route", "/about", "/about", true],
  ])("matches %s", (_name, route, urlPath, expected) => {
    expect(matches(toRegex(route), urlPath)).toBe(expected);
  });

  it.each([
    ["a static route", "/about"],
    ["a plain dynamic route", "/blog/[slug]"],
    ["a literal bracket route", "/a/\\[\\^\\]"],
  ])("leaves %s without any-character classes", (_name, route) => {
    const regex = toRegex(route);
    expect(regex).not.toContain("\\s\\S");
    expect(() => assertValidRegex(regex)).not.toThrow();
  });

  it("keeps a literal [^] in a route escaped", () => {
    expect(toRegex("/a/\\[\\^\\]")).toContain("\\[\\^\\]");
  });

  it("rewrites every wildcard in a route with several", () => {
    const regex = toRegex("/[...a]/x/[...b]");
    expect(regex).not.toContain("[^]");
    expect(regex.split("[\\s\\S]").length - 1).toBeGreaterThanOrEqual(2);
    expect(() => assertValidRegex(regex)).not.toThrow();
  });
});

describe("native and opennext toRegex", () => {
  it.each(ROUTE_CORPUS)("agree on %s", (route) => {
    expect(nativeToRegex(route)).toBe(opennextToRegex(route));
  });
});

describe.each(IMPLEMENTATIONS)(
  "$name route builders",
  ({ buildComputeRoute, createSlashRedirect }) => {
    describe.each(BUILDER_CONFIGS)(
      "with $name",
      ({ basePath, trailingSlash }) => {
        it.each(BUILDER_ROUTES)(
          "buildComputeRoute emits a valid source for %s",
          (route) => {
            const { source } = buildComputeRoute(
              route,
              basePath,
              trailingSlash,
              "compute",
            );
            expect(source).not.toContain("[^]");
            expect(() => assertValidRegex(source)).not.toThrow();
          },
        );

        it.each(BUILDER_ROUTES)(
          "createSlashRedirect emits a valid source for %s",
          (route) => {
            const { source } = createSlashRedirect(
              route,
              basePath,
              trailingSlash,
            );
            expect(source).not.toContain("[^]");
            expect(() => assertValidRegex(source)).not.toThrow();
          },
        );
      },
    );
  },
);

describe("opennext toTrailingSlashRegex", () => {
  it.each([
    ["static route", "/docs", "^(?:\\/docs)(?:\\/$)?\\/$"],
    ["param route", "/docs/[slug]", "^(?:\\/docs\\/([^\\/]+))(?:\\/$)?\\/$"],
  ])("replaces the optional-slash tail of a %s", (_name, route, expected) => {
    expect(opennextToTrailingSlashRegex(opennextToRegex(route), true)).toBe(
      expected,
    );
  });
});
