import { createRequire } from "node:module";
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@opennextjs/aws/logger.js", () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import logger from "@opennextjs/aws/logger.js";
import {
  hasParamNames,
  redirectSourceKeys,
  requireCaptureGroups,
  toCaptureRefTarget,
  transformRedirectRoutes,
  transformRedirectRule,
} from "../../src/opennext/adapter/route_transformer.js";
import type { RoutesManifestRedirect } from "../../src/opennext/adapter/types.js";
import { NEXT15_REDIRECTS } from "./helpers/next15-redirects.js";

const require = createRequire(import.meta.url);

/**
 * `convertRedirects` from the routing utils Next.js (>= 16.2) builds the
 * native adapter's redirect `Location` with. The OpenNext path must produce
 * the same `$N` target for the same rule.
 */
function nativeLocation(rule: RoutesManifestRedirect): string {
  const {
    convertRedirects,
  } = require("next/dist/compiled/@vercel/routing-utils/superstatic.js");
  return convertRedirects([rule], 307)[0].headers.Location;
}

/**
 * `$N` expansion as the router and the hosting emulator apply it to a
 * redirect target: group N of the route source's match, empty when the group
 * did not take part.
 */
function expand(targetUri: string, regex: string, path: string): string {
  const match = new RegExp(regex).exec(path);
  if (!match) throw new Error(`${regex} does not match ${path}`);
  return targetUri.replace(/\$(\d+)/g, (whole, digits: string) => {
    const index = Number(digits);
    return index >= 1 && index < match.length ? (match[index] ?? "") : whole;
  });
}

/**
 * What the first emitted route matching `path` does: the expanded `Location`
 * of an edge redirect, or "compute". Routes are tried in manifest order.
 */
function resolve(rule: RoutesManifestRedirect, path: string): string {
  for (const route of transformRedirectRoutes(rule, "default")) {
    if (!new RegExp(route.source).test(path)) continue;
    if (route.target?.kind === "redirect") {
      return expand(route.target.targetUri, route.source, path);
    }
    return route.target?.kind ?? "none";
  }
  return "none";
}

function redirectTarget(rule: RoutesManifestRedirect) {
  const route = transformRedirectRule(rule, "default");
  expect(route.target?.kind).toBe("redirect");
  return route.target as { targetUri: string; statusCode: number };
}

function rule(
  source: string,
  destination: string,
  regex: string,
  extra: Partial<RoutesManifestRedirect> = {},
): RoutesManifestRedirect {
  return { source, destination, regex, statusCode: 308, ...extra };
}

beforeEach(() => {
  vi.mocked(logger.warn).mockClear();
});

describe("redirect destination params become $N capture references", () => {
  it.each(NEXT15_REDIRECTS.map((r) => [r.source, r]))(
    "%s matches the native adapter's target",
    (_source, r) => {
      expect(toCaptureRefTarget(r)).toBe(nativeLocation(r));
    },
  );

  // Request path -> Location, through the emitted routes. An absent optional
  // param goes to the compute (see the Phase 3 cases below).
  it.each([
    ["/old/:slug", "/old/hello", "/new/hello"],
    ["/a/:path*", "/a/x/y", "/b/x/y"],
    ["/a/:path*", "/a", "compute"],
    ["/c/:path+", "/c/x/y", "/d/x/y"],
    ["/e/:id?", "/e/42", "/f/42"],
    ["/e/:id?", "/e", "compute"],
    ["/g/:x/:y", "/g/one/two", "/h/two/one?z=one"],
    ["/num/:id(\\d{1,})", "/num/42", "/n/42"],
    ["/ext/:x", "/ext/one", "https://ex.com:8443/one"],
    ["/docs/old/:slug", "/docs/old/hello", "/docs/new/hello"],
    ["/nb/:x", "/nb/one", "/nb2/one"],
    ["/en/old/:slug", "/en/old/hello", "/new/hello"],
    ["/:nextInternalLocale(en|fr)/old/:slug", "/fr/old/hello", "/fr/new/hello"],
    [
      "/:nextInternalLocale(en|fr)/g/:x/:y",
      "/fr/g/one/two",
      "/fr/h/two/one?z=one",
    ],
  ])("%s: %s redirects to %s", (source, path, location) => {
    const r = NEXT15_REDIRECTS.find((entry) => entry.source === source)!;
    expect(resolve(r, path)).toBe(location);
  });

  it("keeps the status code and static fallback", () => {
    const r = NEXT15_REDIRECTS.find((entry) => entry.source === "/a/:path*")!;
    const route = transformRedirectRule(r, "default");
    expect(route.target).toEqual({
      kind: "redirect",
      statusCode: 307,
      targetUri: "/b/$1",
    });
    expect(route.fallback).toEqual({ kind: "static" });
  });

  it("derives the status from permanent when statusCode is absent", () => {
    const base = rule("/old/:slug", "/new/:slug", "^/old(?:/([^/]+?))(?:/)?$");
    delete base.statusCode;
    expect(redirectTarget({ ...base, permanent: true }).statusCode).toBe(308);
    expect(redirectTarget({ ...base, permanent: false }).statusCode).toBe(307);
  });

  it("strips modifiers in the query and the hash", () => {
    const query = rule(
      "/z/:id?",
      "/z2?p=:id?",
      "^(?!/_next)/z(?:/([^/]+?))?(?:/)?$",
    );
    const hash = rule(
      "/hash/:id?",
      "/h2#:id?",
      "^(?!/_next)/hash(?:/([^/]+?))?(?:/)?$",
    );
    expect(toCaptureRefTarget(query)).toBe("/z2?p=$1");
    expect(toCaptureRefTarget(query)).toBe(nativeLocation(query));
    expect(toCaptureRefTarget(hash)).toBe("/h2#$1");
    expect(toCaptureRefTarget(hash)).toBe(nativeLocation(hash));
  });

  // Next.js fills a repeated param in as its segments joined by the character
  // before it (`/x.:path*` gives `/x.a.b`), encodes it in a query
  // (`p=a%2Fb`), and fails without a `/` or `.` before it or without its
  // modifier. The router would put the raw `a/b` in each place, so these go to
  // the compute.
  const STAR = "^(?!/_next)/s(?:/((?:[^/]+?)(?:/(?:[^/]+?))*))?(?:/)?$";
  it.each([
    ["/z2?p=:path*"],
    ["/h2#:path*"],
    ["/products-:path*"],
    ["/products/x.:path*"],
    ["/products/:path"],
  ])("sends a repeated param in %s to the compute", (destination) => {
    expect(
      toCaptureRefTarget(rule("/s/:path*", destination, STAR)),
    ).toBeUndefined();
  });

  it.each([
    ["/products/:path*"],
    ["/products/:path+/z"],
    ["/a/:path*/b/:path*"],
  ])("keeps a repeated param after a / at the edge: %s", (destination) => {
    expect(toCaptureRefTarget(rule("/s/:path*", destination, STAR))).toMatch(
      /^\/[a-z]+\/\$1/,
    );
  });

  it.each([
    [
      "a `:` inside a pattern",
      rule(
        "/pat/:id((?:a|b))",
        "/p/:id",
        "^(?!/_next)/pat(?:/((?:a|b)))(?:/)?$",
      ),
      "/p/$1",
    ],
    [
      "two params in one segment",
      rule(
        "/dash/:a-:b",
        "/d/:b/:a",
        "^(?!/_next)/dash(?:/([^/]+?))-((?:(?!-)[^/])+?)(?:/)?$",
      ),
      "/d/$2/$1",
    ],
    [
      "a param in the host",
      rule(
        "/sub/:s",
        "https://:s.ex.com/",
        "^(?!/_next)/sub(?:/([^/]+?))(?:/)?$",
      ),
      "https://$1.ex.com/",
    ],
  ])("%s", (_name, r, expected) => {
    expect(toCaptureRefTarget(r)).toBe(expected);
    expect(toCaptureRefTarget(r)).toBe(nativeLocation(r));
  });

  it("keeps an escaped colon as a literal colon", () => {
    const r = rule(
      "/esc/:id",
      "/x/\\:id/:id",
      "^(?!/_next)/esc(?:/([^/]+?))(?:/)?$",
    );
    expect(toCaptureRefTarget(r)).toBe("/x/:id/$1");
  });

  // Next.js allows `:0` only in an absolute destination and fills it in at
  // runtime; the routing utils leave it as written.
  it("an unnamed param in an absolute destination", () => {
    const r = rule(
      "/abs/(.*)",
      "https://ex.com/:0",
      "^(?!/_next)/abs(?:/(.*))(?:/)?$",
    );
    expect(toCaptureRefTarget(r)).toBe("https://ex.com/$1");
  });

  it("leaves a destination without source params as written", () => {
    const r = rule("/promo", "/products/1?ref=a:b", "^(?!/_next)/promo(?:/)?$");
    expect(redirectTarget(r).targetUri).toBe("/products/1?ref=a:b");
  });

  it("keeps the has/missing condition and no fallback", () => {
    const r = rule(
      "/miss/:x",
      "/m/:x",
      "^(?!/_next)/miss(?:/([^/]+?))(?:/)?$",
      {
        missing: [{ type: "cookie", key: "seen" }],
        statusCode: 307,
      },
    );
    const route = transformRedirectRule(r, "default");
    expect(route.target).toEqual({
      kind: "redirect",
      statusCode: 307,
      targetUri: "/m/$1",
    });
    expect(route.condition).toEqual({
      operationType: "Header",
      key: "cookie",
      value: "seen",
      operation: "Missing",
    });
    expect(route.fallback).toBeUndefined();
  });
});

describe("a destination the router cannot build goes to the compute", () => {
  it.each([
    [
      "a key-only has param",
      rule("/q", "/r/:ref", "^(?!/_next)/q(?:/)?$", {
        has: [{ type: "query", key: "ref" }],
      }),
      { operationType: "Query", key: "ref", value: "", operation: "Contains" },
    ],
    [
      "the host of a host condition",
      rule(
        "/hosted/:x",
        "https://:host/x/:x",
        "^(?!/_next)/hosted(?:/([^/]+?))(?:/)?$",
        { has: [{ type: "host", key: "", value: "old.example.com" }] },
      ),
      undefined,
    ],
    [
      "a has named group that shadows a source param",
      rule("/col/:user", "/u/:user", "^(?!/_next)/col(?:/([^/]+?))(?:/)?$", {
        has: [{ type: "header", key: "x-u", value: "(?<user>.*)" }],
      }),
      { operationType: "Header", key: "x-u", value: "", operation: "Contains" },
    ],
    [
      "a has group name Next.js would reject in a destination but still binds",
      rule("/a/:user_id", "/x/:user_id", "^(?!/_next)/a(?:/([^/]+?))(?:/)?$", {
        has: [{ type: "header", key: "x-u", value: "(?<user_id>.*)" }],
      }),
      { operationType: "Header", key: "x-u", value: "", operation: "Contains" },
    ],
    [
      "a missing condition next to a has param",
      rule("/q", "/r/:ref", "^(?!/_next)/q(?:/)?$", {
        has: [{ type: "query", key: "ref" }],
        missing: [{ type: "cookie", key: "seen" }],
      }),
      { operationType: "Query", key: "ref", value: "", operation: "Contains" },
    ],
  ])("%s", (_name, r, condition) => {
    const route = transformRedirectRule(r, "default");
    expect(route.target).toEqual({ kind: "compute", computeName: "default" });
    // The edge only checks that the has keys are present; values are regexes
    // to Next.js and literals to the edge, so the compute checks them. A gated
    // route has no fallback, so a request without the keys reaches the routes
    // below; a host-only rule cannot be gated and keeps the static fallback.
    expect(route.condition).toEqual(condition);
    expect(route.fallback).toEqual(
      condition === undefined ? { kind: "static" } : undefined,
    );
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(r.destination),
    );
  });

  it("when the regex has more capture groups than the source has keys", () => {
    const r = rule(
      "/nm/:id(a(?<n>b))",
      "/n/:id",
      "^(?!/_next)/nm(?:/(a(?<n>b)))(?:/)?$",
    );
    expect(toCaptureRefTarget(r)).toBeUndefined();
    const route = transformRedirectRule(r, "default");
    expect(route.target).toEqual({ kind: "compute", computeName: "default" });
    expect(route.fallback).toEqual({ kind: "static" });
  });
});

// Next.js 15.5.15 i18n entries (locales en, fr) for an optional param that
// the destination uses in different places. `next start` on the same build
// gives the "next" column for the request without the optional segment.
const COMBO: [string, string, string][] = [
  [
    "/:nextInternalLocale(en|fr)/r/combo/:a/:b?",
    "/:nextInternalLocale/products/:b/:a",
    "^(?!/_next)(?:/(en|fr))/r/combo(?:/([^/]+?))(?:/([^/]+?))?(?:/)?$",
  ],
  [
    "/en/r/combo/:a/:b?",
    "/products/:b/:a",
    "^(?!/_next)/en/r/combo(?:/([^/]+?))(?:/([^/]+?))?(?:/)?$",
  ],
  [
    "/:nextInternalLocale(en|fr)/r/combo3/:a/:b*",
    "/:nextInternalLocale/products/:b*/:a",
    "^(?!/_next)(?:/(en|fr))/r/combo3(?:/([^/]+?))(?:/((?:[^/]+?)(?:/(?:[^/]+?))*))?(?:/)?$",
  ],
  [
    "/:nextInternalLocale(en|fr)/r/combo5/:a/:b?",
    "/:nextInternalLocale/products/:a?x=:b",
    "^(?!/_next)(?:/(en|fr))/r/combo5(?:/([^/]+?))(?:/([^/]+?))?(?:/)?$",
  ],
];
const combo = (source: string): RoutesManifestRedirect => {
  const [s, destination, regex] = COMBO.find(([src]) => src === source)!;
  return { source: s, destination, regex, statusCode: 307 };
};

describe("a destination that uses an optional param", () => {
  it.each([
    // Optional segment present: the edge redirect, as `next start`.
    [
      "/:nextInternalLocale(en|fr)/r/combo/:a/:b?",
      "/fr/r/combo/x/y",
      "/fr/products/y/x",
    ],
    ["/en/r/combo/:a/:b?", "/en/r/combo/x/y", "/products/y/x"],
    [
      "/:nextInternalLocale(en|fr)/r/combo3/:a/:b*",
      "/fr/r/combo3/x/y/z",
      "/fr/products/y/z/x",
    ],
    [
      "/:nextInternalLocale(en|fr)/r/combo5/:a/:b?",
      "/fr/r/combo5/x/y",
      "/fr/products/x?x=y",
    ],
    // Absent: the compute. `next start` answers 500, `/fr/products/x` and
    // `/fr/products/x?x=:b` here; the router would have sent
    // `/fr/products//x`, `/fr/products//x` and `/fr/products/x?x=`.
    ["/:nextInternalLocale(en|fr)/r/combo/:a/:b?", "/fr/r/combo/x", "compute"],
    ["/en/r/combo/:a/:b?", "/en/r/combo/x", "compute"],
    [
      "/:nextInternalLocale(en|fr)/r/combo3/:a/:b*",
      "/fr/r/combo3/x",
      "compute",
    ],
    [
      "/:nextInternalLocale(en|fr)/r/combo5/:a/:b?",
      "/fr/r/combo5/x",
      "compute",
    ],
  ])("%s: %s -> %s", (source, path, expected) => {
    expect(resolve(combo(source), path)).toBe(expected);
  });

  it("emits the edge redirect first, with the optional group made required", () => {
    const routes = transformRedirectRoutes(
      combo("/:nextInternalLocale(en|fr)/r/combo/:a/:b?"),
      "default",
    );
    expect(routes).toEqual([
      {
        source:
          "^(?!/_next)(?:/(en|fr))/r/combo(?:/([^/]+?))(?:/([^/]+?))(?:/)?$",
        target: {
          kind: "redirect",
          statusCode: 307,
          targetUri: "/$1/products/$3/$2",
        },
        fallback: { kind: "static" },
      },
      {
        source:
          "^(?!/_next)(?:/(en|fr))/r/combo(?:/([^/]+?))(?:/([^/]+?))?(?:/)?$",
        target: { kind: "compute", computeName: "default" },
        fallback: { kind: "static" },
      },
    ]);
  });

  it("keeps one route when every param the destination uses is required", () => {
    const r = NEXT15_REDIRECTS.find((entry) => entry.source === "/g/:x/:y")!;
    expect(transformRedirectRoutes(r, "default")).toHaveLength(1);
  });

  it("sends a param in a query key to the compute", () => {
    // Next.js fills params into query values only.
    const r = rule(
      "/combo2/:a/:b?",
      "/products/:b?/:a",
      "^(?!/_next)/combo2(?:/([^/]+?))(?:/([^/]+?))?(?:/)?$",
    );
    expect(toCaptureRefTarget(r)).toBeUndefined();
    expect(transformRedirectRoutes(r, "default")).toEqual([
      {
        source: r.regex,
        target: { kind: "compute", computeName: "default" },
        fallback: { kind: "static" },
      },
    ]);
  });
});

describe("requireCaptureGroups", () => {
  it.each([
    ["^/a(?:/([^/]+?))?$", [1], "^/a(?:/([^/]+?))$"],
    ["^/a(?:/([^/]+?))(?:/([^/]+?))?$", [1], "^/a(?:/([^/]+?))(?:/([^/]+?))?$"],
    ["^/a(?:/(x)(?:/(y))?)?$", [2], "^/a(?:/(x)(?:/(y)))$"],
    ["^/a(?:/([?)]))?$", [1], "^/a(?:/([?)]))$"],
    ["^/a(?:/(\\)))?$", [1], "^/a(?:/(\\)))$"],
    ["^/a(?:/(?<n>x))?$", [1], "^/a(?:/(?<n>x))$"],
  ])("%s, groups %j", (regex, groups, expected) => {
    expect(requireCaptureGroups(regex, groups)).toBe(expected);
  });

  it("gives up on a group made optional by another quantifier", () => {
    expect(requireCaptureGroups("^/a(?:/([^/]+?))*$", [1])).toBeUndefined();
    expect(requireCaptureGroups("^/a(?:/([^/]+?)){0,1}$", [1])).toBeUndefined();
  });
});

describe("redirectSourceKeys", () => {
  it.each([
    ["/old/:slug", ["slug"]],
    ["/g/:x/:y", ["x", "y"]],
    ["/pat/:id((?:a|b))", ["id"]],
    ["/un/(.*)", ["0"]],
    ["/:nextInternalLocale(en|fr)/un/(.*)", ["nextInternalLocale", "0"]],
    ["/esc/\\:literal/:x", ["x"]],
  ])("%s", (source, keys) => {
    expect(redirectSourceKeys(source)).toEqual(keys);
  });
});

describe("hasParamNames", () => {
  it("collects what Next.js lets a destination use", () => {
    expect([
      ...hasParamNames([
        { type: "query", key: "ref" },
        { type: "header", key: "x-user" },
        {
          type: "header",
          key: "x-a",
          value: "(?<first>[a-z]+)-(?<second_2>.*)",
        },
        { type: "header", key: "x-b", value: "(?<=a)(?<!b)x" },
        { type: "host", key: "", value: "example.com" },
        { type: "cookie", key: "c", value: "v" },
      ]),
    ]).toEqual(["ref", "x-user", "xuser", "first", "second_2", "host"]);
  });
});
