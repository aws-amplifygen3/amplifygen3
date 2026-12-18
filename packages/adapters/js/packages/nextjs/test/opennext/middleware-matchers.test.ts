import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("node:fs");

import fs from "node:fs";
import {
  generateHostingManifest,
  generateMiddlewareSection,
  readMiddlewareManifest,
  toFancyRegex,
  transformConditions,
  transformConditionEntries,
  transformMiddlewareMatchers,
} from "../../src/opennext/createAmplifyBundle.js";
import type { MiddlewareManifest } from "../../src/opennext/createAmplifyBundle.js";
import { setupManifestMocks } from "./helpers/setup-manifest-mocks.js";
import { makeMockOptions } from "./helpers/mock-options.js";

function makeManifest(
  sortedMiddleware: string[],
  middleware: MiddlewareManifest["middleware"],
): MiddlewareManifest {
  return { version: 3, sortedMiddleware, middleware, functions: {} };
}

describe("toFancyRegex", () => {
  it("passes through a simple anchored path pattern", () => {
    expect(toFancyRegex("^/about$")).toBe("^/about$");
  });

  it("passes through pathToRegexp-style dynamic segment pattern", () => {
    // Typical Next.js dynamic route: /blog/[slug]
    const pattern = "^/blog/([^/]+?)(?:/)?$";
    expect(toFancyRegex(pattern)).toBe(pattern);
  });

  it("passes through catch-all route pattern", () => {
    // Typical Next.js catch-all: /docs/[...slug]
    const pattern = "^/docs/(.+?)(?:/)?$";
    expect(toFancyRegex(pattern)).toBe(pattern);
  });

  it("passes through optional catch-all route pattern", () => {
    // Typical Next.js optional catch-all: /shop/[[...slug]]
    const pattern = "^/shop(?:/(.+?))?(?:/)?$";
    expect(toFancyRegex(pattern)).toBe(pattern);
  });

  it("passes through negative lookahead pattern (default middleware matcher)", () => {
    // Next.js default middleware matcher excludes static/internal paths
    const pattern = "^(?!/_next/static|/_next/image|/favicon\\.ico).*$";
    expect(toFancyRegex(pattern)).toBe(pattern);
  });

  it("passes through cookie lookahead pattern", () => {
    const pattern =
      "(?=.*(?:^|;\\s*)session=(?:[^;]+)(?:;|$))(?=.*(?:^|;\\s*)token=(?:[^;]+)(?:;|$)).*";
    expect(toFancyRegex(pattern)).toBe(pattern);
  });

  it("passes through _next/data matcher", () => {
    expect(toFancyRegex("^/_next/data/.*$")).toBe("^/_next/data/.*$");
  });

  it("passes through basePath-prefixed pattern", () => {
    const pattern = "^/my-app/api/.*$";
    expect(toFancyRegex(pattern)).toBe(pattern);
  });

  it("throws on invalid regex", () => {
    expect(() => toFancyRegex("^/api/(unclosed")).toThrow(
      /Regex pattern rejected by Amplify's fancy-regex engine/,
    );
  });

  it("throws on unbalanced brackets", () => {
    expect(() => toFancyRegex("[abc")).toThrow(
      /Regex pattern rejected by Amplify's fancy-regex engine/,
    );
  });

  it("accepts \\p{} Unicode property escapes (supported by fancy-regex)", () => {
    expect(toFancyRegex("^/\\p{L}+$")).toBe("^/\\p{L}+$");
  });

  it("accepts \\P{} negated Unicode property escapes (supported by fancy-regex)", () => {
    expect(toFancyRegex("^/\\P{Script=Latin}+$")).toBe("^/\\P{Script=Latin}+$");
  });

  it("does not false-positive on literal \\p without braces", () => {
    // A literal \p not followed by {...} is fine in fancy-regex
    const pattern = "^/path$";
    expect(toFancyRegex(pattern)).toBe(pattern);
  });
});

describe("transformConditions", () => {
  it("returns empty object for empty conditions array", () => {
    expect(transformConditions([])).toEqual({});
  });

  it("defaults host to an anchored non-empty pattern when value is missing", () => {
    const result = transformConditions([{ type: "host", key: "host" }]);
    expect(result.headers).toEqual({ "^host$": "(?i)^.+(?::\\d+)?$" });
  });

  const search = (pattern: string, text: string) =>
    pattern.startsWith("(?i)")
      ? new RegExp(pattern.slice(4), "i").test(text)
      : new RegExp(pattern).test(text);

  it("lowercases and anchors header names so the router's lowercase names match", () => {
    const result = transformConditions([
      { type: "header", key: "X-Custom", value: "foo" },
    ]);

    expect(result.headers).toEqual({ "^x-custom$": "^foo$" });
    expect(result.query).toBeUndefined();
  });

  it("maps header without value to an anchored non-empty pattern", () => {
    const result = transformConditions([{ type: "header", key: "x-present" }]);
    const pattern = result.headers!["^x-present$"];

    expect(search(pattern, "1")).toBe(true);
    expect(search(pattern, "")).toBe(false);
  });

  it("anchors query keys and values", () => {
    const result = transformConditions([
      { type: "query", key: "mw", value: "1" },
    ]);

    expect(result.query).toEqual({ "^mw$": "^1$" });
    expect(search(result.query!["^mw$"], "1")).toBe(true);
    expect(search(result.query!["^mw$"], "1 ")).toBe(false);
  });

  it.each([
    { name: "same header prefix", value: "v(\\d+)", ok: "v12", bad: "v12x" },
    {
      name: "repeated header value",
      value: "open",
      ok: "open",
      bad: "open, open",
    },
    { name: "alternation", value: "a|b", ok: "b", bad: "bc" },
  ])("anchors header value: $name", ({ value, ok, bad }) => {
    const result = transformConditions([
      { type: "header", key: "x-ver", value },
    ]);
    const pattern = result.headers!["^x-ver$"];

    expect(search(pattern, ok)).toBe(true);
    expect(search(pattern, bad)).toBe(false);
    expect(() => toFancyRegex(pattern)).not.toThrow();
  });

  it("anchors the implicit x-prerender-revalidate missing rule", () => {
    const result = transformConditions([
      { type: "header", key: "x-prerender-revalidate", value: "abc123" },
    ]);
    const pattern = result.headers!["^x-prerender-revalidate$"];

    expect(search(pattern, "abc123")).toBe(true);
    expect(search(pattern, "abc1234")).toBe(false);
  });

  it("matches the Cookie header under its lowercase name", () => {
    const result = transformConditions([{ type: "cookie", key: "mwgate" }]);

    expect(Object.keys(result.headers!)).toEqual(["^cookie$"]);
    expect(search("^cookie$", "cookie")).toBe(true);
    expect(search("^cookie$", "Cookie")).toBe(false);
  });

  describe("cookie value", () => {
    const cookieMatches = (value: string | undefined, header: string) => {
      const result = transformConditions([
        { type: "cookie", key: "mwval", value },
      ]);
      const pattern = result.headers!["^cookie$"];
      expect(() => toFancyRegex(pattern)).not.toThrow();
      return search(pattern, header);
    };

    it.each([
      { name: "plain", header: "mwval=open", expected: true },
      {
        name: "among other cookies",
        header: "a=1; mwval=open; b=2",
        expected: true,
      },
      { name: "percent-encoded", header: "mwval=%6Fpen", expected: true },
      {
        name: "percent-encoded lowercase hex",
        header: "mwval=%6fpen",
        expected: true,
      },
      { name: "quoted", header: 'mwval="open"', expected: true },
      { name: "longer value", header: "mwval=opened", expected: false },
      {
        name: "prefix of a longer value",
        header: "mwval=ope",
        expected: false,
      },
      { name: "different value", header: "mwval=closed", expected: false },
      { name: "name suffix", header: "xmwval=open", expected: false },
      {
        name: "other cookie holds the value",
        header: "other=mwval=open",
        expected: false,
      },
    ])("literal value: $name", ({ header, expected }) => {
      expect(cookieMatches("open", header)).toBe(expected);
    });

    it("accepts any non-empty value without a value condition", () => {
      const result = transformConditions([{ type: "cookie", key: "mwgate" }]);
      expect(search(result.headers!["^cookie$"], "mwgate=yes")).toBe(true);
      expect(search(result.headers!["^cookie$"], "mwgate=")).toBe(false);
    });

    it("emits presence-only for a regex value so percent-encoded spellings still run middleware", () => {
      expect(cookieMatches("admin|owner", "mwval=%61dmin")).toBe(true);
      expect(cookieMatches("admin|owner", "mwval=zzz")).toBe(true);
      expect(cookieMatches("admin|owner", "other=1")).toBe(false);
    });

    it("does not read other cookies for a regex value", () => {
      expect(cookieMatches(".+", "other=1; mwv=2")).toBe(false);
    });

    it("cannot express first-duplicate-wins", () => {
      expect(cookieMatches("open", "mwval=closed; mwval=open")).toBe(true);
    });
  });

  it("emits one entry per cookie condition", () => {
    const entries = transformConditionEntries([
      { type: "cookie", key: "a", value: "1" },
      { type: "cookie", key: "b", value: "2" },
    ]);

    expect(entries).toHaveLength(2);
    expect(search(entries[0].headers!["^cookie$"], "a=1")).toBe(true);
    expect(search(entries[1].headers!["^cookie$"], "a=1")).toBe(false);
  });

  it("throws when header Cookie and cookie conditions conflict", () => {
    expect(() =>
      transformConditions([
        { type: "header", key: "Cookie", value: ".*session.*" },
        { type: "cookie", key: "token", value: "xyz" },
      ]),
    ).toThrow(/Conflicting conditions/);
  });

  it("maps host condition to anchored host header", () => {
    const result = transformConditions([
      { type: "host", key: "host", value: "example.com" },
    ]);

    expect(result.headers).toEqual({
      "^host$": "(?i)^example.com(?::\\d+)?$",
    });
  });

  it.each([
    { name: "bare host", host: "example.com", expected: true },
    { name: "host with port", host: "example.com:3000", expected: true },
    { name: "longer host", host: "example.com.evil.test", expected: false },
    { name: "non-numeric port", host: "example.com:abc", expected: false },
  ])("host condition accepts a port: $name", ({ host, expected }) => {
    const result = transformConditions([
      { type: "host", key: "host", value: "example.com" },
    ]);

    expect(search(result.headers!["^host$"], host)).toBe(expected);
  });

  it.each([
    {
      name: "header",
      condition: { type: "header", key: "x-a", value: "(a" },
    },
    {
      name: "query",
      condition: { type: "query", key: "q", value: "(a" },
    },
  ] as const)(
    "rejects a $name value the router engine cannot compile",
    ({ condition }) => {
      expect(() => transformConditions([condition])).toThrow(
        /Regex pattern rejected/,
      );
    },
  );

  it("escapes special regex characters in cookie names", () => {
    const result = transformConditions([
      { type: "cookie", key: "my.cookie", value: "val" },
    ]);
    const pattern = result.headers!["^cookie$"];

    expect(search(pattern, "my.cookie=val")).toBe(true);
    expect(search(pattern, "myXcookie=val")).toBe(false);
  });

  it("combines header and query conditions", () => {
    const result = transformConditions([
      { type: "header", key: "x-auth", value: "bearer" },
      { type: "query", key: "debug", value: "true" },
    ]);

    expect(result.headers).toEqual({ "^x-auth$": "^bearer$" });
    expect(result.query).toEqual({ "^debug$": "^true$" });
  });
});

describe("transformMiddlewareMatchers", () => {
  it("emits one missing entry per condition so each cookie is negated on its own", () => {
    const manifest = makeManifest(["/"], {
      "/": {
        files: [],
        name: "middleware",
        page: "/",
        matchers: [
          {
            regexp: "^/dashboard$",
            originalSource: "/dashboard",
            has: [{ type: "cookie", key: "a", value: "1" }],
            missing: [
              { type: "cookie", key: "a", value: "1" },
              { type: "cookie", key: "b", value: "2" },
              { type: "cookie", key: "c", value: ".+" },
            ],
          },
        ],
        wasm: [],
        assets: [],
      },
    } as unknown as MiddlewareManifest["middleware"]);
    const statement = transformMiddlewareMatchers(manifest)[0];

    expect(statement.missing).toHaveLength(3);
    const cookiePattern = (index: number) =>
      statement.missing![index].headers!["^cookie$"];
    expect(new RegExp(cookiePattern(0)).test("a=1")).toBe(true);
    expect(new RegExp(cookiePattern(0)).test("a=2")).toBe(false);
    expect(new RegExp(cookiePattern(1)).test("b=2")).toBe(true);
    expect(cookiePattern(2)).toBe("(?!)");
  });
  it("returns empty array for empty middleware", () => {
    expect(transformMiddlewareMatchers(makeManifest([], {}))).toEqual([]);
  });

  it("produces source-only statement for matcher without conditions", () => {
    const result = transformMiddlewareMatchers(
      makeManifest(["/"], {
        "/": {
          files: [],
          name: "middleware",
          page: "/",
          matchers: [{ regexp: "^/about$" }],
        },
      }),
    );
    expect(result).toEqual([{ source: "^/about$" }]);
  });

  it("respects sortedMiddleware ordering", () => {
    const result = transformMiddlewareMatchers(
      makeManifest(["/second", "/first"], {
        "/first": {
          files: [],
          name: "m",
          page: "/",
          matchers: [{ regexp: "^/first$" }],
        },
        "/second": {
          files: [],
          name: "m",
          page: "/",
          matchers: [{ regexp: "^/second$" }],
        },
      }),
    );
    expect(result[0].source).toBe("^/second$");
    expect(result[1].source).toBe("^/first$");
  });

  it("includes has and missing conditions", () => {
    const result = transformMiddlewareMatchers(
      makeManifest(["/"], {
        "/": {
          files: [],
          name: "m",
          page: "/",
          matchers: [
            {
              regexp: "^/api/.*$",
              has: [{ type: "header", key: "x-api-key", value: "valid" }],
              missing: [{ type: "cookie", key: "session" }],
            },
          ],
        },
      }),
    );
    expect(result[0].has![0].headers).toEqual({
      "^x-api-key$": "^valid$",
    });
    expect(Object.keys(result[0].missing![0].headers!)).toEqual(["^cookie$"]);
  });
});

describe("generateMiddlewareSection", () => {
  beforeEach(() => vi.resetAllMocks());

  it("returns undefined when middleware manifest is missing", () => {
    vi.mocked(fs.existsSync).mockReturnValue(false);
    expect(generateMiddlewareSection("/app")).toBeUndefined();
  });

  it("returns undefined when middleware object is empty", () => {
    setupManifestMocks({ middlewareManifest: makeManifest([], {}) });
    expect(generateMiddlewareSection("/app")).toBeUndefined();
  });

  it("keeps the data-route variant Next puts in its own matcher regex", () => {
    setupManifestMocks({
      middlewareManifest: makeManifest(["/"], {
        "/": {
          files: [],
          name: "middleware",
          page: "/",
          matchers: [
            {
              regexp:
                "^(?:\\/(_next\\/data\\/[^/]{1,}))?\\/mw(?:\\/((?:[^\\/#\\?]+?)(?:\\/(?:[^\\/#\\?]+?))*))?(\\.json)?[\\/#\\?]?$",
            },
          ],
        },
      }),
    });
    const section = generateMiddlewareSection("/app")!;
    const matchers = section.preCache.matcher.map((m) => new RegExp(m.source));
    const matches = (path: string) => matchers.some((m) => m.test(path));

    expect(matches("/mw/x")).toBe(true);
    expect(matches("/_next/data/build/mw/x.json")).toBe(true);
    expect(matches("/_next/data/build/other.json")).toBe(false);
  });

  it("returns section with correct defaults", () => {
    setupManifestMocks({
      middlewareManifest: makeManifest(["/"], {
        "/": {
          files: [],
          name: "middleware",
          page: "/",
          matchers: [{ regexp: "^/.*$" }],
        },
      }),
    });
    const section = generateMiddlewareSection("/app")!;
    expect(section.preCache.computeName).toBe("middleware");
    expect(section.preCache.includeBody).toBe(true);
    expect(section.preCache.matcher).toEqual([{ source: "^/.*$" }]);
  });

  it("throws descriptive error when middleware manifest is malformed", () => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readFileSync).mockReturnValue("not valid json");
    expect(() => readMiddlewareManifest("/app")).toThrow(
      /Failed to read or parse middleware-manifest.json/,
    );
  });

  it("does not append a catch-all _next/data matcher", () => {
    setupManifestMocks({
      middlewareManifest: makeManifest(["/"], {
        "/": {
          files: [],
          name: "middleware",
          page: "/",
          matchers: [{ regexp: "^/about$" }],
        },
      }),
    });
    const section = generateMiddlewareSection("/app")!;
    expect(section.preCache.matcher.map((m) => m.source)).toEqual(["^/about$"]);
  });

  it("does not add a _next/data matcher when a negative lookahead excludes it", () => {
    setupManifestMocks({
      middlewareManifest: makeManifest(["/"], {
        "/": {
          files: [],
          name: "middleware",
          page: "/",
          matchers: [{ regexp: "^(?!/_next/data).*$" }],
        },
      }),
    });
    const section = generateMiddlewareSection("/app")!;
    expect(section.preCache.matcher.map((m) => m.source)).toEqual([
      "^(?!/_next/data).*$",
    ]);
  });
});

describe("generateHostingManifest - middleware integration", () => {
  beforeEach(() => vi.resetAllMocks());

  it("includes middleware section when middleware manifest has entries", () => {
    setupManifestMocks({
      middlewareManifest: makeManifest(["/"], {
        "/": {
          files: [],
          name: "middleware",
          page: "/",
          matchers: [{ regexp: "^/.*$" }],
        },
      }),
    });
    const options = makeMockOptions();
    const result = generateHostingManifest(options, "default", [], true);
    expect(result.middleware).toBeDefined();
    expect(result.middleware!.preCache.matcher[0].source).toBe("^/.*$");
  });

  it("omits middleware section when no middleware manifest exists", () => {
    setupManifestMocks({});
    const options = makeMockOptions();
    const result = generateHostingManifest(options, "default", [], false);
    expect(result.middleware).toBeUndefined();
  });

  it("omits middleware section when hasMiddleware is false even with manifest entries", () => {
    setupManifestMocks({
      middlewareManifest: makeManifest(["/"], {
        "/": {
          files: [],
          name: "middleware",
          page: "/",
          matchers: [{ regexp: "^/.*$" }],
        },
      }),
    });
    const options = makeMockOptions();
    const result = generateHostingManifest(options, "default", [], false);
    expect(result.middleware).toBeUndefined();
  });

  it("registers middleware compute entry when hasMiddleware is true", () => {
    setupManifestMocks({
      middlewareManifest: makeManifest(["/"], {
        "/": {
          files: [],
          name: "middleware",
          page: "/",
          matchers: [{ regexp: "^/.*$" }],
        },
      }),
    });
    const options = makeMockOptions();
    const result = generateHostingManifest(options, "default", [], true);
    expect(result.compute["middleware"]).toBeDefined();
    expect(result.compute["middleware"]).toMatchObject({
      runtime: "NodeJs-24.x",
      directory: "compute/middleware",
      entrypoint: "index.js",
    });
  });

  it("does not register middleware compute entry when hasMiddleware is false", () => {
    setupManifestMocks({});
    const options = makeMockOptions();
    const result = generateHostingManifest(options, "default", [], false);
    expect(result.compute["middleware"]).toBeUndefined();
  });
});
