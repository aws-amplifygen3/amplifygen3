import { afterEach, describe, it, expect, vi } from "vitest";
import { assertValidRegex } from "@aws-amplifygen3/deployment-manifest/regex";
import {
  localizeMiddlewareMatcherRegex,
  localizeEdgeRoutes,
  localizeOptionsFor,
  pickMiddlewareNextConfig,
  renderAdapterImport,
  pickBasePath,
  renderCreateHandlerCall,
  withNextConfig,
} from "../src/runtime/i18n-middleware.js";
import { createHandler } from "../src/runtime/middleware-adapter.js";
import { pathsNextTests, type FuzzConfig } from "./helpers/matcher-fuzz.js";
import {
  REAL_NEXT_15_5_15_MATCHERS,
  REAL_NEXT_MATCHERS,
  type RealNextMatcher,
} from "./fixtures/locale-false-real-next.js";

const LOCALES = ["en", "fr"];
const DEFAULT_LOCALE = "en";

const LOCALE_GROUP = String.raw`(?:\/((?!_next\/)[^/.]{1,}))`;
const DATA_PREFIX = String.raw`(?:\/(_next\/data\/[^/]{1,}))?`;
const SUFFIX = String.raw`(\.json|\.rsc|\.segments\/.+\.segment\.rsc)?[\/#\?]?$`;

function nextMatcherRegex(basePath: string, source: string): string {
  const base = basePath.replace(/\//g, String.raw`\/`);
  return `^${base}${DATA_PREFIX}${LOCALE_GROUP}${source}`;
}

const MATCHERS: Record<string, (basePath: string) => string> = {
  path: (basePath) =>
    nextMatcherRegex(
      basePath,
      String.raw`\/mw(?:\/((?:[^\/#\?]+?)(?:\/(?:[^\/#\?]+?))*))?${SUFFIX}`,
    ),
  exactPage: (basePath) =>
    nextMatcherRegex(basePath, String.raw`\/entertainment${SUFFIX}`),
  paramWithDotlessSegment: (basePath) =>
    nextMatcherRegex(basePath, String.raw`\/p(?:\/([^/.]{1,}))${SUFFIX}`),
  root: (basePath) =>
    nextMatcherRegex(
      basePath,
      String.raw`(|\.json|\/?index|\/?index\.json|\/?index(?:\.rsc|\.segments\/.+\.segment\.rsc))?[\/#\?]?$`,
    ),
  catchAllWithExclusions: (basePath) =>
    nextMatcherRegex(
      basePath,
      String.raw`(?:\/((?!api|_next\/static|favicon.ico).*))${SUFFIX}`,
    ),
};

const BUILD_ID = "abc123";

function normalizeLocalePath(pathname: string): {
  locale: string | null;
  rest: string;
} {
  const segment = pathname.split("/")[1]?.toLowerCase() ?? "";
  const found = LOCALES.find((l) => l.toLowerCase() === segment);
  if (found === undefined) {
    return { locale: null, rest: pathname };
  }
  return { locale: found, rest: pathname.slice(found.length + 1) || "/" };
}

function withDefaultLocaleInjectedAndDataUrlNormalized(
  rawPath: string,
  basePath: string,
): string {
  const hadBasePath =
    basePath !== "" &&
    (rawPath === basePath || rawPath.startsWith(`${basePath}/`));
  let path = hadBasePath ? rawPath.slice(basePath.length) || "/" : rawPath;
  const hadTrailingSlash = path.endsWith("/") && path !== "/";
  const dataPrefix = `/_next/data/${BUILD_ID}`;
  const isData = path.startsWith(`${dataPrefix}/`) && path.endsWith(".json");
  if (isData) {
    path = path.slice(dataPrefix.length, -".json".length) || "/";
    if (path === "/index") {
      path = "/";
    }
  }
  const { locale, rest } = normalizeLocalePath(path);
  if (locale === null && !rest.startsWith("/_next/")) {
    path = rest === "/" ? `/${DEFAULT_LOCALE}` : `/${DEFAULT_LOCALE}${rest}`;
    if (hadTrailingSlash && !path.endsWith("/")) {
      path = `${path}/`;
    }
  }
  return hadBasePath ? `${basePath}${path === "/" ? "" : path}` : path;
}

const PATHS = [
  "/mw/x",
  "/mw",
  "/mw/",
  "/mw/x/",
  "/mw/x/y/z",
  "/en/mw/x",
  "/fr/mw/x",
  "/FR/mw/x",
  "/Fr/mw/x/",
  "/zz/mw/x",
  "/fr-CA/mw/x",
  "/en",
  "/en/",
  "/fr",
  "/fr/",
  "/",
  "/index",
  "/en/index",
  "/entertainment",
  "/entertainment/",
  "/en/entertainment",
  "/fr/entertainment",
  "/fr.json",
  "/en.json",
  "/p/abc",
  "/p/abc/",
  "/fr/p/abc",
  "/zz/p/abc",
  "/p/a.b",
  "/frx/entertainment",
  "/enx/mw/x",
  "/fr/en/mw/x",
  "/about",
  "/en/about",
  "/api/x",
  "/fr/api/x",
  "/en/api/x",
  "/favicon.ico",
  "/fr/favicon.ico",
  "/_next/static/a.js",
  "/_next/image",
  "/fr/_next/static/a.js",
  "/mw/x.json",
  "/mw/x.rsc",
  `/_next/data/${BUILD_ID}/mw/x.json`,
  `/_next/data/${BUILD_ID}/en/mw/x.json`,
  `/_next/data/${BUILD_ID}/fr/mw/x.json`,
  `/_next/data/${BUILD_ID}/about.json`,
  `/_next/data/${BUILD_ID}/fr/about.json`,
  `/_next/data/${BUILD_ID}/en.json`,
  `/_next/data/${BUILD_ID}/fr.json`,
  `/_next/data/${BUILD_ID}/index.json`,
  `/_next/data/${BUILD_ID}/entertainment.json`,
  `/_next/data/${BUILD_ID}/fr/entertainment.json`,
];

const BROADER_THAN_NEXT_15_5_BUT_MODELED_AS_MATCH = new Set([
  "catchAllWithExclusions /en/",
]);

const BROADER_THAN_NEXT = new Set([
  "catchAllWithExclusions /",
  `catchAllWithExclusions /_next/data/${BUILD_ID}/index.json`,
  `catchAllWithExclusions /_next/data/${BUILD_ID}/en.json`,
  `catchAllWithExclusions /_next/data/${BUILD_ID}/fr.json`,
]);

function withBase(basePath: string, path: string): string {
  if (basePath === "") {
    return path;
  }
  return path === "/" ? basePath : `${basePath}${path}`;
}

describe("localizeMiddlewareMatcherRegex", () => {
  describe.each([
    { name: "without basePath", basePath: "" },
    { name: "with basePath", basePath: "/docs" },
  ])("$name", ({ basePath }) => {
    describe.each(Object.keys(MATCHERS))("matcher %s", (matcherName) => {
      const original = new RegExp(MATCHERS[matcherName](basePath));
      const localized = new RegExp(
        localizeMiddlewareMatcherRegex(
          MATCHERS[matcherName](basePath),
          LOCALES,
        ),
      );

      it.each(PATHS)("agrees with Next on %s", (path) => {
        const rawPath = withBase(basePath, path);
        const expected = original.test(
          withDefaultLocaleInjectedAndDataUrlNormalized(rawPath, basePath),
        );
        const key = `${matcherName} ${path}`;
        if (BROADER_THAN_NEXT_15_5_BUT_MODELED_AS_MATCH.has(key)) {
          expect(expected).toBe(true);
          expect(localized.test(rawPath)).toBe(true);
          return;
        }
        if (BROADER_THAN_NEXT.has(key) && !(basePath !== "" && path === "/")) {
          expect(localized.test(rawPath)).toBe(true);
          expect(expected).toBe(false);
          return;
        }
        expect(localized.test(rawPath)).toBe(expected);
      });

      it("passes the manifest regex validation", () => {
        expect(() =>
          assertValidRegex(
            localizeMiddlewareMatcherRegex(
              MATCHERS[matcherName](basePath),
              LOCALES,
            ),
          ),
        ).not.toThrow();
      });
    });
  });

  it("matches a default locale path that has no locale prefix", () => {
    const regex = new RegExp(
      localizeMiddlewareMatcherRegex(MATCHERS.path("/docs"), LOCALES),
    );
    expect(regex.test("/docs/mw/x")).toBe(true);
  });

  it("matches a non default locale path", () => {
    const regex = new RegExp(
      localizeMiddlewareMatcherRegex(MATCHERS.path("/docs"), LOCALES),
    );
    expect(regex.test("/docs/fr/mw/x")).toBe(true);
  });

  it("does not match a path outside the basePath", () => {
    const regex = new RegExp(
      localizeMiddlewareMatcherRegex(MATCHERS.path("/docs"), LOCALES),
    );
    expect(regex.test("/mw/x")).toBe(false);
  });

  it("does not treat a path that starts with a locale-like string as a locale", () => {
    const regex = new RegExp(
      localizeMiddlewareMatcherRegex(MATCHERS.exactPage(""), LOCALES),
    );
    expect(regex.test("/entertainment")).toBe(true);
    expect(regex.test("/en/entertainment")).toBe(true);
    expect(regex.test("/enx/entertainment")).toBe(false);
  });

  it("does not treat a plain page path ending in a locale plus .json as a locale path", () => {
    const regex = new RegExp(
      localizeMiddlewareMatcherRegex(MATCHERS.root("/docs"), LOCALES),
    );
    expect(regex.test("/docs/fr.json")).toBe(false);
    expect(regex.test("/docs/en.json")).toBe(false);
    expect(regex.test(`/docs/_next/data/${BUILD_ID}/fr.json`)).toBe(true);
  });

  it("does not match an unconfigured locale segment", () => {
    const regex = new RegExp(
      localizeMiddlewareMatcherRegex(MATCHERS.path(""), LOCALES),
    );
    expect(regex.test("/zz/mw/x")).toBe(false);
  });

  it("matches a locale-less data url", () => {
    const regex = new RegExp(
      localizeMiddlewareMatcherRegex(MATCHERS.path("/docs"), LOCALES),
    );
    expect(regex.test(`/docs/_next/data/${BUILD_ID}/mw/x.json`)).toBe(true);
    expect(regex.test(`/docs/_next/data/${BUILD_ID}/fr/mw/x.json`)).toBe(true);
  });

  it("keeps a catch-all exclusion in force for a locale-prefixed path", () => {
    const regex = new RegExp(
      localizeMiddlewareMatcherRegex(
        MATCHERS.catchAllWithExclusions(""),
        LOCALES,
      ),
    );
    expect(regex.test("/fr/api/x")).toBe(false);
    expect(regex.test("/api/x")).toBe(false);
    expect(regex.test("/fr/page")).toBe(true);
    expect(regex.test("/page")).toBe(true);
  });

  it("does not run for internal next paths", () => {
    const regex = new RegExp(
      localizeMiddlewareMatcherRegex(
        MATCHERS.catchAllWithExclusions(""),
        LOCALES,
      ),
    );
    expect(regex.test("/_next/image")).toBe(false);
  });

  it("matches every path and reports a matcher that does not start with the data prefix", () => {
    const noHead = String.raw`^\/admin(?:\/(.*))?[\/#\?]?$`;
    const onUnrecognized = vi.fn();
    const localized = localizeMiddlewareMatcherRegex(noHead, LOCALES, {
      onUnrecognized,
    });
    expect(onUnrecognized).toHaveBeenCalledExactlyOnceWith(noHead);
    expect(new RegExp(localized).test("/about")).toBe(true);
    expect(new RegExp(localized).test("/admin/x")).toBe(true);
    expect(() => assertValidRegex(localized)).not.toThrow();
  });

  it("leaves the matcher unchanged when no locales are configured", () => {
    const source = MATCHERS.path("");
    expect(localizeMiddlewareMatcherRegex(source, [])).toBe(source);
  });

  it("is idempotent", () => {
    const once = localizeMiddlewareMatcherRegex(
      MATCHERS.path("/docs"),
      LOCALES,
    );
    expect(localizeMiddlewareMatcherRegex(once, LOCALES)).toBe(once);
  });

  describe("user segments shaped like a locale group", () => {
    const USER_SEGMENT = String.raw`(?:\/([^/.]{1,}))`;
    const LOCALE_GROUP_AND_DATA = String.raw`(?:\/(_next\/data\/[^/]{1,}))?(?:\/((?!_next\/)[^/.]{1,}))`;
    const DATA = String.raw`(?:\/(_next\/data\/[^/]{1,}))?`;

    it("keeps a locale:false matcher with such a user segment and also matches without the segment", () => {
      const source = String.raw`^\/docs${DATA}${USER_SEGMENT}\/x[\/#\?]?$`;
      const localized = localizeMiddlewareMatcherRegex(source, LOCALES);
      const regex = new RegExp(localized);
      expect(regex.test("/docs/abc/x")).toBe(true);
      expect(regex.test("/docs/x")).toBe(true);
      expect(regex.test("/docs/abc/y")).toBe(false);
    });

    it("rewrites only the locale group when the matcher also has such a user segment", () => {
      const source = String.raw`^\/docs${LOCALE_GROUP_AND_DATA}${USER_SEGMENT}\/x[\/#\?]?$`;
      const localized = localizeMiddlewareMatcherRegex(source, LOCALES);
      expect(localized).toContain(USER_SEGMENT);
      const regex = new RegExp(localized);
      expect(regex.test("/docs/abc/x")).toBe(true);
      expect(regex.test("/docs/fr/abc/x")).toBe(true);
      expect(regex.test("/docs/zz/abc/x")).toBe(false);
    });

    it("does not treat a user segment after the data prefix of a longer prefix as a locale group", () => {
      const source = String.raw`^\/docs\/mw${DATA}${USER_SEGMENT}[\/#\?]?$`;
      const regex = new RegExp(localizeMiddlewareMatcherRegex(source, LOCALES));
      expect(regex.test("/docs/mw/abc")).toBe(true);
      expect(regex.test("/docs/mw")).toBe(true);
      expect(regex.test("/docs/other")).toBe(false);
    });

    it("matches every path and reports when something other than a basePath precedes the data prefix", () => {
      const source = String.raw`^(?:\/(a|b))${LOCALE_GROUP_AND_DATA}\/x[\/#\?]?$`;
      const onUnrecognized = vi.fn();
      const localized = localizeMiddlewareMatcherRegex(source, LOCALES, {
        onUnrecognized,
      });
      expect(onUnrecognized).toHaveBeenCalledExactlyOnceWith(source);
      expect(new RegExp(localized).test("/anything/at/all")).toBe(true);
    });
  });

  it("escapes locale characters that are special in a regex", () => {
    const regex = new RegExp(
      localizeMiddlewareMatcherRegex(MATCHERS.path(""), ["en", "zh-Hans.CN"]),
    );
    expect(regex.test("/zh-hans.cn/mw/x")).toBe(true);
    expect(regex.test("/zh-hansxcn/mw/x")).toBe(false);
  });

  it("prefers the longer locale when one locale prefixes another", () => {
    const regex = new RegExp(
      localizeMiddlewareMatcherRegex(MATCHERS.path(""), ["en", "en-US"]),
    );
    expect(regex.test("/en-US/mw/x")).toBe(true);
    expect(regex.test("/en/mw/x")).toBe(true);
  });
});

function realBody(
  source: string,
  matchers: readonly RealNextMatcher[] = REAL_NEXT_MATCHERS,
): string {
  const fixture = matchers.find(
    (matcher) =>
      matcher.localeFalse &&
      matcher.basePath === "" &&
      matcher.source === source,
  );
  return fixture!.regexp.slice(`^${DATA_PREFIX}`.length);
}

const LOCALE_FALSE_BODIES: Record<string, string> = {
  catchAllWithExclusions: realBody("/((?!api|_next/static|favicon.ico).*)"),
  catchAllWithManyExclusions: realBody(
    "/((?!api|_next/static|_next/image|favicon.ico|robots.txt).*)",
  ),
  path: realBody("/mw/:path*"),
  prefixPath: realBody("/nolocale/:path*"),
  root: realBody("/"),
  rootWithoutRscSuffix: realBody("/", REAL_NEXT_15_5_15_MATCHERS),
  optionalCatchAll: realBody("/:path*"),
  requiredCatchAll: realBody("/:path+"),
  explicitDefaultLocale: realBody("/en/mw/:path*"),
  explicitDefaultLocaleOnly: realBody("/en"),
  explicitOtherLocale: realBody("/fr/mw/:path*"),
  defaultLocaleThenOptionalCatchAll: realBody("/en/:path*"),
  otherLocaleThenOptionalCatchAll: realBody("/fr/:path*"),
  optionalParamThenParam: realBody("/:a?/:b/x"),
  optionalParamThenLocaleAlternation: realBody("/:a?/(en|fr)/x"),
  optionalOtherAlternationThenParam: realBody("/(fr|de)?/:b/x"),
  optionalLocaleAlternationThenParam: realBody("/(en|fr)?/:b/x"),
  optionalDefaultLocaleLiteralThenParam: realBody("{/en}?/:b/x"),
  localeAlternation: realBody("/(en|fr)/mw/:path*"),
  otherLocaleAlternation: realBody("/(fr|de)/mw/:path*"),
  segmentParam: realBody("/:locale/mw/:path*"),
  optionalSegmentParam: realBody("/:locale?/mw/:path*"),
  optionalSegmentParamThenDefaultLocale: realBody("/:locale?/en/x"),
  constrainedParam: realBody("/(\\d+)/mw/:path*"),
  repeatedGroup: realBody("/(a)+/mw/:path*"),
};

const REAL_NEXT_PATHS = [
  "/",
  "/mw",
  "/mw/x",
  "/mw/x/",
  "/mw/x.json",
  "/en/mw/x",
  "/fr/mw/x",
  "/FR/mw/x",
  "/zz/mw/x",
  "/enx/mw/x",
  "/en/en/mw",
  "/fr",
  "/FR",
  "/en",
  "/fr/",
  "/en/",
  "/fr.json",
  "/en.json",
  "/index",
  "/fr/index",
  "/foo",
  "/fr/foo",
  "/zz/foo",
  "/enx",
  "/nolocale/x",
  "/fr/nolocale/x",
  "/en/nolocale/x",
  `/_next/data/${BUILD_ID}/mw/x.json`,
  `/_next/data/${BUILD_ID}/fr/mw/x.json`,
  `/_next/data/${BUILD_ID}/en/mw/x.json`,
  `/_next/data/${BUILD_ID}/zz/mw/x.json`,
  `/_next/data/${BUILD_ID}/en.json`,
  `/_next/data/${BUILD_ID}/fr.json`,
  `/_next/data/${BUILD_ID}/index.json`,
  `/_next/data/${BUILD_ID}/foo.json`,
  `/_next/data/${BUILD_ID}/fr/foo.json`,
  `/_next/data/${BUILD_ID}/nolocale/x.json`,
  `/_next/data/${BUILD_ID}/fr/nolocale/x.json`,
  `/_next/data/${BUILD_ID}/api/x.json`,
  "/api/x",
  "/fr/api/x",
  "/en/api/x",
  "/_next/static/x.js",
  "/_next/image",
  "/fr/_next/static/x.js",
  "/favicon.ico",
  "/fr/favicon.ico",
  "/robots.txt",
];

const REAL_NEXT_CATCH_ALL_DID_NOT_RUN = new Set([
  "/mw/x/",
  "/fr/",
  "/_next/static/x.js",
]);

const NEVER_RUNS_ON_REAL_NEXT = new Set(["path", "prefixPath"]);

function localeFalseRegex(basePath: string, body: string): string {
  const base = basePath.replace(/\//g, String.raw`\/`);
  return `^${base}${DATA_PREFIX}${body}`;
}

function realNextRan(
  shape: string,
  original: RegExp,
  rawPath: string,
  basePath: string,
  path: string,
): boolean {
  if (shape === "catchAllWithExclusions") {
    return !REAL_NEXT_CATCH_ALL_DID_NOT_RUN.has(path);
  }
  if (NEVER_RUNS_ON_REAL_NEXT.has(shape)) {
    return false;
  }
  return original.test(
    withDefaultLocaleInjectedAndDataUrlNormalized(rawPath, basePath),
  );
}

const SHAPES_THAT_MATCH_EVERY_PATH = [
  "constrainedParam",
  "repeatedGroup",
  "optionalSegmentParamThenDefaultLocale",
  "defaultLocaleThenOptionalCatchAll",
  "optionalParamThenParam",
  "optionalParamThenLocaleAlternation",
  "optionalOtherAlternationThenParam",
  "optionalLocaleAlternationThenParam",
  "optionalDefaultLocaleLiteralThenParam",
];

const OVER_MATCH_WITHOUT_BASE_PATH: Record<string, string[]> = {
  catchAllWithExclusions: ["/mw/x/", "/fr/"],
  path: [
    "/mw",
    "/mw/x",
    "/mw/x/",
    "/mw/x.json",
    `/_next/data/${BUILD_ID}/mw/x.json`,
  ],
  prefixPath: ["/nolocale/x", `/_next/data/${BUILD_ID}/nolocale/x.json`],
  root: ["/", "/index", `/_next/data/${BUILD_ID}/index.json`],
  rootWithoutRscSuffix: ["/", "/index", `/_next/data/${BUILD_ID}/index.json`],
  explicitDefaultLocaleOnly: ["/en.json"],
  otherLocaleThenOptionalCatchAll: ["/fr.json"],
  segmentParam: [
    "/zz/mw/x",
    "/enx/mw/x",
    `/_next/data/${BUILD_ID}/zz/mw/x.json`,
  ],
  optionalSegmentParam: [
    "/zz/mw/x",
    "/enx/mw/x",
    `/_next/data/${BUILD_ID}/zz/mw/x.json`,
  ],
};

describe("localizeMiddlewareMatcherRegex for locale:false matchers", () => {
  describe.each([
    { name: "without basePath", basePath: "" },
    { name: "with basePath", basePath: "/docs" },
  ])("$name", ({ basePath }) => {
    describe.each(Object.keys(LOCALE_FALSE_BODIES))("shape %s", (shape) => {
      const source = localeFalseRegex(basePath, LOCALE_FALSE_BODIES[shape]);
      const original = new RegExp(source);
      const localizedSource = localizeMiddlewareMatcherRegex(source, LOCALES, {
        defaultLocale: DEFAULT_LOCALE,
      });
      const localized = new RegExp(localizedSource);

      it.each(REAL_NEXT_PATHS)("runs wherever Next runs on %s", (path) => {
        const rawPath = withBase(basePath, path);
        if (realNextRan(shape, original, rawPath, basePath, path)) {
          expect(localized.test(rawPath)).toBe(true);
        }
      });

      it("matches no fewer paths than the original regex", () => {
        for (const path of REAL_NEXT_PATHS) {
          const rawPath = withBase(basePath, path);
          if (original.test(rawPath)) {
            expect(localized.test(rawPath)).toBe(true);
          }
        }
      });

      it("passes the manifest regex validation", () => {
        expect(() => assertValidRegex(localizedSource)).not.toThrow();
      });

      it("is idempotent", () => {
        expect(
          localizeMiddlewareMatcherRegex(localizedSource, LOCALES, {
            defaultLocale: DEFAULT_LOCALE,
          }),
        ).toBe(localizedSource);
      });

      it("stays small", () => {
        expect(localizedSource.length).toBeLessThan(source.length * 2 + 100);
      });
    });
  });

  describe.each(
    Object.keys(LOCALE_FALSE_BODIES).filter(
      (shape) => !SHAPES_THAT_MATCH_EVERY_PATH.includes(shape),
    ),
  )("documented over-match of shape %s", (shape) => {
    it("matches exactly the documented paths that Next does not run on", () => {
      const source = localeFalseRegex("", LOCALE_FALSE_BODIES[shape]);
      const original = new RegExp(source);
      const localized = new RegExp(
        localizeMiddlewareMatcherRegex(source, LOCALES, {
          defaultLocale: DEFAULT_LOCALE,
        }),
      );
      const over = REAL_NEXT_PATHS.filter(
        (path) =>
          localized.test(path) && !realNextRan(shape, original, path, "", path),
      );
      expect(over).toEqual(OVER_MATCH_WITHOUT_BASE_PATH[shape] ?? []);
    });
  });

  describe("with the Next matchers measured on real builds", () => {
    it("runs for a catch-all with exclusions on a bare basePath", () => {
      const localized = new RegExp(
        localizeMiddlewareMatcherRegex(
          localeFalseRegex("/docs", LOCALE_FALSE_BODIES.catchAllWithExclusions),
          LOCALES,
          { defaultLocale: DEFAULT_LOCALE },
        ),
      );
      expect(localized.test("/docs")).toBe(true);
      expect(localized.test("/docs/api/x")).toBe(true);
      expect(localized.test("/docs/favicon.ico")).toBe(true);
      expect(localized.test(`/docs/_next/data/${BUILD_ID}/api/x.json`)).toBe(
        true,
      );
    });

    it("keeps a static asset exclusion for internal next paths", () => {
      const localized = new RegExp(
        localizeMiddlewareMatcherRegex(
          localeFalseRegex("", LOCALE_FALSE_BODIES.catchAllWithExclusions),
          LOCALES,
          { defaultLocale: DEFAULT_LOCALE },
        ),
      );
      expect(localized.test("/_next/static/x.js")).toBe(false);
      expect(localized.test("/fr/_next/static/x.js")).toBe(true);
    });

    it("leaves exact path matchers that Next never runs unchanged", () => {
      for (const shape of [
        "path",
        "prefixPath",
        "root",
        "rootWithoutRscSuffix",
      ]) {
        const source = localeFalseRegex("/docs", LOCALE_FALSE_BODIES[shape]);
        expect(
          localizeMiddlewareMatcherRegex(source, LOCALES, {
            defaultLocale: DEFAULT_LOCALE,
          }),
        ).toBe(source);
      }
    });

    it("makes an explicit default locale prefix optional", () => {
      const localized = new RegExp(
        localizeMiddlewareMatcherRegex(
          localeFalseRegex("", LOCALE_FALSE_BODIES.explicitDefaultLocale),
          LOCALES,
          { defaultLocale: DEFAULT_LOCALE },
        ),
      );
      expect(localized.test("/mw/x")).toBe(true);
      expect(localized.test("/en/mw/x")).toBe(true);
      expect(localized.test("/fr/mw/x")).toBe(false);
    });

    it.each(["", "/docs"])(
      "runs for the root data url when the path is only the default locale with basePath %j",
      (basePath) => {
        const source = localeFalseRegex(
          basePath,
          LOCALE_FALSE_BODIES.explicitDefaultLocaleOnly,
        );
        const localizedSource = localizeMiddlewareMatcherRegex(
          source,
          LOCALES,
          { defaultLocale: DEFAULT_LOCALE },
        );
        const localized = new RegExp(localizedSource);
        expect(
          localized.test(`${basePath}/_next/data/${BUILD_ID}/index.json`),
        ).toBe(true);
        expect(
          localized.test(`${basePath}/_next/data/${BUILD_ID}/en.json`),
        ).toBe(true);
        expect(localized.test(withBase(basePath, "/"))).toBe(true);
        expect(localized.test(`${basePath}/index`)).toBe(false);
        expect(
          localizeMiddlewareMatcherRegex(localizedSource, LOCALES, {
            defaultLocale: DEFAULT_LOCALE,
          }),
        ).toBe(localizedSource);
        expect(() => assertValidRegex(localizedSource)).not.toThrow();
      },
    );

    it("leaves an explicit non default locale prefix unchanged", () => {
      const source = localeFalseRegex(
        "",
        LOCALE_FALSE_BODIES.explicitOtherLocale,
      );
      expect(
        localizeMiddlewareMatcherRegex(source, LOCALES, {
          defaultLocale: DEFAULT_LOCALE,
        }),
      ).toBe(source);
    });

    it("treats every configured locale as the default when none is given", () => {
      const localized = new RegExp(
        localizeMiddlewareMatcherRegex(
          localeFalseRegex("", LOCALE_FALSE_BODIES.explicitOtherLocale),
          LOCALES,
        ),
      );
      expect(localized.test("/mw/x")).toBe(true);
    });
  });

  describe("unrecognized shapes", () => {
    it.each(["constrainedParam", "repeatedGroup"])(
      "reports %s and matches every path under the basePath",
      (shape) => {
        const source = localeFalseRegex("/docs", LOCALE_FALSE_BODIES[shape]);
        const onUnrecognized = vi.fn();
        const localizedSource = localizeMiddlewareMatcherRegex(
          source,
          LOCALES,
          { defaultLocale: DEFAULT_LOCALE, onUnrecognized },
        );
        expect(onUnrecognized).toHaveBeenCalledExactlyOnceWith(source);
        const localized = new RegExp(localizedSource);
        expect(localized.test("/docs")).toBe(true);
        expect(localized.test("/docs/anything/else")).toBe(true);
        expect(localized.test(`/docs/_next/data/${BUILD_ID}/x.json`)).toBe(
          true,
        );
        expect(localized.test("/docsx")).toBe(false);
        expect(localized.test("/other")).toBe(false);
        expect(localized.test("/docs/_next/static/x.js")).toBe(false);
        expect(() => assertValidRegex(localizedSource)).not.toThrow();
        expect(
          localizeMiddlewareMatcherRegex(localizedSource, LOCALES, {
            onUnrecognized,
          }),
        ).toBe(localizedSource);
        expect(onUnrecognized).toHaveBeenCalledTimes(1);
      },
    );

    it("reports an optional segment before a default locale literal", () => {
      const onUnrecognized = vi.fn();
      localizeMiddlewareMatcherRegex(
        localeFalseRegex(
          "",
          LOCALE_FALSE_BODIES.optionalSegmentParamThenDefaultLocale,
        ),
        LOCALES,
        { defaultLocale: DEFAULT_LOCALE, onUnrecognized },
      );
      expect(onUnrecognized).toHaveBeenCalledTimes(1);
    });

    it("does not report recognized shapes", () => {
      const onUnrecognized = vi.fn();
      for (const body of Object.keys(LOCALE_FALSE_BODIES).filter(
        (shape) => !SHAPES_THAT_MATCH_EVERY_PATH.includes(shape),
      )) {
        localizeMiddlewareMatcherRegex(
          localeFalseRegex("/docs", LOCALE_FALSE_BODIES[body]),
          LOCALES,
          { defaultLocale: DEFAULT_LOCALE, onUnrecognized },
        );
      }
      expect(onUnrecognized).not.toHaveBeenCalled();
    });
  });
});

const UNRECOGNIZED_REAL_SHAPES: Record<string, string> = {
  "/:locale?/en/x": "an optional segment before a default locale literal",
  "/(\\d+)/mw/:path*": "a constrained parameter in the locale position",
  "/(a)+/mw/:path*": "a repeated group in the locale position",
  "/en/:path*": "a default locale literal before an optional catch-all",
  "/:a?/:b/x": "an optional param before a param",
  "/:a?/(en|fr)/x": "an optional param before a locale alternation",
  "/(fr|de)?/:b/x": "an optional alternation before a param",
  "/(en|fr)?/:b/x": "an optional locale alternation before a param",
  "{/en}?/:b/x": "an optional default locale literal before a param",
  "/en-:region/:path*": "a default locale prefix running into a param",
  "/e:rest/:path*": "a default locale prefix running into a param",
  "/:a?/en-:r/x": "an optional param before a literal running into a param",
  "/:a-US/x": "a param running into a default locale suffix",
  "/(e|en-U)S/x": "an alternation running into a default locale suffix",
};

describe.each([
  { nextVersion: "16.4.6", matchers: REAL_NEXT_MATCHERS },
  { nextVersion: "15.5.15", matchers: REAL_NEXT_15_5_15_MATCHERS },
])(
  "localizeMiddlewareMatcherRegex on regexes emitted by Next $nextVersion",
  ({ matchers }) => {
    const recognized = matchers.filter(
      (matcher) =>
        !(matcher.localeFalse && matcher.source in UNRECOGNIZED_REAL_SHAPES),
    );
    const unrecognized = matchers.filter(
      (matcher) =>
        matcher.localeFalse && matcher.source in UNRECOGNIZED_REAL_SHAPES,
    );
    const label = (matcher: RealNextMatcher) =>
      `${matcher.localeFalse ? "locale:false" : "ordinary"} ${matcher.source} basePath=${JSON.stringify(matcher.basePath)}`;

    it.each(recognized.map((matcher) => [label(matcher), matcher] as const))(
      "localizes %s without an unrecognized report",
      (_name, matcher) => {
        const onUnrecognized = vi.fn();
        const options = { defaultLocale: DEFAULT_LOCALE, onUnrecognized };
        const localized = localizeMiddlewareMatcherRegex(
          matcher.regexp,
          LOCALES,
          options,
        );
        expect(onUnrecognized).not.toHaveBeenCalled();
        expect(() => assertValidRegex(localized)).not.toThrow();
        expect(
          localizeMiddlewareMatcherRegex(localized, LOCALES, options),
        ).toBe(localized);
        expect(onUnrecognized).not.toHaveBeenCalled();
      },
    );

    it.each(unrecognized.map((matcher) => [label(matcher), matcher] as const))(
      "reports %s as unrecognized",
      (_name, matcher) => {
        const onUnrecognized = vi.fn();
        localizeMiddlewareMatcherRegex(matcher.regexp, LOCALES, {
          defaultLocale: DEFAULT_LOCALE,
          onUnrecognized,
        });
        expect(onUnrecognized).toHaveBeenCalledExactlyOnceWith(matcher.regexp);
        expect(UNRECOGNIZED_REAL_SHAPES[matcher.source]).toBeTypeOf("string");
      },
    );

    it.each(["", "/docs"])(
      "rebuilds every locale:false fixture from its body for basePath %j",
      (basePath) => {
        for (const matcher of matchers.filter(
          (m) => m.localeFalse && m.basePath === basePath,
        )) {
          expect(
            localeFalseRegex(basePath, realBody(matcher.source, matchers)),
          ).toBe(matcher.regexp);
        }
      },
    );

    describe.each(["", "/docs"])(
      "the locale:false root with basePath %j",
      (basePath) => {
        const source = matchers.find(
          (m) => m.localeFalse && m.basePath === basePath && m.source === "/",
        )!.regexp;
        const localized = localizeMiddlewareMatcherRegex(source, LOCALES, {
          defaultLocale: DEFAULT_LOCALE,
        });
        const regex = new RegExp(localized);

        it("is left unchanged", () => {
          expect(localized).toBe(source);
        });

        it("matches the site root and its index forms", () => {
          for (const path of [
            "/",
            "/index",
            "/index.json",
            "/.json",
            "/_next/data/abc123/index.json",
          ]) {
            expect(regex.test(withBase(basePath, path))).toBe(true);
          }
        });

        it("does not match a locale root or any other page", () => {
          for (const path of [
            "/en",
            "/fr",
            "/en/",
            "/fr/",
            "/en/index",
            "/about",
            "/en/about",
            "/_next/static/x.js",
          ]) {
            expect(regex.test(withBase(basePath, path))).toBe(false);
          }
        });

        it("never runs on real Next, which injects the default locale before matching", () => {
          const original = new RegExp(source);
          for (const path of REAL_NEXT_PATHS) {
            const rawPath = withBase(basePath, path);
            expect(
              original.test(
                withDefaultLocaleInjectedAndDataUrlNormalized(
                  rawPath,
                  basePath,
                ),
              ),
            ).toBe(false);
          }
        });
      },
    );

    describe.each(Object.keys(UNRECOGNIZED_REAL_SHAPES))(
      "the unrecognized shape %s",
      (source) => {
        const fixtures = unrecognized.filter((m) => m.source === source);

        it("is reported exactly once per regex and matches the raw path /x", () => {
          for (const fixture of fixtures) {
            const onUnrecognized = vi.fn();
            const localized = localizeMiddlewareMatcherRegex(
              fixture.regexp,
              LOCALES,
              { defaultLocale: DEFAULT_LOCALE, onUnrecognized },
            );
            expect(onUnrecognized).toHaveBeenCalledTimes(1);
            expect(
              new RegExp(localized).test(withBase(fixture.basePath, "/x")),
            ).toBe(true);
          }
        });
      },
    );
  },
);

describe.each([
  { nextVersion: "16.4.6", matchers: REAL_NEXT_MATCHERS },
  { nextVersion: "15.5.15", matchers: REAL_NEXT_15_5_15_MATCHERS },
])(
  "a default locale literal that runs into a param on regexes emitted by Next $nextVersion",
  ({ matchers }) => {
    const HYPHENATED_LOCALES = ["en-US", "fr", "de"];
    const RUN_INTO_PARAM_SOURCES = [
      "/en-:region/:path*",
      "/e:rest/:path*",
      "/:a?/en-:r/x",
      "/:a-US/x",
      "/(e|en-U)S/x",
    ];
    const RAW_PATHS = [
      "/",
      "/x",
      "/about",
      "/x/y",
      "/x/",
      "/en-US",
      "/en-US/x",
      "/EN-us/x",
      "/en-zz/x",
      "/en-zz",
      "/en-x",
      "/en-x/y",
      "/en-",
      "/e",
      "/e/x",
      "/ex",
      "/ex/y",
      "/fr",
      "/fr/x",
      "/fr/en-x",
      "/de/en-x/x",
      "/zz",
      `/_next/data/${BUILD_ID}/index.json`,
      `/_next/data/${BUILD_ID}/x.json`,
      `/_next/data/${BUILD_ID}/en-x/y.json`,
      `/_next/data/${BUILD_ID}/en-US.json`,
      `/_next/data/${BUILD_ID}/fr/x.json`,
    ];

    describe.each(["", "/docs"])("with basePath %j", (basePath) => {
      const config: FuzzConfig = {
        locales: HYPHENATED_LOCALES,
        defaultLocale: "en-US",
        domainDefaultLocales: [],
        basePath,
      };

      describe.each(RUN_INTO_PARAM_SOURCES)("source %s", (source) => {
        const fixtures = matchers.filter(
          (m) => m.source === source && m.basePath === basePath,
        );

        it.each(
          fixtures.map(
            (m) => [m.localeFalse ? "locale:false" : "ordinary", m] as const,
          ),
        )(
          "never runs on fewer paths than Next does for %s",
          (_name, fixture) => {
            const localized = new RegExp(
              localizeMiddlewareMatcherRegex(
                fixture.regexp,
                HYPHENATED_LOCALES,
                {
                  defaultLocale: "en-US",
                  ...(basePath !== "" ? { basePath } : {}),
                },
              ),
            );
            const original = new RegExp(fixture.regexp);
            const nextRuns = RAW_PATHS.filter((path) =>
              pathsNextTests(withBase(basePath, path), config, "en-US").some(
                (tested) => original.test(tested),
              ),
            );
            if (fixture.localeFalse) {
              expect(nextRuns.length).toBeGreaterThan(0);
            }
            for (const path of nextRuns) {
              expect([path, localized.test(withBase(basePath, path))]).toEqual([
                path,
                true,
              ]);
            }
          },
        );

        it("reports the locale:false regex once and not the ordinary one", () => {
          for (const fixture of fixtures) {
            const onUnrecognized = vi.fn();
            localizeMiddlewareMatcherRegex(fixture.regexp, HYPHENATED_LOCALES, {
              defaultLocale: "en-US",
              onUnrecognized,
            });
            expect(onUnrecognized).toHaveBeenCalledTimes(
              fixture.localeFalse ? 1 : 0,
            );
          }
        });
      });
    });
  },
);

describe.each(["", "/docs"])(
  "the locale:false catch-all /(.*) with basePath %j",
  (basePath) => {
    const source = REAL_NEXT_MATCHERS.find(
      (m) => m.localeFalse && m.source === "/(.*)" && m.basePath === basePath,
    )!.regexp;

    it("runs on every path under the basePath without reporting", () => {
      const onUnrecognized = vi.fn();
      const localized = new RegExp(
        localizeMiddlewareMatcherRegex(source, LOCALES, {
          defaultLocale: DEFAULT_LOCALE,
          onUnrecognized,
        }),
      );
      for (const path of REAL_NEXT_PATHS) {
        expect([path, localized.test(withBase(basePath, path))]).toEqual([
          path,
          true,
        ]);
      }
      expect(localized.test(basePath === "" ? "/" : basePath)).toBe(true);
      expect(onUnrecognized).not.toHaveBeenCalled();
    });
  },
);

describe("localizeMiddlewareMatcherRegex for matchers that match every path", () => {
  const MATCH_EVERY_PATH_SOURCES = [
    ".*",
    "^.*$",
    "^/.*$",
    String.raw`^\/.*$`,
    String.raw`^[\s\S]*$`,
  ];

  it.each(MATCH_EVERY_PATH_SOURCES)(
    "leaves %s unchanged without a report",
    (source) => {
      const onUnrecognized = vi.fn();
      expect(
        localizeMiddlewareMatcherRegex(source, LOCALES, {
          defaultLocale: DEFAULT_LOCALE,
          onUnrecognized,
        }),
      ).toBe(source);
      expect(onUnrecognized).not.toHaveBeenCalled();
    },
  );

  it("does not warn about a default matcher while wrapping a middleware", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const globals = globalThis as { _ROUTES?: unknown };
    globals._ROUTES = [{ regex: [...MATCH_EVERY_PATH_SOURCES] }];
    try {
      withNextConfig(() => new Response(null), {
        i18n: { locales: LOCALES, defaultLocale: DEFAULT_LOCALE },
      });
      expect((globals._ROUTES as { regex: string[] }[])[0].regex).toEqual(
        MATCH_EVERY_PATH_SOURCES,
      );
      expect(warn).not.toHaveBeenCalled();
    } finally {
      delete globals._ROUTES;
      warn.mockRestore();
    }
  });

  it("does not warn about a default matcher in localizeEdgeRoutes", () => {
    const onUnrecognized = vi.fn();
    const routes = [{ name: "/", page: "/", regex: [".*"] }];
    localizeEdgeRoutes(routes, LOCALES, { onUnrecognized });
    expect(routes[0].regex).toEqual([".*"]);
    expect(onUnrecognized).not.toHaveBeenCalled();
  });
});

describe("localizeMiddlewareMatcherRegex fallback for unrecognized regexes", () => {
  const unrecognizedSource = String.raw`^\/admin$`;

  it("does not run on internal next paths other than data urls", () => {
    const regex = new RegExp(
      localizeMiddlewareMatcherRegex(unrecognizedSource, LOCALES),
    );
    expect(regex.test("/anything/at/all")).toBe(true);
    expect(regex.test(`/_next/data/${BUILD_ID}/x.json`)).toBe(true);
    expect(regex.test("/_next/static/x.js")).toBe(false);
    expect(regex.test("/_next/image")).toBe(false);
  });

  it("keeps the basePath when it is known", () => {
    const regex = new RegExp(
      localizeMiddlewareMatcherRegex(unrecognizedSource, LOCALES, {
        basePath: "/docs",
      }),
    );
    expect(regex.test("/docs")).toBe(true);
    expect(regex.test("/docs/anything")).toBe(true);
    expect(regex.test(`/docs/_next/data/${BUILD_ID}/x.json`)).toBe(true);
    expect(regex.test("/docs/_next/static/x.js")).toBe(false);
    expect(regex.test("/docsx")).toBe(false);
    expect(regex.test("/other")).toBe(false);
  });

  it("is idempotent without a report", () => {
    const onUnrecognized = vi.fn();
    const options = { basePath: "/docs", onUnrecognized };
    const once = localizeMiddlewareMatcherRegex(
      unrecognizedSource,
      LOCALES,
      options,
    );
    expect(localizeMiddlewareMatcherRegex(once, LOCALES, options)).toBe(once);
    expect(onUnrecognized).toHaveBeenCalledTimes(1);
  });

  it("passes the manifest regex validation", () => {
    expect(() =>
      assertValidRegex(
        localizeMiddlewareMatcherRegex(unrecognizedSource, LOCALES, {
          basePath: "/a(b)",
        }),
      ),
    ).not.toThrow();
  });
});

describe("localizeMiddlewareMatcherRegex with a basePath that contains parentheses", () => {
  const escapedBasePathSource = String.raw`^\/a\(b\)(?:\/(_next\/data\/[^/]{1,}))?(?:\/((?!_next\/)[^/.]{1,}))\/mw[\/#\?]?$`;
  const unescapedBasePathSource = String.raw`^\/a(b)(?:\/(_next\/data\/[^/]{1,}))?(?:\/((?!_next\/)[^/.]{1,}))\/mw[\/#\?]?$`;

  it("localizes an escaped basePath without a report", () => {
    const onUnrecognized = vi.fn();
    const localizedSource = localizeMiddlewareMatcherRegex(
      escapedBasePathSource,
      LOCALES,
      { onUnrecognized },
    );
    const regex = new RegExp(localizedSource);
    expect(onUnrecognized).not.toHaveBeenCalled();
    expect(regex.test("/a(b)/mw")).toBe(true);
    expect(regex.test("/a(b)/fr/mw")).toBe(true);
    expect(regex.test("/a(b)/zz/mw")).toBe(false);
    expect(regex.test("/a(b)/_next/static/x.js")).toBe(false);
    expect(regex.test("/_next/static/x.js")).toBe(false);
    expect(regex.test("/other/mw")).toBe(false);
  });

  it("keeps the guard and basePath for an unescaped basePath that is a group", () => {
    const onUnrecognized = vi.fn();
    const regex = new RegExp(
      localizeMiddlewareMatcherRegex(unescapedBasePathSource, LOCALES, {
        basePath: "/a(b)",
        onUnrecognized,
      }),
    );
    expect(onUnrecognized).toHaveBeenCalledTimes(1);
    expect(regex.test("/a(b)/mw")).toBe(true);
    expect(regex.test("/a(b)/_next/static/x.js")).toBe(false);
    expect(regex.test("/_next/static/x.js")).toBe(false);
    expect(regex.test("/_next/image")).toBe(false);
  });
});

describe("localizeMiddlewareMatcherRegex on a regex that only contains the internal path guard text", () => {
  it("localizes a matcher whose own text contains the guard", () => {
    const source = String.raw`^(?:\/(_next\/data\/[^/]{1,}))?(?:\/((?!_next\/)[^/.]{1,}))\/mw(?!\/_next\/)[\/#\?]?$`;
    const onUnrecognized = vi.fn();
    const localized = localizeMiddlewareMatcherRegex(source, LOCALES, {
      onUnrecognized,
    });
    expect(localized).not.toBe(source);
    expect(onUnrecognized).not.toHaveBeenCalled();
    expect(new RegExp(localized).test("/mw")).toBe(true);
  });

  it("reports an unrecognized regex that contains the guard text", () => {
    const source = String.raw`^\/admin(?!\/_next\/)$`;
    const onUnrecognized = vi.fn();
    localizeMiddlewareMatcherRegex(source, LOCALES, { onUnrecognized });
    expect(onUnrecognized).toHaveBeenCalledExactlyOnceWith(source);
  });
});

describe("localizeMiddlewareMatcherRegex with i18n domains", () => {
  const source = localeFalseRegex("", realBody("/fr/mw/:path*"));
  const domains = [
    { domain: "example.fr", defaultLocale: "fr" },
    { domain: "example.com", defaultLocale: "en", locales: ["en"] },
  ];

  it("runs a matcher with a domain default locale prefix on the unprefixed path", () => {
    const options = localizeOptionsFor({
      i18n: { locales: LOCALES, defaultLocale: DEFAULT_LOCALE, domains },
    });
    const regex = new RegExp(
      localizeMiddlewareMatcherRegex(source, LOCALES, options),
    );
    expect(regex.test("/mw/x")).toBe(true);
    expect(regex.test("/fr/mw/x")).toBe(true);
    expect(regex.test("/en/mw/x")).toBe(false);
  });

  it("leaves the matcher unchanged without domains", () => {
    const options = localizeOptionsFor({
      i18n: { locales: LOCALES, defaultLocale: DEFAULT_LOCALE },
    });
    expect(localizeMiddlewareMatcherRegex(source, LOCALES, options)).toBe(
      source,
    );
  });

  it("ignores a domain without a string default locale", () => {
    expect(
      localizeOptionsFor({
        i18n: {
          locales: LOCALES,
          defaultLocale: DEFAULT_LOCALE,
          domains: [null, {}, { defaultLocale: 3 }],
        },
      }).domainDefaultLocales,
    ).toEqual([]);
  });

  it("passes the basePath and default locales to the localizer", () => {
    expect(
      localizeOptionsFor({
        basePath: "/docs",
        i18n: { locales: LOCALES, defaultLocale: DEFAULT_LOCALE, domains },
      }),
    ).toEqual({
      defaultLocale: DEFAULT_LOCALE,
      domainDefaultLocales: ["fr", "en"],
      basePath: "/docs",
    });
  });

  it("returns no options without i18n", () => {
    expect(localizeOptionsFor(undefined)).toEqual({});
  });
});

describe("pickMiddlewareNextConfig", () => {
  it("returns undefined without i18n", () => {
    expect(pickMiddlewareNextConfig({ trailingSlash: true })).toBeUndefined();
    expect(pickMiddlewareNextConfig(undefined)).toBeUndefined();
  });

  it("returns undefined for an app with only a basePath", () => {
    expect(pickMiddlewareNextConfig({ basePath: "/docs" })).toBeUndefined();
  });

  it("keeps basePath, trailingSlash and i18n only", () => {
    expect(
      pickMiddlewareNextConfig({
        basePath: "/docs",
        trailingSlash: true,
        images: {},
        i18n: { locales: LOCALES, defaultLocale: "en", localeDetection: false },
      }),
    ).toEqual({
      basePath: "/docs",
      trailingSlash: true,
      i18n: { locales: LOCALES, defaultLocale: "en" },
    });
  });

  it("keeps i18n domains", () => {
    const domains = [{ domain: "example.fr", defaultLocale: "fr" }];
    expect(
      pickMiddlewareNextConfig({
        i18n: { locales: LOCALES, defaultLocale: "en", domains },
      })?.i18n?.domains,
    ).toEqual(domains);
  });
});

describe("localizeEdgeRoutes", () => {
  it("rewrites the regexes of an edge route table in place", () => {
    const routes = [{ name: "/", page: "/", regex: [MATCHERS.path("/docs")] }];
    localizeEdgeRoutes(routes, LOCALES);
    expect(new RegExp(routes[0].regex[0]).test("/docs/mw/x")).toBe(true);
  });

  it("leaves a non string regex entry untouched", () => {
    const routes = [
      { name: "/", page: "/", regex: [42, null, MATCHERS.path("/docs")] },
    ];
    localizeEdgeRoutes(routes, LOCALES);
    expect(routes[0].regex.slice(0, 2)).toEqual([42, null]);
    expect(new RegExp(routes[0].regex[2] as string).test("/docs/mw/x")).toBe(
      true,
    );
  });

  it("relaxes a locale:false route using the default locale", () => {
    const routes = [
      {
        name: "/",
        page: "/",
        regex: [
          localeFalseRegex("/docs", LOCALE_FALSE_BODIES.explicitDefaultLocale),
        ],
      },
    ];
    localizeEdgeRoutes(routes, LOCALES, { defaultLocale: DEFAULT_LOCALE });
    expect(new RegExp(routes[0].regex[0]).test("/docs/mw/x")).toBe(true);
  });

  it("reports an unrecognized route regex", () => {
    const onUnrecognized = vi.fn();
    const routes = [{ name: "/", page: "/", regex: [String.raw`^\/admin$`] }];
    localizeEdgeRoutes(routes, LOCALES, { onUnrecognized });
    expect(onUnrecognized).toHaveBeenCalledTimes(1);
  });

  it("ignores a missing route table", () => {
    expect(() => localizeEdgeRoutes(undefined, LOCALES)).not.toThrow();
  });
});

describe("renderCreateHandlerCall", () => {
  it("renders the bare call without options", () => {
    expect(renderCreateHandlerCall(undefined, undefined)).toBe(
      "createHandler(middleware)",
    );
  });

  it("renders the adapter contract alone", () => {
    expect(renderCreateHandlerCall("adapter", undefined)).toBe(
      'createHandler(middleware, { contract: "adapter" })',
    );
  });

  it("wraps the middleware with the next config", () => {
    const nextConfig = {
      i18n: { locales: ["en"], defaultLocale: "en" },
    };
    expect(renderCreateHandlerCall("adapter", nextConfig)).toBe(
      'createHandler(withNextConfig(middleware, {"i18n":{"locales":["en"],"defaultLocale":"en"}}), { contract: "adapter" })',
    );
  });
});

describe("renderCreateHandlerCall basePath", () => {
  it("passes the basePath without a contract", () => {
    expect(renderCreateHandlerCall(undefined, undefined, "/docs")).toBe(
      'createHandler(middleware, { basePath: "/docs" })',
    );
  });

  it("passes the contract and the basePath", () => {
    expect(renderCreateHandlerCall("adapter", undefined, "/docs")).toBe(
      'createHandler(middleware, { contract: "adapter", basePath: "/docs" })',
    );
  });

  it.each([
    ["a basePath", { basePath: "/docs" }, "/docs"],
    ["an empty basePath", { basePath: "" }, undefined],
    ["no basePath", {}, undefined],
    ["a non-object config", null, undefined],
  ])("picks %s from the config", (_name, config, expected) => {
    expect(pickBasePath(config)).toBe(expected);
  });
});

describe("renderAdapterImport", () => {
  it("imports only createHandler without a next config", () => {
    expect(renderAdapterImport("/a/middleware-adapter.ts", undefined)).toBe(
      'import { createHandler } from "/a/middleware-adapter.ts";',
    );
  });

  it("also imports withNextConfig with a next config", () => {
    expect(
      renderAdapterImport("C:\\a\\middleware-adapter.ts", {
        i18n: { locales: ["en"], defaultLocale: "en" },
      }),
    ).toBe(
      'import { createHandler, withNextConfig } from "C:/a/middleware-adapter.ts";',
    );
  });
});

describe("withNextConfig", () => {
  it("relaxes edge routes while wrapping without warning on every cold start", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const globals = globalThis as { _ROUTES?: unknown };
    globals._ROUTES = [
      {
        regex: [
          localeFalseRegex("", LOCALE_FALSE_BODIES.explicitDefaultLocale),
          localeFalseRegex("", LOCALE_FALSE_BODIES.constrainedParam),
        ],
      },
    ];
    withNextConfig(() => new Response(null), {
      i18n: { locales: LOCALES, defaultLocale: DEFAULT_LOCALE },
    });
    const routes = globals._ROUTES as { regex: string[] }[];
    delete globals._ROUTES;
    expect(new RegExp(routes[0].regex[0]).test("/mw/x")).toBe(true);
    expect(new RegExp(routes[0].regex[1]).test("/anything")).toBe(true);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  const nextConfig = {
    basePath: "/docs",
    i18n: { locales: LOCALES, defaultLocale: DEFAULT_LOCALE },
  };
  const passThrough = { status: 200, headers: { "x-middleware-next": "1" } };

  it("passes nextConfig on the request handed to an adapter contract middleware", async () => {
    const middleware = vi.fn((_arg: { request: any }) => ({
      response: new Response(null, passThrough),
    }));
    const handler = createHandler(withNextConfig(middleware, nextConfig), {
      contract: "adapter",
    });

    await handler(new Request("https://example.com/docs/mw/x"));

    expect(middleware.mock.calls[0][0].request.nextConfig).toEqual(nextConfig);
  });

  it("exposes nextConfig as an own property so a wrapper that spreads the request forwards it", async () => {
    const middleware = vi.fn(
      (_request: Request) => new Response(null, passThrough),
    );
    const handler = createHandler(withNextConfig(middleware, nextConfig), {
      contract: "web",
    });

    await handler(new Request("https://example.com/docs/mw/x"));

    expect({ ...middleware.mock.calls[0][0] }.nextConfig).toEqual(nextConfig);
  });

  it("passes nextConfig when the contract is detected automatically", async () => {
    const middleware = vi.fn((arg: { request: any }) => {
      const url: string = arg.request.url;
      return { response: new Response(null, passThrough), url };
    });
    const handler = createHandler(withNextConfig(middleware, nextConfig));

    await handler(new Request("https://example.com/docs/mw/x"));

    expect(middleware.mock.calls.at(-1)![0].request.nextConfig).toEqual(
      nextConfig,
    );
  });

  it("passes nextConfig to an adapter contract request that is frozen", async () => {
    const middleware = vi.fn((_arg: { request: any }) => ({
      response: new Response(null, passThrough),
    }));
    const wrapped = withNextConfig(middleware, nextConfig);
    const frozenArg = { request: Object.freeze({ url: "https://e.com/x" }) };

    await wrapped(frozenArg);

    expect(middleware.mock.calls[0][0].request.nextConfig).toEqual(nextConfig);
    expect(middleware.mock.calls[0][0].request.url).toBe("https://e.com/x");
  });

  it("calls the middleware unchanged for a request that cannot be extended", () => {
    const middleware = vi.fn((_arg: Request) => null);
    const request = Object.preventExtensions(new Request("https://e.com/x"));

    withNextConfig(middleware, nextConfig)(request);

    expect(middleware).toHaveBeenCalledWith(request);
  });

  describe("a request that cannot be extended", () => {
    async function freshWithNextConfig() {
      vi.resetModules();
      return (await import("../src/runtime/i18n-middleware.js")).withNextConfig;
    }

    it("warns that nextConfig was not set", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const wrapped = (await freshWithNextConfig())(
        vi.fn((_arg: Request) => null),
        nextConfig,
      );

      wrapped(Object.preventExtensions(new Request("https://e.com/x")));

      expect(warn).toHaveBeenCalledWith(
        "Middleware received a request that cannot be extended, so nextConfig was not set on it and nextUrl.locale and nextUrl.basePath can differ from Next.",
      );
      warn.mockRestore();
    });

    it("warns only once across requests", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const wrapped = (await freshWithNextConfig())(
        vi.fn((_arg: Request) => null),
        nextConfig,
      );

      wrapped(Object.preventExtensions(new Request("https://e.com/x")));
      wrapped(Object.preventExtensions(new Request("https://e.com/y")));

      expect(warn).toHaveBeenCalledTimes(1);
      warn.mockRestore();
    });

    it("does not warn for an extensible request", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const wrapped = (await freshWithNextConfig())(
        vi.fn((_arg: Request) => null),
        nextConfig,
      );

      wrapped(new Request("https://e.com/x"));

      expect(warn).not.toHaveBeenCalled();
      warn.mockRestore();
    });
  });

  it("returns the middleware itself when there is no config", () => {
    const middleware = () => null;
    expect(withNextConfig(middleware, undefined)).toBe(middleware);
  });

  it("makes the wrapper route table match a default locale path without a prefix", () => {
    const route = {
      name: "/",
      page: "/",
      regex: [
        String.raw`^\/docs(?:\/(_next\/data\/[^/]{1,}))?(?:\/((?!_next\/)[^/.]{1,}))\/mw[\/#\?]?$`,
      ],
    };
    (globalThis as { _ROUTES?: unknown })._ROUTES = [route];
    try {
      withNextConfig(() => null, nextConfig);
      expect(new RegExp(route.regex[0]).test("/docs/mw")).toBe(true);
    } finally {
      delete (globalThis as { _ROUTES?: unknown })._ROUTES;
    }
  });

  it("passes trailingSlash on the request for an app with i18n", async () => {
    const trailingSlashConfig = { ...nextConfig, trailingSlash: true };
    const middleware = vi.fn((_arg: { request: any }) => ({
      response: new Response(null, passThrough),
    }));
    const handler = createHandler(
      withNextConfig(middleware, trailingSlashConfig),
      { contract: "adapter" },
    );

    await handler(new Request("https://example.com/docs/mw/x/"));

    expect(middleware.mock.calls[0][0].request.nextConfig).toEqual(
      trailingSlashConfig,
    );
  });

  describe("with an OpenNext route table", () => {
    const globals = globalThis as { _ROUTES?: unknown };
    const realMatcher = (source: string, localeFalse: boolean) =>
      REAL_NEXT_MATCHERS.find(
        (m) =>
          m.source === source &&
          m.localeFalse === localeFalse &&
          m.basePath === "/docs",
      )!.regexp;
    const unrecognizedRegex = realMatcher("/(\\d+)/mw/:path*", true);

    function openNextRoutes() {
      return [
        {
          name: "/",
          page: "/",
          regex: [
            realMatcher("/mw/:path*", false),
            realMatcher("/en/mw/:path*", true),
            unrecognizedRegex,
          ],
        },
      ];
    }

    afterEach(() => {
      delete globals._ROUTES;
      vi.restoreAllMocks();
    });

    it("localizes every regex of the route and relaxes the one it cannot without a runtime warning", () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      globals._ROUTES = openNextRoutes();

      withNextConfig(() => null, nextConfig);

      const [route] = globals._ROUTES as ReturnType<typeof openNextRoutes>;
      expect(route.name).toBe("/");
      expect(route.page).toBe("/");
      expect(new RegExp(route.regex[0]).test("/docs/mw/x")).toBe(true);
      expect(new RegExp(route.regex[0]).test("/docs/fr/mw/x")).toBe(true);
      expect(new RegExp(route.regex[1]).test("/docs/mw/x")).toBe(true);
      expect(new RegExp(route.regex[2]).test("/docs/anything")).toBe(true);
      expect(new RegExp(route.regex[2]).test("/docs/_next/static/x.js")).toBe(
        false,
      );
      expect(warn).not.toHaveBeenCalled();
    });

    it("leaves the route table as is when wrapped a second time", () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      globals._ROUTES = openNextRoutes();
      withNextConfig(() => null, nextConfig);
      const afterFirstWrap = JSON.stringify(globals._ROUTES);
      warn.mockClear();

      withNextConfig(() => null, nextConfig);

      expect(JSON.stringify(globals._ROUTES)).toBe(afterFirstWrap);
      expect(warn).not.toHaveBeenCalled();
    });
  });
});
