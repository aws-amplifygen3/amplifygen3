import { describe, expect, it, vi } from "vitest";
import { defu } from "defu";
import { createRouter, toRouteMatcher } from "radix3";
import type { RouteConfiguration } from "@aws-amplifygen3/deployment-manifest";
import {
  convertSwrToIsr,
  stampIsrCacheControlHeaders,
} from "../src/route-rule-normalizer.js";
import { ManifestGenerator } from "../src/manifest-generator.js";
import { NO_CACHE_CONTROL } from "../src/cache-control.js";
import type { NitroRouteRule, NuxtBuildInfo } from "../src/types.js";

/** Rules as the preset leaves them before the Nitro build. */
function prepare(
  rules: Record<string, NitroRouteRule>,
): Record<string, NitroRouteRule> {
  convertSwrToIsr(rules);
  stampIsrCacheControlHeaders(rules);
  return rules;
}

/** The rule Nitro applies to `path`: its own matcher and merge. */
function originRule(
  rules: Record<string, NitroRouteRule>,
  path: string,
): NitroRouteRule {
  const matcher = toRouteMatcher(createRouter({ routes: rules }));
  return defu({}, ...matcher.matchAll(path).reverse()) as NitroRouteRule;
}

function manifestRoutes(
  rules: Record<string, NitroRouteRule>,
  prerenderedPaths: string[] = [],
): RouteConfiguration[] {
  const info: NuxtBuildInfo = {
    outputDir: "/app/.output",
    publicDir: "/app/.output/public",
    serverDir: "/app/.output/server",
    hasSSR: true,
    nuxtVersion: "3.14.0",
    nitroConfig: {
      routeRules: rules,
      baseURL: "/",
      publicAssets: [],
      preset: "node-server",
    },
    prerenderedPages: prerenderedPaths.map((routePath) => ({
      routePath,
      htmlPath: `${routePath.slice(1)}/index.html`,
    })),
    prerenderedPaths,
    serverRoutes: [],
    hasIPXImageOptimization: false,
  };
  return new ManifestGenerator(info).generate().routes;
}

function firstMatch(routes: RouteConfiguration[], path: string) {
  return routes.find((route) => new RegExp(route.source).test(path));
}

/** The Cache-Control a viewer gets for a compute path: manifest over origin. */
function servedCacheControl(
  rules: Record<string, NitroRouteRule>,
  path: string,
): string | undefined {
  const route = firstMatch(manifestRoutes(rules), path);
  return (
    lastCacheControl(route?.headers) ??
    lastCacheControl(originRule(rules, path).headers)
  );
}

/**
 * The `Cache-Control` a response ends up with when `headers` is applied in
 * order with case-insensitive names, as Nitro's `setHeaders` does: the last
 * key spelled any way wins.
 */
function lastCacheControl(
  headers: Record<string, string> | undefined,
): string | undefined {
  let value: string | undefined;
  for (const [key, v] of Object.entries(headers ?? {})) {
    if (key.toLowerCase() === "cache-control") value = v;
  }
  return value;
}

describe("swr: false / isr: false under a broader caching rule", () => {
  it("is not cached under a catch-all swr rule", () => {
    const rules = prepare({
      "/**": { swr: 60 },
      "/account/**": { swr: false },
    });

    expect(servedCacheControl(rules, "/account/settings")).toBe(
      NO_CACHE_CONTROL,
    );
    expect(servedCacheControl(rules, "/blog/post")).toMatch(/^s-maxage=60,/);
  });

  it("lets a more specific caching rule under the exclusion still cache", () => {
    const rules = prepare({
      "/account/**": { swr: false },
      "/account/public/**": { swr: 300 },
    });

    expect(servedCacheControl(rules, "/account/public/faq")).toMatch(
      /^s-maxage=300,/,
    );
    // Nothing caches the rest of the excluded section, so it is left as is.
    expect(servedCacheControl(rules, "/account/me")).toBeUndefined();
  });

  it("also covers an exclusion that sets cors", () => {
    const rules = prepare({
      "/**": { swr: 60 },
      "/api/**": { swr: false, cors: true },
    });

    expect(servedCacheControl(rules, "/api/me")).toBe(NO_CACHE_CONTROL);
  });

  it("keeps a cache-control the excluded rule sets itself", () => {
    const rules = prepare({
      "/**": { swr: 60 },
      "/account/**": { swr: false, headers: { "Cache-Control": "no-cache" } },
    });

    const headers = originRule(rules, "/account/me").headers ?? {};
    const cacheControl = Object.entries(headers).filter(
      ([key]) => key.toLowerCase() === "cache-control",
    );
    expect(cacheControl).toEqual([["cache-control", "no-cache"]]);
  });

  it("leaves static files and prerendered pages under an exclusion as on main", () => {
    for (const rules of [
      { "/**": { swr: false } },
      { "/**": { isr: false }, "/blog/**": { isr: 60 } },
      { "/account/**": { swr: false } },
    ] as Record<string, NitroRouteRule>[]) {
      const routes = manifestRoutes(prepare(rules), ["/account/terms"]);

      const asset = firstMatch(routes, "/account/logo.png");
      expect(asset?.target?.kind).toBe("static");
      expect(asset?.headers).toBeUndefined();

      const page = firstMatch(routes, "/account/terms");
      expect(page?.target).toEqual({
        kind: "static",
        cacheControl: "public, max-age=3600",
      });
      expect(page?.headers).toBeUndefined();
    }
  });

  it("keeps a stamped exclusion's header out of the manifest", () => {
    // `/:p/b` caches `/a/b` and reaches into `/a/**` from outside it, so the
    // exclusion is stamped. Other paths under `/a` are outside every caching
    // rule and must stay static, with no `private` route header.
    const rules = prepare({ "/:p/b": { swr: 60 }, "/a/**": { swr: false } });
    expect(rules["/a/**"].headers).toEqual({
      "cache-control": NO_CACHE_CONTROL,
    });

    const routes = manifestRoutes(rules, ["/a/c/d"]);
    for (const path of ["/a/c/d", "/a/c/logo.png"]) {
      const route = firstMatch(routes, path);
      expect(route?.target?.kind, path).toBe("static");
      expect(route?.headers, path).toBeUndefined();
    }
  });

  it("finds an overlap through a parameter segment", () => {
    const rules = prepare({
      "/en/**": { swr: 60 },
      "/:lang/account/**": { swr: false },
    });

    expect(servedCacheControl(rules, "/en/account/me")).toBe(NO_CACHE_CONTROL);
    expect(servedCacheControl(rules, "/en/blog")).toMatch(/^s-maxage=60,/);
  });

  it("warns when a :param caching rule outranks a literal exclusion", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const rules = prepare({
        "/:lang/**": { swr: 60 },
        "/en/account/**": { swr: false },
      });
      // Nitro ranks the :param rule first, so the page is still cached;
      // the adapter cannot change that and says so at build time.
      expect(servedCacheControl(rules, "/en/account/me")).toMatch(
        /^s-maxage=60,/,
      );
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining(
          '"/:lang/**" caches paths under "/en/account/**"',
        ),
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("keeps a literal caching rule inside a :param exclusion cached", () => {
    const rules = prepare({
      "/:lang/**": { swr: false },
      "/en/**": { swr: 60 },
    });

    expect(rules["/:lang/**"]).toEqual({ isr: false });
    expect(servedCacheControl(rules, "/en/blog")).toMatch(/^s-maxage=60,/);
  });

  it("warns when a stamped :param exclusion outranks a caching rule inside it", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const rules = prepare({
        "/**": { swr: 30 },
        "/:lang/**": { swr: false },
        "/en/**": { swr: 60 },
      });
      expect(servedCacheControl(rules, "/de/x")).toBe(NO_CACHE_CONTROL);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('ahead of "/en/**"'),
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("does not warn for the usual catch-all parent", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      prepare({ "/**": { swr: 60 }, "/account/**": { swr: false } });
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("lets the computed directive win over a mixed-case own Cache-Control", () => {
    const rules = prepare({
      "/**": { swr: 60 },
      "/blog/**": { swr: 300, headers: { "Cache-Control": "no-store" } },
    });

    expect(servedCacheControl(rules, "/blog/p")).toMatch(/^s-maxage=300,/);
  });

  it("keeps the exclusion stamp over a mixed-case headers-only rule between", () => {
    const rules = prepare({
      "/**": { swr: 60 },
      "/account/**": { headers: { "Cache-Control": "public, max-age=600" } },
      "/account/private/**": { swr: false },
    });

    expect(servedCacheControl(rules, "/account/private/x")).toBe(
      NO_CACHE_CONTROL,
    );
    expect(servedCacheControl(rules, "/account/x")).toBe("public, max-age=600");
  });

  it("does not override a headers-only parent's cache-control", () => {
    const rules = prepare({
      "/**": { headers: { "Cache-Control": "public, max-age=600" } },
      "/account/**": { swr: false },
    });

    expect(rules["/account/**"]).toEqual({ isr: false });
    expect(firstMatch(manifestRoutes(rules), "/account/me")?.headers).toEqual({
      "Cache-Control": "public, max-age=600",
    });
  });

  it("keeps the directive on a prerendered page served as a static file", () => {
    const rules = prepare({ "/blog/**": { swr: 60 } });
    const route = firstMatch(
      manifestRoutes(rules, ["/blog/hello"]),
      "/blog/hello",
    );

    expect(route?.target?.kind).toBe("static");
    expect(route?.headers?.["cache-control"]).toMatch(/^s-maxage=60,/);
  });
});
