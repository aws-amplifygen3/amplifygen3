import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import {
  parseRedirects,
  extractRouteParams,
  AstroRedirectRule,
  AstroRewriteRule,
} from "../src/adapter/astro_build_analyzer";
import {
  transformRedirectRule,
  transformRewriteRule,
  ManifestGenerator,
} from "../src/adapter/manifest_generator";
import type { AstroBuildOutput } from "../src/types/astro_types";

// --- Helpers ---

function createTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "astro-redirects-test-"));
}

function cleanupTempDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}

function makeHybridBuildOutput(
  pages: Record<string, { path: string; htmlPath: string }> = {},
  ssrRoutes: Record<string, { path: string; entrypoint: string }> = {},
): AstroBuildOutput {
  const pagesRecord: AstroBuildOutput["pages"] = {};
  for (const [route, info] of Object.entries(pages)) {
    pagesRecord[route] = {
      path: info.path,
      isStatic: true,
      isDynamic: false,
      htmlPath: info.htmlPath,
    };
  }
  const ssrRecord: AstroBuildOutput["ssrRoutes"] = {};
  for (const [route, info] of Object.entries(ssrRoutes)) {
    ssrRecord[route] = {
      path: info.path,
      isDynamic: route.includes("["),
      entrypoint: info.entrypoint,
    };
  }
  return {
    buildMode: "hybrid",
    pages: pagesRecord,
    ssrRoutes: ssrRecord,
    staticAssets: [],
    clientScripts: [],
    astroVersion: "4.0.0",
  };
}

// --- Unit Tests ---

describe("redirect and rewrite support", () => {
  describe("parseRedirects: _redirects file parsing", () => {
    let tempDir: string;

    beforeEach(() => {
      tempDir = createTempDir();
    });

    afterEach(() => {
      cleanupTempDir(tempDir);
    });

    it("should extract source, destination, and status code from valid lines", () => {
      const content = `/old-page /new-page 301
/blog /articles 302
/temp /permanent 308`;
      fs.writeFileSync(path.join(tempDir, "_redirects"), content);

      const rules = parseRedirects(tempDir);

      expect(rules).toHaveLength(3);
      expect(rules[0]).toEqual({
        source: "/old-page",
        destination: "/new-page",
        statusCode: 301,
      });
      expect(rules[1]).toEqual({
        source: "/blog",
        destination: "/articles",
        statusCode: 302,
      });
      expect(rules[2]).toEqual({
        source: "/temp",
        destination: "/permanent",
        statusCode: 308,
      });
    });

    it("should return empty array when _redirects file does not exist", () => {
      const rules = parseRedirects(tempDir);
      expect(rules).toEqual([]);
    });

    it("should skip empty lines and comments", () => {
      const content = `# This is a comment
/old /new 301

# Another comment

/foo /bar 307
`;
      fs.writeFileSync(path.join(tempDir, "_redirects"), content);

      const rules = parseRedirects(tempDir);

      expect(rules).toHaveLength(2);
      expect(rules[0]).toEqual({
        source: "/old",
        destination: "/new",
        statusCode: 301,
      });
      expect(rules[1]).toEqual({
        source: "/foo",
        destination: "/bar",
        statusCode: 307,
      });
    });

    it("should skip malformed lines with wrong field count and log warning", () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

      const content = `/only-source 301
/source /dest 301
/too /many /fields 301 extra`;
      fs.writeFileSync(path.join(tempDir, "_redirects"), content);

      const rules = parseRedirects(tempDir);

      expect(rules).toHaveLength(1);
      expect(rules[0]).toEqual({
        source: "/source",
        destination: "/dest",
        statusCode: 301,
      });
      expect(warnSpy).toHaveBeenCalledTimes(2);
      expect(warnSpy.mock.calls[0][0]).toContain("Malformed _redirects line");
      expect(warnSpy.mock.calls[1][0]).toContain("Malformed _redirects line");

      warnSpy.mockRestore();
    });

    it("should skip lines with invalid status codes and log warning", () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

      const content = `/a /b 200
/c /d abc
/e /f 301`;
      fs.writeFileSync(path.join(tempDir, "_redirects"), content);

      const rules = parseRedirects(tempDir);

      expect(rules).toHaveLength(1);
      expect(rules[0]).toEqual({
        source: "/e",
        destination: "/f",
        statusCode: 301,
      });
      expect(warnSpy).toHaveBeenCalledTimes(2);
      expect(warnSpy.mock.calls[0][0]).toContain("invalid status code");
      expect(warnSpy.mock.calls[1][0]).toContain("invalid status code");

      warnSpy.mockRestore();
    });
  });

  describe("transformRedirectRule", () => {
    it("should produce correct RouteConfiguration with redirect target", () => {
      const rule: AstroRedirectRule = {
        source: "/old-page",
        destination: "/new-page",
        statusCode: 301,
      };

      const result = transformRedirectRule(rule);

      expect(result.source).toMatch(/^\^/); // starts with anchor
      expect(result.source).toMatch(/\$$/); // ends with anchor
      expect(result.target).toEqual({
        kind: "redirect",
        statusCode: 301,
        targetUri: "/new-page",
      });
      expect(result.fallback).toEqual({ kind: "static" });
    });

    it("should handle 308 status code", () => {
      const rule: AstroRedirectRule = {
        source: "/moved",
        destination: "/new-location",
        statusCode: 308,
      };

      const result = transformRedirectRule(rule);

      expect(result.target).toEqual({
        kind: "redirect",
        statusCode: 308,
        targetUri: "/new-location",
      });
    });

    describe("dynamic params in the destination", () => {
      it("rewrites a rest param to the matching capture reference", () => {
        // redirects: { "/legacy/[...slug]": "/archive/[...slug]" } — Astro's
        // compiled regex has one capture group for the rest segment.
        const rule: AstroRedirectRule = {
          source: "^\\/legacy(?:\\/(.*?))?\\/?$",
          destination: "/archive/[...slug]",
          statusCode: 301,
          params: ["...slug"],
        };

        const result = transformRedirectRule(rule);

        expect((result.target as any).targetUri).toBe("/archive/$1");
        // The source regex really does capture the rest segment as group 1.
        const m = new RegExp(result.source).exec("/legacy/2024/post");
        expect(m?.[1]).toBe("2024/post");
      });

      it("numbers capture references by param position in the source", () => {
        const rule: AstroRedirectRule = {
          source: "/blog/[lang]/[slug]",
          destination: "/[lang]/posts/[slug]",
          statusCode: 308,
          params: ["lang", "slug"],
        };

        const result = transformRedirectRule(rule);

        expect((result.target as any).targetUri).toBe("/$1/posts/$2");
        const m = new RegExp(result.source).exec("/blog/en/hello");
        expect(m?.[1]).toBe("en");
        expect(m?.[2]).toBe("hello");
      });

      it("treats an optional rest param [[...slug]] as the same capture", () => {
        const rule: AstroRedirectRule = {
          source: "/old/[[...path]]",
          destination: "/new/[[...path]]",
          statusCode: 301,
          params: ["...path"],
        };

        expect((transformRedirectRule(rule).target as any).targetUri).toBe(
          "/new/$1",
        );
      });

      it("leaves a param the source does not declare untouched", () => {
        const rule: AstroRedirectRule = {
          source: "/legacy/[...slug]",
          destination: "/archive/[other]",
          statusCode: 301,
          params: ["...slug"],
        };

        expect((transformRedirectRule(rule).target as any).targetUri).toBe(
          "/archive/[other]",
        );
      });

      it("leaves a static destination alone even when the source has params", () => {
        const rule: AstroRedirectRule = {
          source: "/legacy/[...slug]",
          destination: "/",
          statusCode: 301,
          params: ["...slug"],
        };

        expect((transformRedirectRule(rule).target as any).targetUri).toBe("/");
      });
    });
  });

  describe("extractRouteParams", () => {
    it("lists dynamic segments in path order, spelled like Astro's params", () => {
      expect(extractRouteParams("/blog/[lang]/[...slug]")).toEqual([
        "lang",
        "...slug",
      ]);
      expect(extractRouteParams("/docs/[[...path]]")).toEqual(["...path"]);
      expect(extractRouteParams("/static/page")).toEqual([]);
    });

    it("should produce a valid regex source pattern", () => {
      const rule: AstroRedirectRule = {
        source: "/docs/old",
        destination: "/docs/new",
        statusCode: 302,
      };

      const result = transformRedirectRule(rule);

      // The source should be a valid regex
      expect(() => new RegExp(result.source)).not.toThrow();
      // The source should match the original path
      expect(new RegExp(result.source).test("/docs/old")).toBe(true);
    });
  });

  describe("transformRewriteRule", () => {
    it("should produce correct RouteConfiguration with compute target", () => {
      const rule: AstroRewriteRule = {
        source: "/api/proxy",
        destination: "/internal/api",
      };

      const result = transformRewriteRule(rule, "default");

      expect(result.source).toMatch(/^\^/);
      expect(result.source).toMatch(/\$$/);
      expect(result.target).toEqual({
        kind: "compute",
        computeName: "default",
      });
      expect(result.fallback).toEqual({ kind: "static" });
    });

    it("should not include the destination in any field of the output", () => {
      const rule: AstroRewriteRule = {
        source: "/proxy-path",
        destination: "/secret-internal-path",
      };

      const result = transformRewriteRule(rule, "default");

      // Serialize the entire result and check destination is not present
      const serialized = JSON.stringify(result);
      expect(serialized).not.toContain("/secret-internal-path");
    });

    it("should produce a valid regex source pattern", () => {
      const rule: AstroRewriteRule = {
        source: "/rewrite-me",
        destination: "/target",
      };

      const result = transformRewriteRule(rule, "default");

      expect(() => new RegExp(result.source)).not.toThrow();
      expect(new RegExp(result.source).test("/rewrite-me")).toBe(true);
    });
  });

  describe("redirect routes ordering in manifest", () => {
    it("should place redirect routes after static assets and before app routes", () => {
      const buildOutput = makeHybridBuildOutput(
        {
          "/about": { path: "/about", htmlPath: "about/index.html" },
        },
        {
          "/api/data": { path: "/api/data", entrypoint: "entry.mjs" },
        },
      );

      const redirectRules: AstroRedirectRule[] = [
        { source: "/old", destination: "/new", statusCode: 301 },
      ];

      const generator = new ManifestGenerator("default");
      const manifest = generator.generate(buildOutput, [], redirectRules);
      const routes = manifest.routes;

      // Find indices
      const staticAssetIdx = routes.findIndex((r) =>
        r.source.includes("_astro"),
      );
      const redirectIdx = routes.findIndex(
        (r) => r.target?.kind === "redirect",
      );
      const contentIdx = routes.findIndex(
        (r) =>
          r.target?.kind === "static" &&
          !r.source.includes("_astro") &&
          r.statusCode === undefined,
      );
      const ssrIdx = routes.findIndex(
        (r) => r.target?.kind === "compute" && r.source !== "^/.*$",
      );

      // Static assets first
      expect(staticAssetIdx).toBeLessThan(redirectIdx);
      // Redirects before content routes
      expect(redirectIdx).toBeLessThan(contentIdx);
      // Content routes before SSR
      if (ssrIdx !== -1) {
        expect(contentIdx).toBeLessThan(ssrIdx);
      }
    });

    it("should preserve relative order of redirect rules", () => {
      const buildOutput = makeHybridBuildOutput(
        { "/about": { path: "/about", htmlPath: "about/index.html" } },
        {},
      );

      const redirectRules: AstroRedirectRule[] = [
        { source: "/first", destination: "/dest-1", statusCode: 301 },
        { source: "/second", destination: "/dest-2", statusCode: 302 },
        { source: "/third", destination: "/dest-3", statusCode: 308 },
      ];

      const generator = new ManifestGenerator("default");
      const manifest = generator.generate(buildOutput, [], redirectRules);

      const redirectRoutes = manifest.routes.filter(
        (r) => r.target?.kind === "redirect",
      );

      expect(redirectRoutes).toHaveLength(3);
      // Verify order is preserved
      expect((redirectRoutes[0].target as any).targetUri).toBe("/dest-1");
      expect((redirectRoutes[1].target as any).targetUri).toBe("/dest-2");
      expect((redirectRoutes[2].target as any).targetUri).toBe("/dest-3");
    });
  });
});

// --- Property-Based Tests (migrated from fast-check to explicit cases) ---

const VALID_STATUS_CODES = [301, 302, 307, 308] as const;

/** Representative redirect rules covering various path depths and status codes */
const representativeRedirectRules: AstroRedirectRule[] = [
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

/** Representative rewrite rules */
const representativeRewriteRules: AstroRewriteRule[] = [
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
  /**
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
  it("transformRedirectRule produces correct target shape for any valid redirect rule", () => {
    for (const rule of representativeRedirectRules) {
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
    for (const rule of representativeRewriteRules) {
      const computeName = "default";
      const result = transformRewriteRule(rule, computeName);

      expect(result.target).toBeDefined();
      expect(result.target!.kind).toBe("compute");
      expect((result.target as any).computeName).toBe(computeName);

      expect(result.fallback).toEqual({ kind: "static" });

      expect(() => new RegExp(result.source)).not.toThrow();
      expect(new RegExp(result.source).test(rule.source)).toBe(true);

      const serialized = JSON.stringify(result);
      expect(serialized).not.toContain(rule.destination);
    }
  });
});
