import { describe, it, expect, vi, afterEach } from "vitest";
import { generateHostingManifest } from "../src/manifest-generator.js";
import { unlocalizedMatcherMessage } from "../src/runtime/i18n-middleware.js";
import type { BuildContext, MiddlewareMatcher } from "../src/types.js";

const I18N_PATH_REGEX = String.raw`^\/docs(?:\/(_next\/data\/[^/]{1,}))?(?:\/((?!_next\/)[^/.]{1,}))\/mw(?:\/((?:[^\/#\?]+?)(?:\/(?:[^\/#\?]+?))*))?(\.json|\.rsc|\.segments\/.+\.segment\.rsc)?[\/#\?]?$`;

const I18N_CONFIG = {
  basePath: "/docs",
  i18n: { locales: ["en", "fr"], defaultLocale: "en" },
};

const LOCALE_FALSE_REGEX = String.raw`^\/docs(?:\/(_next\/data\/[^/]{1,}))?(?:\/((?!api|_next\/static|favicon.ico).*))(\.json|\.rsc|\.segments\/.+\.segment\.rsc)?[\/#\?]?$`;
const UNRECOGNIZED_REGEX = String.raw`^\/other[\/#\?]?$`;
const PARENTHESIZED_BASE_PATH_REGEX = String.raw`^\/a\(b\)(?:\/(_next\/data\/[^/]{1,}))?(?:\/((?!_next\/)[^/.]{1,}))\/mw[\/#\?]?$`;

type TestMatcher = MiddlewareMatcher;

const ORDINARY_MATCHER: TestMatcher = {
  source: "/mw/:path*",
  sourceRegex: I18N_PATH_REGEX,
  has: undefined,
  missing: undefined,
};

function contextWithMiddleware(
  config: Record<string, any>,
  matchers: TestMatcher[] = [ORDINARY_MATCHER],
): BuildContext {
  return {
    routing: {
      beforeMiddleware: [],
      beforeFiles: [],
      afterFiles: [],
      dynamicRoutes: [],
      onMatch: [],
      fallback: [],
      shouldNormalizeNextData: false,
      rsc: {
        header: "RSC",
        varyHeader: "RSC",
        contentTypeHeader: "text/x-component",
        prefetchHeader: "Next-Router-Prefetch",
        suffixes: {
          static: ".rsc",
          dynamic: ".rsc",
          prefetch: ".prefetch.rsc",
        },
      },
    },
    outputs: {
      pages: [],
      appPages: [],
      pagesApi: [],
      appRoutes: [],
      prerenders: [],
      staticFiles: [],
      middleware: {
        type: "MIDDLEWARE",
        id: "middleware",
        filePath: "/project/.next/server/middleware.js",
        pathname: "/",
        sourcePage: "/middleware",
        runtime: "edge",
        assets: {},
        config: { matchers },
      },
    },
    projectDir: "/project",
    repoRoot: "/",
    distDir: "/project/.next",
    config,
    nextVersion: "16.2.0",
    buildId: "test-build-id",
  };
}

function matcherSources(
  config: Record<string, any>,
  sourceRegex: string = I18N_PATH_REGEX,
): string[] {
  return generateHostingManifest(
    contextWithMiddleware(config, [{ ...ORDINARY_MATCHER, sourceRegex }]),
  ).middleware!.preCache.matcher.map((statement) => statement.source);
}

describe("native middleware matchers with i18n", () => {
  it("matches the default locale path without a locale prefix", () => {
    expect(new RegExp(matcherSources(I18N_CONFIG)[0]).test("/docs/mw/x")).toBe(
      true,
    );
  });

  it("matches a non default locale path", () => {
    expect(
      new RegExp(matcherSources(I18N_CONFIG)[0]).test("/docs/fr/mw/x"),
    ).toBe(true);
  });

  it("does not match a locale that is not configured", () => {
    expect(
      new RegExp(matcherSources(I18N_CONFIG)[0]).test("/docs/zz/mw/x"),
    ).toBe(false);
  });

  it("leaves the matcher untouched without i18n", () => {
    expect(matcherSources({ basePath: "/docs" })[0]).toBe(I18N_PATH_REGEX);
  });

  describe("locale:false matchers", () => {
    const CATCH_ALL_REGEX = String.raw`^\/docs(?:\/(_next\/data\/[^/]{1,}))?(?:\/((?!api|_next\/static|favicon.ico).*))(\.json|\.rsc|\.segments\/.+\.segment\.rsc)?[\/#\?]?$`;
    const CONSTRAINED_REGEX = String.raw`^\/docs(?:\/(_next\/data\/[^/]{1,}))?(?:\/(\d+))\/mw(\.json|\.rsc|\.segments\/.+\.segment\.rsc)?[\/#\?]?$`;

    it("runs a catch-all with exclusions on paths its exclusions would skip", () => {
      const regex = new RegExp(matcherSources(I18N_CONFIG, CATCH_ALL_REGEX)[0]);
      expect(regex.test("/docs")).toBe(true);
      expect(regex.test("/docs/api/x")).toBe(true);
      expect(regex.test("/docs/favicon.ico")).toBe(true);
      expect(regex.test("/docs/_next/static/x.js")).toBe(false);
    });

    it("warns and matches every path under the basePath for an unrecognized shape", () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const regex = new RegExp(
        matcherSources(I18N_CONFIG, CONSTRAINED_REGEX)[0],
      );
      expect(regex.test("/docs/anything/else")).toBe(true);
      expect(regex.test("/other")).toBe(false);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("could not be localized exactly"),
      );
      warn.mockRestore();
    });
  });
});

function unlocalizedWarning(regexSource: string): string {
  return `[nextjs] ${unlocalizedMatcherMessage(regexSource)}`;
}

describe("native middleware matcher localization warnings", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function warningsFor(
    config: Record<string, any>,
    matchers: TestMatcher[],
  ): string[] {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    generateHostingManifest(contextWithMiddleware(config, matchers));
    return warn.mock.calls.map((call) => String(call[0]));
  }

  it("does not warn for an ordinary matcher", () => {
    expect(warningsFor(I18N_CONFIG, [ORDINARY_MATCHER])).toEqual([]);
  });

  it("localizes a locale false catch-all without a warning", () => {
    const matcher = {
      source: "/((?!api|_next/static|favicon.ico).*)",
      sourceRegex: LOCALE_FALSE_REGEX,
      has: undefined,
      missing: undefined,
    };
    expect(warningsFor(I18N_CONFIG, [matcher])).toEqual([]);
  });

  it("warns once for a matcher shape that is not recognized", () => {
    const matcher = {
      ...ORDINARY_MATCHER,
      source: "/other",
      sourceRegex: UNRECOGNIZED_REGEX,
    };
    expect(warningsFor(I18N_CONFIG, [matcher])).toEqual([
      unlocalizedWarning(UNRECOGNIZED_REGEX),
    ]);
  });

  it("localizes a basePath that contains escaped parentheses without a warning", () => {
    const config = {
      basePath: "/a(b)",
      i18n: { locales: ["en", "fr"], defaultLocale: "en" },
    };
    const matcher = {
      ...ORDINARY_MATCHER,
      sourceRegex: PARENTHESIZED_BASE_PATH_REGEX,
    };
    expect(warningsFor(config, [matcher])).toEqual([]);
    const regex = new RegExp(
      generateHostingManifest(contextWithMiddleware(config, [matcher]))
        .middleware!.preCache.matcher[0].source,
    );
    expect(regex.test("/a(b)/mw")).toBe(true);
    expect(regex.test("/a(b)/_next/static/x.js")).toBe(false);
  });

  it.each([".*", "^.*$", "^/.*$"])(
    "does not warn for the default matcher %s",
    (sourceRegex) => {
      expect(
        warningsFor(I18N_CONFIG, [{ ...ORDINARY_MATCHER, sourceRegex }]),
      ).toEqual([]);
    },
  );

  it("warns only for the matchers that could not be localized", () => {
    const unrecognized = {
      ...ORDINARY_MATCHER,
      source: "/other",
      sourceRegex: UNRECOGNIZED_REGEX,
    };
    expect(warningsFor(I18N_CONFIG, [ORDINARY_MATCHER, unrecognized])).toEqual([
      unlocalizedWarning(UNRECOGNIZED_REGEX),
    ]);
  });

  it("does not warn without i18n", () => {
    expect(
      warningsFor({ basePath: "/docs" }, [
        { ...ORDINARY_MATCHER, sourceRegex: UNRECOGNIZED_REGEX },
      ]),
    ).toEqual([]);
  });
});
