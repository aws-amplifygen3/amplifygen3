import { describe, it, expect } from "vitest";
import {
  transformRedirectRule,
  transformRewriteRule,
} from "../../src/adapter/manifest_generator";
import type {
  AstroRedirectRule,
  AstroRewriteRule,
} from "../../src/adapter/astro_build_analyzer";

/**
 * Redirect and rewrite transformation
 *
 * For any redirect rule with a source pattern, destination URL, and status code,
 * transformRedirectRule SHALL produce a RouteConfiguration with
 * target: { kind: "redirect", statusCode: <code>, targetUri: <destination> }
 * and fallback: { kind: "static" }.
 *
 * For any rewrite rule, transformRewriteRule SHALL produce a RouteConfiguration with
 * target: { kind: "compute", computeName: <name> } and fallback: { kind: "static" },
 * and the rewrite destination SHALL NOT appear in any field of the RouteConfiguration.
 */

// --- Representative test cases ---

const redirectRules: AstroRedirectRule[] = [
  { source: "/docs", destination: "/new", statusCode: 301 },
  { source: "/blog/old", destination: "/latest", statusCode: 302 },
  { source: "/api/v1/legacy", destination: "/v2/current", statusCode: 307 },
  { source: "/old/page/help", destination: "/home/main", statusCode: 308 },
  { source: "/a", destination: "/b", statusCode: 301 },
  { source: "/docs/blog/api", destination: "/new/latest/v2", statusCode: 302 },
  { source: "/legacy", destination: "/updated/fresh/next", statusCode: 307 },
  { source: "/help/info", destination: "/live", statusCode: 308 },
  { source: "/v1/old", destination: "/current/updated", statusCode: 301 },
  { source: "/page", destination: "/main", statusCode: 302 },
];

const rewriteRules: AstroRewriteRule[] = [
  { source: "/proxy", destination: "/internal/backend" },
  { source: "/api/v1/gateway", destination: "/upstream/origin" },
  { source: "/external", destination: "/handler" },
  { source: "/service/rpc", destination: "/internal" },
  { source: "/a", destination: "/b" },
  { source: "/proxy/api", destination: "/backend/upstream/origin" },
  { source: "/gateway/external/service", destination: "/handler/internal" },
  { source: "/rpc", destination: "/upstream" },
];

describe("Redirect and rewrite transformation", () => {
  it("transformRedirectRule produces correct target shape for any valid redirect rule", () => {
    for (const rule of redirectRules) {
      const result = transformRedirectRule(rule);

      expect(result.target).toBeDefined();
      expect(result.target!.kind).toBe("redirect");
      expect((result.target as any).statusCode).toBe(rule.statusCode);
      expect((result.target as any).targetUri).toBe(rule.destination);

      expect(result.fallback).toEqual({ kind: "static" });

      expect(() => new RegExp(result.source)).not.toThrow();
      expect(new RegExp(result.source).test(rule.source)).toBe(true);
    }
  });

  it("transformRewriteRule produces correct target shape with destination absent from output", () => {
    for (const rule of rewriteRules) {
      const result = transformRewriteRule(rule, "default");

      expect(result.target).toBeDefined();
      expect(result.target!.kind).toBe("compute");
      expect((result.target as any).computeName).toBe("default");

      expect(result.fallback).toEqual({ kind: "static" });

      expect(() => new RegExp(result.source)).not.toThrow();
      expect(new RegExp(result.source).test(rule.source)).toBe(true);

      const serialized = JSON.stringify(result);
      expect(serialized).not.toContain(rule.destination);
    }
  });
});
