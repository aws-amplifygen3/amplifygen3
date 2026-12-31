import { describe, expect, it } from "vitest";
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
    prerenderedPages: [],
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
    route?.headers?.["cache-control"] ??
    originRule(rules, path).headers?.["cache-control"]
  );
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
    expect(servedCacheControl(rules, "/account/me")).toBe(NO_CACHE_CONTROL);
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

  it("adds no route for the exclusion, so static files still go to static", () => {
    const rules = prepare({ "/**": { swr: false } });
    const routes = manifestRoutes(rules);

    expect(firstMatch(routes, "/robots.txt")?.target?.kind).toBe("static");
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
