import { describe, it, expect } from "vitest";
import { convertSwrToIsr } from "../src/route-rule-normalizer.js";
import type { NitroRouteRule } from "../src/types.js";

describe("convertSwrToIsr", () => {
  it("should rewrite numeric swr into isr and drop the cache block", () => {
    const routeRules: Record<string, NitroRouteRule> = {
      "/api/**": { swr: 60, cache: { swr: true, maxAge: 60 } },
    };

    convertSwrToIsr(routeRules);

    expect(routeRules["/api/**"]).toEqual({ isr: 60 });
  });

  it("should rewrite swr: true into isr: true", () => {
    const routeRules: Record<string, NitroRouteRule> = {
      "/blog/**": { swr: true, cache: { swr: true } },
    };

    convertSwrToIsr(routeRules);

    expect(routeRules["/blog/**"]).toEqual({ isr: true });
  });

  it("should rewrite swr: false into isr: false", () => {
    const routeRules: Record<string, NitroRouteRule> = {
      "/live": { swr: false },
    };

    convertSwrToIsr(routeRules);

    expect(routeRules["/live"]).toEqual({ isr: false });
  });

  it("should preserve other properties on the rule", () => {
    const routeRules: Record<string, NitroRouteRule> = {
      "/api/**": {
        swr: 30,
        cache: { swr: true, maxAge: 30 },
        headers: { "X-Custom": "value" },
      },
    };

    convertSwrToIsr(routeRules);

    expect(routeRules["/api/**"]).toEqual({
      isr: 30,
      headers: { "X-Custom": "value" },
    });
  });

  it("should leave existing isr rules untouched", () => {
    const routeRules: Record<string, NitroRouteRule> = {
      "/weather/*": { isr: 120 },
    };

    convertSwrToIsr(routeRules);

    expect(routeRules["/weather/*"]).toEqual({ isr: 120 });
  });

  it("should not touch rules without swr", () => {
    const routeRules: Record<string, NitroRouteRule> = {
      "/old": { redirect: { to: "/new" } },
      "/static/**": { headers: { "cache-control": "public" } },
    };

    convertSwrToIsr(routeRules);

    expect(routeRules).toEqual({
      "/old": { redirect: { to: "/new" } },
      "/static/**": { headers: { "cache-control": "public" } },
    });
  });

  it("should handle undefined routeRules without throwing", () => {
    expect(() => convertSwrToIsr(undefined)).not.toThrow();
  });

  it("should convert an swr-derived cache block on a numeric _payload.json route to isr", () => {
    const routeRules: Record<string, NitroRouteRule> = {
      "/swr/_payload.json": { ssr: true, cache: { swr: true, maxAge: 60 } },
    };

    convertSwrToIsr(routeRules);

    expect(routeRules["/swr/_payload.json"]).toEqual({ ssr: true, isr: 60 });
  });

  it("should convert an indefinite swr-derived cache block on a _payload.json route to isr: true", () => {
    const routeRules: Record<string, NitroRouteRule> = {
      "/blog/_payload.json": { ssr: true, cache: { swr: true } },
    };

    convertSwrToIsr(routeRules);

    expect(routeRules["/blog/_payload.json"]).toEqual({ ssr: true, isr: true });
  });

  it("should leave a customer's explicit cache block on a non-payload route untouched", () => {
    const routeRules: Record<string, NitroRouteRule> = {
      "/api/data": { cache: { swr: true, maxAge: 60 } },
    };

    convertSwrToIsr(routeRules);

    expect(routeRules["/api/data"]).toEqual({
      cache: { swr: true, maxAge: 60 },
    });
  });

  it("should leave a non-swr cache block on a _payload.json route untouched", () => {
    const routeRules: Record<string, NitroRouteRule> = {
      "/x/_payload.json": { cache: { maxAge: 60 } },
    };

    convertSwrToIsr(routeRules);

    expect(routeRules["/x/_payload.json"]).toEqual({ cache: { maxAge: 60 } });
  });
});
