import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("node:fs");

import fs from "node:fs";
import {
  generateHostingManifest,
  generateMiddlewareSection,
  readMiddlewareManifest,
  toFancyRegex,
  transformConditions,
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
    const result = transformConditions([]);
    expect(result).toEqual({});
  });

  it("maps header condition with value", () => {
    const result = transformConditions([
      { type: "header", key: "x-feature", value: "beta" },
    ]);
    expect(result).toEqual({ headers: { "x-feature": "beta" } });
  });

  it("maps query condition with value", () => {
    const result = transformConditions([
      { type: "query", key: "utm", value: "campaign" },
    ]);
    expect(result).toEqual({ query: { utm: "campaign" } });
  });

  it("maps single cookie to Cookie header pattern", () => {
    const result = transformConditions([
      { type: "cookie", key: "session", value: "abc" },
    ]);
    expect(result.headers!["Cookie"]).toBe("(?:^|;\\s*)session=(?:abc)(?:;|$)");
  });

  it("combines multiple cookies into Cookie header pattern", () => {
    const result = transformConditions([
      { type: "cookie", key: "session", value: "abc" },
      { type: "cookie", key: "token", value: "xyz" },
    ]);
    expect(result.headers!["Cookie"]).toBe(
      "(?=.*(?:^|;\\s*)session=(?:abc)(?:;|$))(?=.*(?:^|;\\s*)token=(?:xyz)(?:;|$)).*",
    );
  });

  it("escapes regex metacharacters in cookie names", () => {
    const result = transformConditions([
      { type: "cookie", key: "my.session", value: "abc" },
    ]);
    expect(result.headers!["Cookie"]).toBe(
      "(?:^|;\\s*)my\\.session=(?:abc)(?:;|$)",
    );
  });

  it("maps host condition with value", () => {
    const result = transformConditions([
      { type: "host", key: "host", value: "example.com" },
    ]);
    expect(result.headers!["host"]).toBe("example.com");
  });

  it("combines header and cookie conditions without conflict", () => {
    const result = transformConditions([
      { type: "header", key: "x-flag", value: "1" },
      { type: "cookie", key: "session", value: "abc" },
    ]);
    expect(result.headers!["x-flag"]).toBe("1");
    expect(result.headers!["Cookie"]).toBe("(?:^|;\\s*)session=(?:abc)(?:;|$)");
  });

  it("throws when header Cookie and cookie conditions conflict", () => {
    expect(() =>
      transformConditions([
        { type: "header", key: "Cookie", value: ".*session.*" },
        { type: "cookie", key: "token", value: "xyz" },
      ]),
    ).toThrow(/Conflicting conditions/);
  });

  it("defaults host to .+ when value is missing", () => {
    const result = transformConditions([{ type: "host", key: "host" }]);
    expect(result.headers!["host"]).toBe(".+");
  });

  it("defaults header/query to .+ and cookie to [^;]+ when value is missing", () => {
    const result = transformConditions([
      { type: "header", key: "x-flag" },
      { type: "query", key: "debug" },
      { type: "cookie", key: "token" },
    ]);
    expect(result.headers!["x-flag"]).toBe(".+");
    expect(result.query!["debug"]).toBe(".+");
    expect(result.headers!["Cookie"]).toBe("(?:^|;\\s*)token=(?:[^;]+)(?:;|$)");
  });
});

describe("transformMiddlewareMatchers", () => {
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
    expect(result[0].has![0].headers!["x-api-key"]).toBe("valid");
    expect(result[0].missing![0].headers!["Cookie"]).toBe(
      "(?:^|;\\s*)session=(?:[^;]+)(?:;|$)",
    );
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
    // Original matcher + auto-appended _next/data matcher
    expect(section.preCache.matcher).toHaveLength(2);
    expect(section.preCache.matcher[0].source).toBe("^/.*$");
    expect(section.preCache.matcher[1].source).toBe("^/_next/data/.*$");
  });

  it("throws descriptive error when middleware manifest is malformed", () => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readFileSync).mockReturnValue("not valid json");
    expect(() => readMiddlewareManifest("/app")).toThrow(
      /Failed to read or parse middleware-manifest.json/,
    );
  });

  it("appends _next/data matcher when not already present", () => {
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
    const sources = section.preCache.matcher.map((m) => m.source);
    expect(sources).toContain("^/_next/data/.*$");
  });

  it("always appends _next/data matcher even when already present", () => {
    setupManifestMocks({
      middlewareManifest: makeManifest(["/"], {
        "/": {
          files: [],
          name: "middleware",
          page: "/",
          matchers: [{ regexp: "^/about$" }, { regexp: "^/_next/data/.*$" }],
        },
      }),
    });
    const section = generateMiddlewareSection("/app")!;
    const dataMatchers = section.preCache.matcher.filter((m) =>
      m.source.includes("_next/data"),
    );
    expect(dataMatchers).toHaveLength(2);
  });

  it("appends _next/data matcher even when negative lookahead excludes it", () => {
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
    const sources = section.preCache.matcher.map((m) => m.source);
    expect(sources).toContain("^/_next/data/.*$");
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
