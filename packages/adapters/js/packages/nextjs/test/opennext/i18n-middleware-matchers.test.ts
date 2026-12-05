import { describe, it, expect, vi, beforeEach } from "vitest";
import logger from "@opennextjs/aws/logger.js";

vi.mock("node:fs");

import { generateMiddlewareSection } from "../../src/opennext/createAmplifyBundle.js";
import { unlocalizedMatcherMessage } from "../../src/runtime/i18n-middleware.js";
import { setupManifestMocks } from "./helpers/setup-manifest-mocks.js";

const I18N_ABOUT_REGEX = String.raw`^\/docs(?:\/(_next\/data\/[^/]{1,}))?(?:\/((?!_next\/)[^/.]{1,}))\/about(\.json|\.rsc|\.segments\/.+\.segment\.rsc)?[\/#\?]?$`;

const I18N_CONFIG = {
  basePath: "/docs",
  i18n: { locales: ["en", "fr"], defaultLocale: "en" },
};

const LOCALE_FALSE_REGEX = String.raw`^\/docs(?:\/(_next\/data\/[^/]{1,}))?(?:\/((?!api|_next\/static|favicon.ico).*))(\.json|\.rsc|\.segments\/.+\.segment\.rsc)?[\/#\?]?$`;
const UNRECOGNIZED_REGEX = String.raw`^\/other[\/#\?]?$`;
const PARENTHESIZED_BASE_PATH_REGEX = String.raw`^\/a\(b\)(?:\/(_next\/data\/[^/]{1,}))?(?:\/((?!_next\/)[^/.]{1,}))\/about[\/#\?]?$`;

function sectionFor(
  config: Record<string, any>,
  matchers: Record<string, unknown>[] = [{ regexp: I18N_ABOUT_REGEX }],
) {
  setupManifestMocks({
    middlewareManifest: {
      version: 3,
      sortedMiddleware: ["/"],
      middleware: {
        "/": {
          files: [],
          name: "middleware",
          page: "/",
          matchers: matchers as any,
        },
      },
      functions: {},
    },
  });
  return generateMiddlewareSection("/app", config)!;
}

function unlocalizedWarning(regexSource: string): string {
  return unlocalizedMatcherMessage(regexSource);
}

describe("OpenNext middleware matchers with i18n", () => {
  beforeEach(() => vi.resetAllMocks());

  it("matches the default locale path without a locale prefix", () => {
    const first = sectionFor(I18N_CONFIG).preCache.matcher[0];
    expect(new RegExp(first.source).test("/docs/about")).toBe(true);
  });

  it("matches a non default locale path", () => {
    const first = sectionFor(I18N_CONFIG).preCache.matcher[0];
    expect(new RegExp(first.source).test("/docs/fr/about")).toBe(true);
  });

  it("does not match a locale that is not configured", () => {
    const first = sectionFor(I18N_CONFIG).preCache.matcher[0];
    expect(new RegExp(first.source).test("/docs/zz/about")).toBe(false);
  });

  it("leaves the matcher untouched without i18n", () => {
    const first = sectionFor({ basePath: "/docs" }).preCache.matcher[0];
    expect(first.source).toBe(I18N_ABOUT_REGEX);
  });

  describe("locale:false matchers", () => {
    const CATCH_ALL_REGEX = LOCALE_FALSE_REGEX;
    const CONSTRAINED_REGEX = String.raw`^\/docs(?:\/(_next\/data\/[^/]{1,}))?(?:\/(\d+))\/about(\.json|\.rsc|\.segments\/.+\.segment\.rsc)?[\/#\?]?$`;

    it("runs a catch-all with exclusions on paths its exclusions would skip", () => {
      const first = sectionFor(I18N_CONFIG, [{ regexp: CATCH_ALL_REGEX }])
        .preCache.matcher[0];
      const regex = new RegExp(first.source);
      expect(regex.test("/docs")).toBe(true);
      expect(regex.test("/docs/api/x")).toBe(true);
      expect(regex.test("/docs/favicon.ico")).toBe(true);
      expect(regex.test("/docs/_next/static/x.js")).toBe(false);
    });

    it("matches every path under the basePath for an unrecognized shape", () => {
      vi.spyOn(logger, "warn").mockImplementation(() => {});
      const first = sectionFor(I18N_CONFIG, [{ regexp: CONSTRAINED_REGEX }])
        .preCache.matcher[0];
      const regex = new RegExp(first.source);
      expect(regex.test("/docs/anything/else")).toBe(true);
      expect(regex.test("/other")).toBe(false);
    });
  });

  describe("localization warnings", () => {
    function warningsFor(
      config: Record<string, any>,
      matchers: Record<string, unknown>[],
    ): string[] {
      const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
      sectionFor(config, matchers);
      return warn.mock.calls.map((call) => String(call[0]));
    }

    it("does not warn for an ordinary matcher", () => {
      expect(
        warningsFor(I18N_CONFIG, [
          { regexp: I18N_ABOUT_REGEX, originalSource: "/about" },
        ]),
      ).toEqual([]);
    });

    it("localizes a locale false catch-all without a warning", () => {
      expect(
        warningsFor(I18N_CONFIG, [
          {
            regexp: LOCALE_FALSE_REGEX,
            originalSource: "/((?!api|_next/static|favicon.ico).*)",
            locale: false,
          },
        ]),
      ).toEqual([]);
    });

    it("warns once for a matcher shape that is not recognized", () => {
      expect(
        warningsFor(I18N_CONFIG, [
          { regexp: UNRECOGNIZED_REGEX, originalSource: "/other" },
        ]),
      ).toEqual([unlocalizedWarning(UNRECOGNIZED_REGEX)]);
    });

    it("localizes a basePath that contains escaped parentheses without a warning", () => {
      const config = {
        basePath: "/a(b)",
        i18n: { locales: ["en", "fr"], defaultLocale: "en" },
      };
      const matchers = [
        { regexp: PARENTHESIZED_BASE_PATH_REGEX, originalSource: "/about" },
      ];
      expect(warningsFor(config, matchers)).toEqual([]);
      const regex = new RegExp(
        sectionFor(config, matchers).preCache.matcher[0].source,
      );
      expect(regex.test("/a(b)/about")).toBe(true);
      expect(regex.test("/a(b)/_next/static/x.js")).toBe(false);
    });

    it.each([".*", "^.*$", "^/.*$"])(
      "does not warn for the default matcher %s",
      (regexp) => {
        expect(
          warningsFor(I18N_CONFIG, [{ regexp, originalSource: "/:path*" }]),
        ).toEqual([]);
        const regex = new RegExp(
          sectionFor(I18N_CONFIG, [{ regexp }]).preCache.matcher[0].source,
        );
        expect(regex.test("/anything")).toBe(true);
        expect(regex.test("/_next/static/x.js")).toBe(true);
      },
    );

    it("runs a locale false matcher with a domain default locale prefix on the unprefixed path", () => {
      const regexp = String.raw`^\/docs(?:\/(_next\/data\/[^/]{1,}))?\/fr\/about(\.json|\.rsc|\.segments\/.+\.segment\.rsc)?[\/#\?]?$`;
      const config = {
        ...I18N_CONFIG,
        i18n: {
          ...I18N_CONFIG.i18n,
          domains: [{ domain: "example.fr", defaultLocale: "fr" }],
        },
      };
      const regex = new RegExp(
        sectionFor(config, [{ regexp, locale: false }]).preCache.matcher[0]
          .source,
      );
      expect(regex.test("/docs/about")).toBe(true);
      expect(regex.test("/docs/fr/about")).toBe(true);
    });

    it("does not warn without i18n", () => {
      expect(
        warningsFor({ basePath: "/docs" }, [
          { regexp: UNRECOGNIZED_REGEX, originalSource: "/other" },
        ]),
      ).toEqual([]);
    });
  });
});
