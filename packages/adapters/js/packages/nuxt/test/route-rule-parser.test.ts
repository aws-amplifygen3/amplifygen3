import { describe, it, expect } from "vitest";
import { RouteRuleParser } from "../src/route-rule-parser.js";
import type { NitroRouteRule } from "../src/types.js";

describe("RouteRuleParser", () => {
  const defaultComputeName = "default";

  describe("parseRedirect", () => {
    it("should generate a redirect route with explicit status code", () => {
      const parser = new RouteRuleParser("/", defaultComputeName);
      const rule: NitroRouteRule = {
        redirect: { to: "/new-path", statusCode: 301 },
      };

      const result = parser.parseRedirect("/old-path", rule);

      expect(result.source).toBe("^/old-path$");
      expect(result.target).toEqual({
        kind: "redirect",
        statusCode: 301,
        targetUri: "/new-path",
      });
    });

    it("should default redirect status code to 307", () => {
      const parser = new RouteRuleParser("/", defaultComputeName);
      const rule: NitroRouteRule = {
        redirect: { to: "/new-path" },
      };

      const result = parser.parseRedirect("/old-path", rule);

      expect(result.target).toEqual({
        kind: "redirect",
        statusCode: 307,
        targetUri: "/new-path",
      });
    });

    it("should set fallback to compute", () => {
      const parser = new RouteRuleParser("/", defaultComputeName);
      const rule: NitroRouteRule = {
        redirect: { to: "/new-path" },
      };

      const result = parser.parseRedirect("/old-path", rule);

      expect(result.fallback).toEqual({
        kind: "compute",
        computeName: "default",
      });
    });
  });

  describe("parseCacheControl", () => {
    it("should generate cache-control from swr number", () => {
      const parser = new RouteRuleParser("/", defaultComputeName);
      const rule: NitroRouteRule = { swr: 600 };

      const result = parser.parseCacheControl("/api/**", rule);

      expect(result.headers).toEqual({
        "cache-control": "s-maxage=600, stale-while-revalidate=31535400",
      });
      expect(result.target).toEqual({
        kind: "compute",
        computeName: "default",
      });
    });

    it("should generate cache-control from swr true (s-maxage=0, 1 year swr)", () => {
      const parser = new RouteRuleParser("/", defaultComputeName);
      const rule: NitroRouteRule = { swr: true };

      const result = parser.parseCacheControl("/api/**", rule);

      expect(result.headers).toEqual({
        "cache-control": "s-maxage=0, stale-while-revalidate=31536000",
      });
    });

    it("should generate cache-control from isr number", () => {
      const parser = new RouteRuleParser("/", defaultComputeName);
      const rule: NitroRouteRule = { isr: 1800 };

      const result = parser.parseCacheControl("/blog/**", rule);

      expect(result.headers).toEqual({
        "cache-control": "s-maxage=1800, stale-while-revalidate=31534200",
      });
    });

    it("should generate cache-control from isr true (s-maxage=0, 1 year swr)", () => {
      const parser = new RouteRuleParser("/", defaultComputeName);
      const rule: NitroRouteRule = { isr: true };

      const result = parser.parseCacheControl("/blog/**", rule);

      expect(result.headers).toEqual({
        "cache-control": "s-maxage=0, stale-while-revalidate=31536000",
      });
    });

    it("should prefer swr over isr when both are present", () => {
      const parser = new RouteRuleParser("/", defaultComputeName);
      const rule: NitroRouteRule = { swr: 120, isr: 3600 };

      const result = parser.parseCacheControl("/api/**", rule);

      expect(result.headers).toEqual({
        "cache-control": "s-maxage=120, stale-while-revalidate=31535880",
      });
    });

    it("should merge custom headers with cache-control", () => {
      const parser = new RouteRuleParser("/", defaultComputeName);
      const rule: NitroRouteRule = {
        swr: 600,
        headers: { "X-Custom": "value" },
      };

      const result = parser.parseCacheControl("/api/**", rule);

      expect(result.headers).toEqual({
        "cache-control": "s-maxage=600, stale-while-revalidate=31535400",
        "X-Custom": "value",
      });
    });

    it("should convert glob pattern to regex in source", () => {
      const parser = new RouteRuleParser("/", defaultComputeName);
      const rule: NitroRouteRule = { swr: 600 };

      const result = parser.parseCacheControl("/api/**", rule);

      expect(result.source).toBe("^/api(/.*)?$");
    });
  });

  describe("parseCorsHeaders", () => {
    it("should generate standard CORS headers", () => {
      const parser = new RouteRuleParser("/", defaultComputeName);
      const rule: NitroRouteRule = { cors: true };

      const result = parser.parseCorsHeaders("/api/**", rule);

      expect(result.headers).toEqual({
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET,HEAD,PUT,PATCH,POST,DELETE",
        "Access-Control-Allow-Headers": "*",
      });
    });

    it("should set target to compute", () => {
      const parser = new RouteRuleParser("/", defaultComputeName);
      const rule: NitroRouteRule = { cors: true };

      const result = parser.parseCorsHeaders("/api/**", rule);

      expect(result.target).toEqual({
        kind: "compute",
        computeName: "default",
      });
    });

    it("should merge custom headers with CORS headers", () => {
      const parser = new RouteRuleParser("/", defaultComputeName);
      const rule: NitroRouteRule = {
        cors: true,
        headers: { "X-Custom": "value" },
      };

      const result = parser.parseCorsHeaders("/api/**", rule);

      expect(result.headers).toEqual({
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET,HEAD,PUT,PATCH,POST,DELETE",
        "Access-Control-Allow-Headers": "*",
        "X-Custom": "value",
      });
    });
  });

  describe("parseSPARoute", () => {
    it("should generate a static route with compute fallback for ssr: false", () => {
      const parser = new RouteRuleParser("/", defaultComputeName);
      const rule: NitroRouteRule = { ssr: false };

      const result = parser.parseSPARoute("/dashboard/**", rule);

      expect(result.target).toEqual({ kind: "static" });
      expect(result.fallback).toEqual({
        kind: "compute",
        computeName: "default",
      });
    });

    it("should convert glob pattern to regex in source", () => {
      const parser = new RouteRuleParser("/", defaultComputeName);
      const rule: NitroRouteRule = { ssr: false };

      const result = parser.parseSPARoute("/dashboard/**", rule);

      expect(result.source).toBe("^/dashboard(/.*)?$");
    });

    it("should include custom headers when present", () => {
      const parser = new RouteRuleParser("/", defaultComputeName);
      const rule: NitroRouteRule = {
        ssr: false,
        headers: { "X-Frame-Options": "DENY" },
      };

      const result = parser.parseSPARoute("/dashboard/**", rule);

      expect(result.headers).toEqual({ "X-Frame-Options": "DENY" });
    });

    it("should not include headers when none are specified", () => {
      const parser = new RouteRuleParser("/", defaultComputeName);
      const rule: NitroRouteRule = { ssr: false };

      const result = parser.parseSPARoute("/dashboard/**", rule);

      expect(result.headers).toBeUndefined();
    });
  });

  describe("custom header passthrough", () => {
    it("should generate a route with custom headers via parseAll", () => {
      const parser = new RouteRuleParser("/", defaultComputeName);
      const routeRules: Record<string, NitroRouteRule> = {
        "/api/**": {
          headers: { "X-Custom-Header": "custom-value" },
        },
      };

      const results = parser.parseAll(routeRules);

      expect(results).toHaveLength(1);
      expect(results[0].headers).toEqual({
        "X-Custom-Header": "custom-value",
      });
      // Serves like the catch-all: static first, compute fallback.
      expect(results[0].target).toEqual({ kind: "static" });
      expect(results[0].fallback).toEqual({
        kind: "compute",
        computeName: "default",
      });
    });

    it("does not send prerendered pages or assets to the compute for a /** headers rule", () => {
      const parser = new RouteRuleParser("/", defaultComputeName);
      const [route] = parser.parseAll({
        "/**": { headers: { "x-custom": "1" } },
      });
      expect(new RegExp(route.source).test("/about")).toBe(true);
      expect(new RegExp(route.source).test("/images/logo.svg")).toBe(true);
      expect(route.target).toEqual({ kind: "static" });
      expect(route.headers).toEqual({ "x-custom": "1" });
    });
  });

  describe("baseURL prepending", () => {
    it("should prepend baseURL to route patterns", () => {
      const parser = new RouteRuleParser("/app", defaultComputeName);
      const rule: NitroRouteRule = { swr: 600 };

      const result = parser.parseCacheControl("/api/**", rule);

      expect(result.source).toBe("^/app/api(/.*)?$");
    });

    it("should not prepend when baseURL is /", () => {
      const parser = new RouteRuleParser("/", defaultComputeName);
      const rule: NitroRouteRule = { swr: 600 };

      const result = parser.parseCacheControl("/api/**", rule);

      expect(result.source).toBe("^/api(/.*)?$");
    });

    it("should not prepend when baseURL is empty", () => {
      const parser = new RouteRuleParser("", defaultComputeName);
      const rule: NitroRouteRule = { swr: 600 };

      const result = parser.parseCacheControl("/api/**", rule);

      expect(result.source).toBe("^/api(/.*)?$");
    });

    it("should handle baseURL with trailing slash", () => {
      const parser = new RouteRuleParser("/app/", defaultComputeName);
      const rule: NitroRouteRule = { swr: 600 };

      const result = parser.parseCacheControl("/api/**", rule);

      expect(result.source).toBe("^/app/api(/.*)?$");
    });

    it("should prepend baseURL to redirect routes", () => {
      const parser = new RouteRuleParser("/app", defaultComputeName);
      const rule: NitroRouteRule = {
        redirect: { to: "/new-path", statusCode: 301 },
      };

      const result = parser.parseRedirect("/old-path", rule);

      expect(result.source).toBe("^/app/old-path$");
    });

    it("should prepend baseURL to CORS routes", () => {
      const parser = new RouteRuleParser("/app", defaultComputeName);
      const rule: NitroRouteRule = { cors: true };

      const result = parser.parseCorsHeaders("/api/**", rule);

      expect(result.source).toBe("^/app/api(/.*)?$");
    });

    it("should prepend baseURL to SPA routes", () => {
      const parser = new RouteRuleParser("/app", defaultComputeName);
      const rule: NitroRouteRule = { ssr: false };

      const result = parser.parseSPARoute("/dashboard/**", rule);

      expect(result.source).toBe("^/app/dashboard(/.*)?$");
    });
  });

  describe("glob-to-regex integration", () => {
    it("should convert ** patterns in route sources", () => {
      const parser = new RouteRuleParser("/", defaultComputeName);
      const rule: NitroRouteRule = { cors: true };

      const result = parser.parseCorsHeaders("/api/**", rule);

      expect(result.source).toBe("^/api(/.*)?$");
      expect(new RegExp(result.source).test("/api")).toBe(true);
      expect(new RegExp(result.source).test("/api/users")).toBe(true);
      expect(new RegExp(result.source).test("/api/users/123")).toBe(true);
    });

    it("should convert * patterns in route sources", () => {
      const parser = new RouteRuleParser("/", defaultComputeName);
      const rule: NitroRouteRule = { swr: 600 };

      const result = parser.parseCacheControl("/blog/*", rule);

      expect(result.source).toBe("^/blog/[^/]*$");
      expect(new RegExp(result.source).test("/blog/my-post")).toBe(true);
      expect(new RegExp(result.source).test("/blog/my-post/comments")).toBe(
        false,
      );
    });

    it("should escape special characters in route sources", () => {
      const parser = new RouteRuleParser("/", defaultComputeName);
      const rule: NitroRouteRule = { swr: 600 };

      const result = parser.parseCacheControl("/file.txt", rule);

      expect(result.source).toBe("^/file\\.txt$");
    });
  });

  describe("parseAll", () => {
    it("should process rules in priority order", () => {
      const parser = new RouteRuleParser("/", defaultComputeName);
      const routeRules: Record<string, NitroRouteRule> = {
        "/api/**": { cors: true },
        "/old-page": { redirect: { to: "/new-page", statusCode: 301 } },
        "/blog/**": { swr: 600 },
        "/dashboard/**": { ssr: false },
        "/custom/**": { headers: { "X-Custom": "value" } },
      };

      const results = parser.parseAll(routeRules);

      expect(results).toHaveLength(5);
      // Redirects first
      expect(results[0].target).toEqual({
        kind: "redirect",
        statusCode: 301,
        targetUri: "/new-page",
      });
      // Cache-control second
      expect(results[1].headers).toEqual({
        "cache-control": "s-maxage=600, stale-while-revalidate=31535400",
      });
      // CORS third
      expect(results[2].headers).toMatchObject({
        "Access-Control-Allow-Origin": "*",
      });
      // SPA fourth
      expect(results[3].target).toEqual({ kind: "static" });
      // Custom headers fifth
      expect(results[4].headers).toEqual({ "X-Custom": "value" });
    });

    it("should return empty array for empty route rules", () => {
      const parser = new RouteRuleParser("/", defaultComputeName);

      const results = parser.parseAll({});

      expect(results).toEqual([]);
    });

    it("should skip rules with no recognized properties", () => {
      const parser = new RouteRuleParser("/", defaultComputeName);
      const routeRules: Record<string, NitroRouteRule> = {
        "/api/**": { prerender: true },
      };

      const results = parser.parseAll(routeRules);

      expect(results).toEqual([]);
    });

    it("should handle redirect taking precedence over other properties", () => {
      const parser = new RouteRuleParser("/", defaultComputeName);
      const routeRules: Record<string, NitroRouteRule> = {
        "/old-page": {
          redirect: { to: "/new-page" },
          swr: 600,
          cors: true,
        },
      };

      const results = parser.parseAll(routeRules);

      expect(results).toHaveLength(1);
      expect(results[0].target).toEqual({
        kind: "redirect",
        statusCode: 307,
        targetUri: "/new-page",
      });
    });
  });
});
