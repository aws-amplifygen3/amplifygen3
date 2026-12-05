import { describe, it, expect } from "vitest";
import { assertValidRegex } from "@aws-amplifygen3/deployment-manifest/regex";
import type { MatcherCondition } from "@aws-amplifygen3/deployment-manifest";
import { transformConditionEntries as nativeEntries } from "../src/manifest-generator.js";
import { transformConditionEntries as opennextEntries } from "../src/opennext/adapter/route_transformer.js";

type Condition = {
  type: "header" | "cookie" | "query" | "host";
  key: string;
  value?: string;
};

interface RouterRequest {
  headers: Array<[string, string]>;
  query: string;
}

const IMPLEMENTATIONS = [
  { name: "native", transformConditionEntries: nativeEntries },
  { name: "opennext", transformConditionEntries: opennextEntries },
];

function search(pattern: string, text: string): boolean {
  return pattern.startsWith("(?i)")
    ? new RegExp(pattern.slice(4), "i").test(text)
    : new RegExp(pattern).test(text);
}

function entryMatches(
  entries: Array<[string, string]>,
  patterns: Record<string, string> | undefined,
): boolean {
  return Object.entries(patterns ?? {}).every(([keyPattern, valuePattern]) =>
    entries.some(
      ([key, value]) => search(keyPattern, key) && search(valuePattern, value),
    ),
  );
}

function routerHas(matcher: MatcherCondition, request: RouterRequest): boolean {
  const queryEntries = Array.from(new URLSearchParams(request.query));
  return (
    entryMatches(request.headers, matcher.headers) &&
    entryMatches(queryEntries, matcher.query)
  );
}

function request(
  headers: Record<string, string> = {},
  query = "",
): RouterRequest {
  return { headers: Object.entries(headers), query };
}

describe.each(IMPLEMENTATIONS)(
  "$name has/missing against the router's matcher",
  ({ transformConditionEntries }) => {
    function compiled(
      conditions: Condition[],
      options: { negated: boolean },
    ): MatcherCondition[] {
      const entries = transformConditionEntries(conditions, options);
      for (const entry of entries) {
        for (const pattern of [
          ...Object.keys(entry.headers ?? {}),
          ...Object.values(entry.headers ?? {}),
          ...Object.keys(entry.query ?? {}),
          ...Object.values(entry.query ?? {}),
        ]) {
          assertValidRegex(pattern);
        }
      }
      return entries;
    }

    function has(conditions: Condition[], req: RouterRequest): boolean {
      return compiled(conditions, { negated: false }).every((entry) =>
        routerHas(entry, req),
      );
    }

    function missing(conditions: Condition[], req: RouterRequest): boolean {
      return compiled(conditions, { negated: true }).every(
        (entry) => !routerHas(entry, req),
      );
    }

    describe("header value", () => {
      const condition: Condition = {
        type: "header",
        key: "X-Ver",
        value: "v(\\d+)",
      };

      it.each([
        { name: "full match", value: "v12", expected: true },
        { name: "trailing text", value: "v12x", expected: false },
        { name: "leading text", value: "xv12", expected: false },
      ])("has: $name", ({ value, expected }) => {
        expect(has([condition], request({ "x-ver": value }))).toBe(expected);
      });

      it("matches a mixed-case condition key against the lowercase header name", () => {
        expect(has([condition], request({ "x-ver": "v1" }))).toBe(true);
      });

      it("does not match a different header whose name contains the key", () => {
        expect(has([condition], request({ "x-ver-extra": "v1" }))).toBe(false);
      });

      it("missing is true for a partial match", () => {
        expect(missing([condition], request({ "x-ver": "v12x" }))).toBe(true);
      });

      it("missing is false for a full match", () => {
        expect(missing([condition], request({ "x-ver": "v12" }))).toBe(false);
      });
    });

    describe("repeated header value", () => {
      const condition: Condition = {
        type: "header",
        key: "x-mode",
        value: "open",
      };

      it("has does not match a joined value that only contains the pattern", () => {
        expect(has([condition], request({ "x-mode": "open, open" }))).toBe(
          false,
        );
      });

      it("has matches the single value", () => {
        expect(has([condition], request({ "x-mode": "open" }))).toBe(true);
      });
    });

    describe("header alternation", () => {
      const condition: Condition = {
        type: "header",
        key: "x-mode",
        value: "yes|true",
      };

      it.each([
        { name: "first branch", value: "yes", expected: true },
        { name: "second branch", value: "true", expected: true },
        {
          name: "first branch as a prefix like Next",
          value: "yesss",
          expected: true,
        },
        {
          name: "second branch as a suffix like Next",
          value: "xtrue",
          expected: true,
        },
        { name: "neither branch", value: "no", expected: false },
      ])("has: $name", ({ value, expected }) => {
        expect(has([condition], request({ "x-mode": value }))).toBe(expected);
      });
    });

    describe("header without a value", () => {
      const condition: Condition = { type: "header", key: "x-flag" };

      it("has matches any non-empty value", () => {
        expect(has([condition], request({ "x-flag": "1" }))).toBe(true);
      });

      it("has does not match an empty value", () => {
        expect(has([condition], request({ "x-flag": "" }))).toBe(false);
      });

      it("missing is true when the header is absent", () => {
        expect(missing([condition], request({ "x-other": "1" }))).toBe(true);
      });
    });

    describe("query value", () => {
      const condition: Condition = { type: "query", key: "mw", value: "1" };

      it.each([
        { name: "exact value", query: "mw=1", expected: true },
        { name: "plus decodes to a space", query: "mw=1+", expected: false },
        { name: "encoded plus", query: "mw=1%2B", expected: false },
        { name: "longer value", query: "mw=12", expected: false },
        { name: "longer key", query: "xmw=1", expected: false },
        { name: "absent", query: "other=1", expected: false },
      ])("has: $name", ({ query, expected }) => {
        expect(has([condition], request({}, query))).toBe(expected);
      });

      it("missing is true when the value only matches in part", () => {
        expect(missing([condition], request({}, "mw=1+"))).toBe(true);
      });
    });

    describe("cookie", () => {
      const cookie = (value?: string): Condition => ({
        type: "cookie",
        key: "mwval",
        ...(value === undefined ? {} : { value }),
      });
      const withCookie = (header: string) => request({ cookie: header });

      it.each([
        { name: "plain", header: "mwval=open", expected: true },
        {
          name: "among other cookies",
          header: "a=1; mwval=open; b=2",
          expected: true,
        },
        { name: "quoted", header: 'mwval="open"', expected: true },
        { name: "opening quote only", header: 'mwval="open', expected: false },
        { name: "closing quote only", header: 'mwval=open"', expected: false },
        { name: "percent-encoded", header: "mwval=%6Fpen", expected: true },
        {
          name: "percent-encoded lowercase hex",
          header: "mwval=%6fpen",
          expected: true,
        },
        { name: "longer value", header: "mwval=opened", expected: false },
        { name: "different value", header: "mwval=closed", expected: false },
        { name: "name suffix", header: "xmwval=open", expected: false },
        { name: "no cookie header", header: "", expected: false },
      ])("has literal value: $name", ({ header, expected }) => {
        expect(has([cookie("open")], withCookie(header))).toBe(expected);
      });

      it("has matches only the lowercase cookie header name", () => {
        expect(has([cookie("open")], request({ Cookie: "mwval=open" }))).toBe(
          false,
        );
        expect(has([cookie("open")], request({ cookie: "mwval=open" }))).toBe(
          true,
        );
      });

      it.each([
        { value: "a@b", header: "mwval=a%40b", expected: true },
        { value: "a@b", header: "mwval=a@b", expected: true },
        { value: "a b", header: "mwval=a%20b", expected: true },
        {
          value: "user:1/x=y",
          header: "mwval=user%3A1%2Fx%3Dy",
          expected: true,
        },
        { value: "a@b", header: "mwval=a%41b", expected: false },
      ])(
        "has percent-decodes a punctuation literal $value in $header",
        ({ value, header, expected }) => {
          expect(has([cookie(value)], withCookie(header))).toBe(expected);
        },
      );

      it.each([
        { name: "dot wildcard", value: "v1.2" },
        { name: "anchored", value: "^open$" },
        { name: "alternation", value: "^open$|^shut$" },
        { name: "group", value: "o(pen|ther)" },
        { name: "character class holding anchors", value: "[a^$]+" },
        { name: "escaped backslash before anchor", value: "a\\\\$" },
      ])(
        "has runs middleware for any value of a cookie with a regex value ($name)",
        ({ value }) => {
          expect(has([cookie(value)], withCookie("mwval=zzz"))).toBe(true);
          expect(has([cookie(value)], withCookie("mwval=%61dmin"))).toBe(true);
          expect(has([cookie(value)], withCookie("other=1"))).toBe(false);
        },
      );

      it("has with a regex cookie value does not read other cookies", () => {
        expect(has([cookie(".+")], withCookie("mwval=; other=1"))).toBe(true);
        expect(has([cookie(".+")], withCookie("other=1; mwv=2"))).toBe(false);
      });

      it.each([
        { name: "space after the equals sign", header: "mwval= open" },
        { name: "space before the equals sign", header: "mwval =open" },
        {
          name: "spaces around the equals sign",
          header: "a=1;  mwval = open ",
        },
      ])(
        "has matches a whitespace-padded cookie pair ($name)",
        ({ header }) => {
          expect(has([cookie("open")], withCookie(header))).toBe(true);
          expect(missing([cookie("open")], withCookie(header))).toBe(false);
        },
      );

      it("has treats a literal with a percent sign as a regex value because Next decodes it", () => {
        expect(has([cookie("%41")], withCookie("mwval=zzz"))).toBe(true);
        expect(missing([cookie("%41")], withCookie("mwval=%41"))).toBe(true);
      });

      it("has without a value matches any non-empty cookie", () => {
        expect(has([cookie()], withCookie("mwval=yes"))).toBe(true);
        expect(has([cookie()], withCookie("mwval="))).toBe(false);
      });

      it("has requires every cookie condition", () => {
        const both: Condition[] = [
          { type: "cookie", key: "a", value: "1" },
          { type: "cookie", key: "b", value: "2" },
        ];
        expect(has(both, withCookie("b=2; a=1"))).toBe(true);
        expect(has(both, withCookie("a=1"))).toBe(false);
      });

      it("has matches cookies sent on separate cookie header lines", () => {
        const both: Condition[] = [
          { type: "cookie", key: "a", value: "1" },
          { type: "cookie", key: "b", value: "2" },
        ];
        const split: RouterRequest = {
          headers: [
            ["cookie", "a=1"],
            ["cookie", "b=2"],
          ],
          query: "",
        };

        expect(has(both, split)).toBe(true);
      });

      it("missing with two value-less cookies rejects when either is present", () => {
        const both: Condition[] = [
          { type: "cookie", key: "a" },
          { type: "cookie", key: "b" },
        ];

        expect(missing(both, withCookie("a=1"))).toBe(false);
        expect(missing(both, withCookie("b=2"))).toBe(false);
        expect(missing(both, withCookie("c=3"))).toBe(true);
      });

      it("has keeps both a Cookie header condition and a cookie condition", () => {
        const both: Condition[] = [
          { type: "header", key: "Cookie", value: "a=1.*" },
          { type: "cookie", key: "b", value: "2" },
        ];

        expect(has(both, withCookie("a=1; b=2"))).toBe(true);
        expect(has(both, withCookie("b=2"))).toBe(false);
        expect(has(both, withCookie("a=1"))).toBe(false);
      });

      it("treats an empty value as presence like Next", () => {
        expect(has([cookie("")], withCookie("mwval=x"))).toBe(true);
        expect(
          has(
            [{ type: "header", key: "x-p", value: "" }],
            request({ "x-p": "x" }),
          ),
        ).toBe(true);
        expect(
          has([{ type: "query", key: "p", value: "" }], request({}, "p=x")),
        ).toBe(true);
      });

      it("missing is false when a value-less cookie is present", () => {
        expect(missing([cookie()], withCookie("mwval=open"))).toBe(false);
      });

      it("missing is true when the cookie is absent or differs", () => {
        expect(missing([cookie("open")], withCookie("other=1"))).toBe(true);
        expect(missing([cookie("open")], withCookie("mwval=closed"))).toBe(
          true,
        );
      });

      it("has still takes any duplicate cookie, not only the first", () => {
        expect(
          has([cookie("open")], withCookie("mwval=closed; mwval=open")),
        ).toBe(true);
      });

      it.each([
        { name: "any characters", value: ".+" },
        { name: "negated class", value: "[^a]+" },
        { name: "non-space", value: "\\S+" },
        { name: "anchored", value: "^open$" },
        { name: "alternation", value: "open|shut" },
      ])(
        "missing with a regex cookie value ($name) still runs middleware when the cookie crosses into the next pair",
        ({ value }) => {
          expect(missing([cookie(value)], withCookie("mwval=; other=1"))).toBe(
            true,
          );
        },
      );

      it("missing with a regex cookie value always runs middleware, even when the cookie holds the value", () => {
        expect(missing([cookie(".+")], withCookie("mwval=x"))).toBe(true);
      });

      it("missing with a literal cookie value skips middleware when that cookie pair is present", () => {
        const split: RouterRequest = {
          headers: [
            ["cookie", "mwval=closed"],
            ["cookie", "mwval=open"],
          ],
          query: "",
        };

        expect(missing([cookie("open")], withCookie("mwval=open"))).toBe(false);
        expect(missing([cookie("open")], withCookie("mwval=%6Fpen"))).toBe(
          false,
        );
        expect(missing([cookie("open")], split)).toBe(false);
        expect(missing([cookie("open")], withCookie("mwval=closed"))).toBe(
          true,
        );
        expect(missing([cookie("open")], withCookie("mwval=; x=open"))).toBe(
          true,
        );
      });

      it("missing with a literal cookie value runs middleware when the first duplicate differs, like Next", () => {
        expect(
          missing([cookie("open")], withCookie("mwval=closed; mwval=open")),
        ).toBe(true);
        expect(
          missing(
            [cookie("open")],
            withCookie("a=1; mwval=open; mwval=closed"),
          ),
        ).toBe(false);
        expect(
          missing([cookie("open")], withCookie("mwval=%6Fpen; mwval=closed")),
        ).toBe(false);
      });

      it("missing with a literal cookie value finds the pair in a long cookie header", () => {
        const header = `${Array.from({ length: 400 }, (_, i) => `c${i}=${"x".repeat(15)}`).join("; ")}; mwval=open`;
        expect(missing([cookie("open")], withCookie(header))).toBe(false);
      });

      it("missing without a value runs middleware when the first duplicate is empty, like Next", () => {
        expect(missing([cookie()], withCookie("mwval=; mwval=x"))).toBe(true);
        expect(missing([cookie()], withCookie("mwval=x; mwval="))).toBe(false);
      });

      it.each([
        { name: "starts with s", header: "mwval=session1" },
        { name: "quoted and starts with s", header: 'mwval="session1"' },
        { name: "starts with a quote then s", header: 'mwval=" s"' },
      ])(
        "has and missing see a value-less cookie as present ($name)",
        ({ header }) => {
          expect(has([cookie()], withCookie(header))).toBe(true);
          expect(missing([cookie()], withCookie(header))).toBe(false);
        },
      );

      it("has and missing treat an opening quote with one character as an absent cookie, like Next", () => {
        expect(has([cookie()], withCookie('mwval="x'))).toBe(false);
        expect(missing([cookie()], withCookie('mwval="x'))).toBe(true);
        expect(has([cookie()], withCookie('mwval="xy'))).toBe(true);
        expect(has([cookie()], withCookie('mwval="x"'))).toBe(true);
      });

      it("treats a literal with edge whitespace as a regex value", () => {
        expect(missing([cookie(" open")], withCookie("mwval= open"))).toBe(
          true,
        );
        expect(has([cookie("open ")], withCookie("mwval=zzz"))).toBe(true);
      });

      it("has and missing treat a whitespace-only value as an absent cookie", () => {
        expect(has([cookie()], withCookie("mwval= "))).toBe(false);
        expect(missing([cookie()], withCookie("mwval= "))).toBe(true);
      });

      it("has treats a quoted whitespace value as present", () => {
        expect(has([cookie()], withCookie('mwval=" "'))).toBe(true);
      });

      it("has and missing treat a quoted empty value as an absent cookie", () => {
        expect(has([cookie()], withCookie('mwval=""'))).toBe(false);
        expect(missing([cookie()], withCookie('mwval=""'))).toBe(true);
        expect(has([cookie()], withCookie('mwval="x"'))).toBe(true);
      });

      it("missing with a value-less cookie condition does not run middleware for a present cookie", () => {
        expect(missing([cookie()], withCookie("a=1; mwval=yes"))).toBe(false);
        expect(missing([cookie()], withCookie("mwval=; other=1"))).toBe(true);
      });
    });

    describe("any-character class in a user value", () => {
      it.each([
        { type: "header", key: "x-any" },
        { type: "query", key: "any" },
        { type: "cookie", key: "any" },
      ] as const)(
        "rewrites [^] in a $type value so fancy-regex accepts it",
        (base) => {
          const matcher = transformConditionEntries([
            { ...base, value: "a[^]b" },
          ])[0];
          const patterns = Object.values(matcher.headers ?? {}).concat(
            Object.values(matcher.query ?? {}),
          );

          expect(patterns.join("")).not.toContain("[^]");
          for (const pattern of patterns) {
            assertValidRegex(pattern);
          }
        },
      );
    });

    describe("host with its own anchors", () => {
      it.each([
        { name: "caret and dollar", value: "^example\\.com$" },
        { name: "dollar only", value: "example\\.com$" },
      ])(
        "has matches the host with and without a port ($name)",
        ({ value }) => {
          const condition: Condition = { type: "host", key: "host", value };
          expect(has([condition], request({ host: "example.com:3000" }))).toBe(
            true,
          );
          expect(has([condition], request({ host: "example.com" }))).toBe(true);
          expect(has([condition], request({ host: "other.test" }))).toBe(false);
        },
      );

      it("keeps a negated character class in a host value as a real pattern", () => {
        const condition: Condition = {
          type: "host",
          key: "host",
          value: "[^.]+\\.example\\.com",
        };
        expect(has([condition], request({ host: "app.example.com" }))).toBe(
          true,
        );
        expect(has([condition], request({ host: "other.test" }))).toBe(false);
        expect(missing([condition], request({ host: "other.test" }))).toBe(
          true,
        );
      });

      it("missing keeps the host condition meaningful with its own anchors", () => {
        const condition: Condition = {
          type: "host",
          key: "host",
          value: "^example\\.com$",
        };
        expect(
          missing([condition], request({ host: "example.com:3000" })),
        ).toBe(false);
        expect(missing([condition], request({ host: "other.test" }))).toBe(
          true,
        );
      });

      it("has runs middleware and missing never skips it for anchors inside an alternation", () => {
        const condition: Condition = {
          type: "host",
          key: "host",
          value: "^a\\.test$|^b\\.test$",
        };
        expect(has([condition], request({ host: "other.test" }))).toBe(true);
        expect(missing([condition], request({ host: "a.test" }))).toBe(true);
      });
    });

    describe("host", () => {
      const condition: Condition = {
        type: "host",
        key: "host",
        value: "example\\.com",
      };

      it.each([
        { host: "example.com", expected: true },
        { host: "example.com:3000", expected: true },
        { host: "example.com.evil.test", expected: false },
        { host: "example.com:abc", expected: false },
        { host: "Example.COM", expected: true },
        { host: "EXAMPLE.com:3000", expected: true },
      ])("has: $host", ({ host, expected }) => {
        expect(has([condition], request({ host }))).toBe(expected);
      });
    });
  },
);
