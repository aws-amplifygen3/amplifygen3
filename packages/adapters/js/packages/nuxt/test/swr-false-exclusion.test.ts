import { describe, expect, it } from "vitest";
import { defu } from "defu";
import {
  convertSwrToIsr,
  stampIsrCacheControlHeaders,
} from "../src/route-rule-normalizer.js";
import { RouteRuleParser } from "../src/route-rule-parser.js";
import { NO_CACHE_CONTROL } from "../src/cache-control.js";
import type { NitroRouteRule } from "../src/types.js";

const CATCH_ALL = "/**";
const ACCOUNT = "/account/**";

function rules(): Record<string, NitroRouteRule> {
  return {
    [CATCH_ALL]: { swr: 60 },
    [ACCOUNT]: { swr: false },
  };
}

/** What Nitro serves for a path under both rules: most specific first. */
function mergedForAccount(r: Record<string, NitroRouteRule>): NitroRouteRule {
  return defu({}, r[ACCOUNT], r[CATCH_ALL]) as NitroRouteRule;
}

describe("swr: false under a broader caching rule", () => {
  it("does not inherit the broader rule's s-maxage on the origin response", () => {
    const r = rules();
    convertSwrToIsr(r);
    stampIsrCacheControlHeaders(r);

    expect(r[CATCH_ALL].headers?.["cache-control"]).toMatch(/^s-maxage=60/);
    expect(mergedForAccount(r).headers?.["cache-control"]).toBe(
      NO_CACHE_CONTROL,
    );
  });

  it("keeps a cache-control the excluded rule sets itself", () => {
    const r: Record<string, NitroRouteRule> = {
      [CATCH_ALL]: { swr: 60 },
      [ACCOUNT]: { swr: false, headers: { "Cache-Control": "no-cache" } },
    };
    convertSwrToIsr(r);
    stampIsrCacheControlHeaders(r);

    expect(r[ACCOUNT].headers).toEqual({ "Cache-Control": "no-cache" });
  });

  it("lists the excluded route before the caching route in the manifest", () => {
    const r = rules();
    convertSwrToIsr(r);
    stampIsrCacheControlHeaders(r);
    const routes = new RouteRuleParser("/", "default").parseAll(r);

    const account = routes.findIndex((route) =>
      new RegExp(route.source).test("/account/settings"),
    );
    expect(routes[account].headers?.["cache-control"]).toBe(NO_CACHE_CONTROL);
    expect(routes[account].target).toEqual({
      kind: "compute",
      computeName: "default",
    });
  });

  it("emits the exclusion even when the rules were not stamped first", () => {
    const routes = new RouteRuleParser("/", "default").parseAll({
      [ACCOUNT]: { isr: false },
    });

    expect(routes).toHaveLength(1);
    expect(routes[0].headers).toEqual({ "cache-control": NO_CACHE_CONTROL });
  });
});
