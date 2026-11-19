import { describe, it, expect, vi, beforeEach } from "vitest";

// Mock dependencies before imports
vi.mock("node:fs");
vi.mock("fs-extra");
vi.mock("@opennextjs/aws/logger.js", () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("@aws-amplifygen3/deployment-manifest", () => ({
  validateHostingManifest: vi.fn((m: any) => m),
}));

import fs from "node:fs";
import {
  generateHostingManifest,
  readTrailingSlash,
  toTrailingSlashRegex,
  toRegex,
} from "../../src/opennext/createAmplifyBundle.js";
import { createSlashRedirect } from "../../src/opennext/adapter/route_transformer.js";
import { makeMockOptions } from "./helpers/mock-options.js";
import { setupManifestMocks } from "./helpers/setup-manifest-mocks.js";

// ============================================================================
// Parameterized property tests - config reading and regex adjustment
// ============================================================================

describe("Property tests - config reading and regex adjustment", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  // trailingSlash config round trip
  const configScenarios: Array<{
    kind: string;
    configValue?: boolean;
    expected: boolean;
  }> = [
    { kind: "present-true", configValue: true, expected: true },
    { kind: "present-false", configValue: false, expected: false },
    { kind: "missing-property", expected: false },
    { kind: "no-file", expected: false },
  ];

  it.each(configScenarios)(
    "Property 1: readTrailingSlash returns $expected when $kind",
    ({
      kind,
      configValue,
      expected,
    }: {
      kind: string;
      configValue?: boolean;
      expected: boolean;
    }) => {
      if (kind === "no-file") {
        vi.mocked(fs.existsSync).mockReturnValue(false);
      } else if (kind === "missing-property") {
        vi.mocked(fs.existsSync).mockReturnValue(true);
        vi.mocked(fs.readFileSync).mockReturnValue(
          JSON.stringify({ config: {} }),
        );
      } else {
        vi.mocked(fs.existsSync).mockReturnValue(true);
        vi.mocked(fs.readFileSync).mockReturnValue(
          JSON.stringify({ config: { trailingSlash: configValue } }),
        );
      }
      expect(readTrailingSlash("/app")).toBe(expected);
    },
  );

  // Trailing slash regex matching
  // Test a variety of route shapes × trailingSlash values
  const routeShapes = [
    { routePath: "/about", concretePath: "/about" },
    { routePath: "/blog/[slug]", concretePath: "/blog/hello" },
    { routePath: "/docs/[...slug]", concretePath: "/docs/a/b" },
    { routePath: "/api/hello", concretePath: "/api/hello" },
    { routePath: "/shop/[category]/[id]", concretePath: "/shop/shoes/42" },
    { routePath: "/a/b/c", concretePath: "/a/b/c" },
    { routePath: "/x/[y]/z", concretePath: "/x/val/z" },
    { routePath: "/deep/[a]/[b]/end", concretePath: "/deep/v1/v2/end" },
  ];

  const trailingSlashValues = [true, false];

  const regexCases = routeShapes.flatMap((shape) =>
    trailingSlashValues.map((ts) => ({ ...shape, trailingSlash: ts })),
  );

  it.each(regexCases)(
    "Property 2: regex for $routePath with trailingSlash=$trailingSlash matches correctly",
    ({
      routePath,
      concretePath,
      trailingSlash,
    }: {
      routePath: string;
      concretePath: string;
      trailingSlash: boolean;
    }) => {
      const baseRegex = toRegex(routePath);
      const adjusted = toTrailingSlashRegex(baseRegex, trailingSlash);
      const re = new RegExp(adjusted);

      if (trailingSlash) {
        expect(re.test(concretePath + "/")).toBe(true);
        expect(re.test(concretePath)).toBe(false);
      } else {
        expect(re.test(concretePath)).toBe(true);
        expect(adjusted).toBe(baseRegex);
      }
    },
  );

  // Verify toTrailingSlashRegex correctly handles the (?:\/$)? suffix from pathToRegexp
  // and does not produce a double-slash pattern like ^\/about\/\/$
  it("toTrailingSlashRegex does not produce double-slash for static path", () => {
    const base = toRegex("/about");
    expect(base).toContain("(?:\\/$)?$");

    const adjusted = toTrailingSlashRegex(base, true);
    // Must not contain consecutive escaped slashes (double-slash)
    expect(adjusted).not.toMatch(/\\\/\\\//);
    // Must end with a mandatory trailing slash anchor
    expect(adjusted).toMatch(/\\\/\$/);

    const re = new RegExp(adjusted);
    expect(re.test("/about/")).toBe(true);
    expect(re.test("/about")).toBe(false);
    expect(re.test("/about//")).toBe(false);
  });
});

// ============================================================================
// Parameterized property tests - manifest route generation invariants
// ============================================================================

describe("Property tests - manifest route generation invariants", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  function setupManifestPropertyMocks(
    config: Record<string, unknown>,
    appPathRoutes: Record<string, string>,
  ) {
    vi.mocked(fs.existsSync).mockImplementation((p: fs.PathLike) => {
      const filePath = String(p);
      if (filePath.includes("required-server-files.json")) return true;
      if (filePath.includes("app-path-routes-manifest.json")) return true;
      return false;
    });
    vi.mocked(fs.readFileSync).mockImplementation((p: any, _encoding?: any) => {
      const filePath = String(p);
      if (filePath.includes("required-server-files.json")) {
        return JSON.stringify({ config });
      }
      if (filePath.includes("app-path-routes-manifest.json")) {
        return JSON.stringify(appPathRoutes);
      }
      return "";
    });
  }

  // Properties 3-9: manifest route generation invariants

  // Exhaustive combinations of trailingSlash × basePath × route sets
  const manifestCases = [
    { trailingSlash: true, basePath: "", routes: { "/about/page": "/about" } },
    { trailingSlash: false, basePath: "", routes: { "/about/page": "/about" } },
    {
      trailingSlash: true,
      basePath: "/app",
      routes: { "/about/page": "/about" },
    },
    {
      trailingSlash: false,
      basePath: "/app",
      routes: { "/about/page": "/about" },
    },
    {
      trailingSlash: true,
      basePath: "",
      routes: { "/blog/[slug]/page": "/blog/[slug]" },
    },
    {
      trailingSlash: true,
      basePath: "/app",
      routes: { "/blog/[slug]/page": "/blog/[slug]" },
    },
    {
      trailingSlash: false,
      basePath: "",
      routes: { "/blog/[slug]/page": "/blog/[slug]" },
    },
    {
      trailingSlash: true,
      basePath: "",
      routes: { "/docs/[...slug]/page": "/docs/[...slug]" },
    },
    {
      trailingSlash: true,
      basePath: "",
      routes: { "/opt/[[...slug]]/page": "/opt/[[...slug]]" },
    },
    // Mixed static + dynamic
    {
      trailingSlash: true,
      basePath: "",
      routes: {
        "/about/page": "/about",
        "/blog/[slug]/page": "/blog/[slug]",
        "/contact/page": "/contact",
      },
    },
    {
      trailingSlash: false,
      basePath: "/myapp",
      routes: {
        "/about/page": "/about",
        "/blog/[slug]/page": "/blog/[slug]",
        "/api/hello/page": "/api/hello",
      },
    },
    {
      trailingSlash: true,
      basePath: "/base",
      routes: {
        "/x/page": "/x",
        "/y/[id]/page": "/y/[id]",
        "/z/[...all]/page": "/z/[...all]",
      },
    },
  ];

  it.each(manifestCases)(
    "Properties 3-9 hold for trailingSlash=$trailingSlash basePath=$basePath",
    ({
      trailingSlash,
      basePath,
      routes: appPathRoutes,
    }: {
      trailingSlash: boolean;
      basePath: string;
      routes: Record<string, string>;
    }) => {
      const config: Record<string, unknown> = { trailingSlash, basePath };
      config.images = {
        deviceSizes: [640, 1920],
        imageSizes: [32, 64],
        domains: [],
        remotePatterns: [],
        formats: ["image/webp"],
        minimumCacheTTL: 14400,
        dangerouslyAllowSVG: false,
      };

      setupManifestPropertyMocks(config, appPathRoutes);

      const options = makeMockOptions();
      const manifest = generateHostingManifest(options, "default");
      const allRoutes = manifest.routes;

      const uniqueRoutePaths = [...new Set(Object.values(appPathRoutes))];
      const staticPaths = uniqueRoutePaths.filter((rp) => !rp.includes("["));
      const dynamicPaths = uniqueRoutePaths.filter((rp) => rp.includes("["));
      const redirectRoutes = allRoutes.filter(
        (r: any) => r.target?.kind === "redirect",
      );

      // --- Property 3: Static, image optimization, and catch-all routes unaffected ---
      const staticAssetRoute = allRoutes.find((r: any) =>
        r.source.includes("_next/static"),
      );
      expect(staticAssetRoute).toBeDefined();
      expect(staticAssetRoute!.source).toBe(`^${basePath}/_next/static/.*$`);

      // Next serves images from `/_next/image/` under trailingSlash.
      const imageRoute = allRoutes.find(
        (r: any) => r.target?.kind === "imageOptimization",
      );
      expect(imageRoute).toBeDefined();
      expect(imageRoute!.source).toBe(
        toTrailingSlashRegex(`^${basePath}/_next/image$`, trailingSlash),
      );

      const catchAllRoute = allRoutes[allRoutes.length - 1];
      expect(catchAllRoute.source).toBe("^/.*$");

      for (const rr of redirectRoutes) {
        const targetUri = (rr.target as any).targetUri as string;
        expect(targetUri).not.toContain("_next/static");
        expect(targetUri).not.toContain("_next/image");
      }

      // --- Property 4: Redirect normalization direction ---
      for (const rp of staticPaths) {
        const matchingRedirects = redirectRoutes.filter((r: any) => {
          const targetUri = (r.target as any).targetUri as string;
          return trailingSlash
            ? targetUri === `${basePath}${rp}/`
            : targetUri === `${basePath}${rp}`;
        });
        expect(matchingRedirects.length).toBeGreaterThanOrEqual(1);

        for (const redirect of matchingRedirects) {
          const re = new RegExp(redirect.source);
          if (trailingSlash) {
            expect(re.test(`${basePath}${rp}`)).toBe(true);
            // The slashed form must not match, or it redirects to itself.
            expect(re.test(`${basePath}${rp}/`)).toBe(false);
          } else {
            expect(re.test(`${basePath}${rp}/`)).toBe(true);
            expect(re.test(`${basePath}${rp}`)).toBe(false);
          }
        }
      }

      // --- Property 5: Redirect route structure ---
      for (const rr of redirectRoutes) {
        const target = rr.target as any;
        expect(target.kind).toBe("redirect");
        expect(target.statusCode).toBe(308);
      }

      // --- Property 6: Redirect before content ordering ---
      for (const rp of staticPaths) {
        const redirectIdx = allRoutes.findIndex((r: any) => {
          if ((r.target as any)?.kind !== "redirect") return false;
          const targetUri = (r.target as any).targetUri as string;
          return trailingSlash
            ? targetUri === `${basePath}${rp}/`
            : targetUri === `${basePath}${rp}`;
        });

        const baseRegex = toRegex(rp);
        const expectedSource = `^${basePath}${toTrailingSlashRegex(baseRegex, trailingSlash).slice(1)}`;
        const contentIdx = allRoutes.findIndex(
          (r: any) =>
            (r.target as any)?.kind === "compute" &&
            r.source === expectedSource,
        );

        expect(redirectIdx).toBeGreaterThanOrEqual(0);
        expect(contentIdx).toBeGreaterThanOrEqual(0);
        expect(redirectIdx).toBeLessThan(contentIdx);
      }

      // --- Property 7: No redirects for dynamic routes ---
      for (const rp of dynamicPaths) {
        const hasRedirect = redirectRoutes.some((r: any) => {
          const targetUri = (r.target as any).targetUri as string;
          return targetUri.includes(rp) || targetUri.includes(rp + "/");
        });
        expect(hasRedirect).toBe(false);
      }

      // --- Property 8: basePath composition ---
      if (basePath !== "") {
        for (const r of allRoutes) {
          if (r.source !== "^/.*$") {
            expect(r.source).toContain(basePath);
          }
        }
        for (const rr of redirectRoutes) {
          const targetUri = (rr.target as any).targetUri as string;
          expect(targetUri.startsWith(basePath)).toBe(true);
        }
      }

      // --- Property 9: Backward compatibility ---
      if (!trailingSlash && basePath === "") {
        for (const rp of uniqueRoutePaths) {
          const expectedSource = toRegex(rp);
          const contentRoute = allRoutes.find(
            (r: any) =>
              (r.target as any)?.kind === "compute" &&
              r.source === expectedSource,
          );
          expect(contentRoute).toBeDefined();
        }
      }
    },
  );
});

// ============================================================================
// Trailing slash non-interference
// ============================================================================

describe("Property 8: Trailing slash non-interference", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  // Use shared setupManifestMocks from helpers
  const setupTrailingSlashMocks = setupManifestMocks;

  const trailingSlashValues = [true, false];

  // Test 1: Rewrite/redirect routes use pre-compiled regex without modification
  it.each(trailingSlashValues)(
    "rewrite/redirect routes use pre-compiled regex without toTrailingSlashRegex() when trailingSlash=%s",
    (trailingSlash) => {
      const rewriteRegex = "^/old-page(?:/)?$";
      const redirectRegex = "^/legacy(?:/)?$";

      setupTrailingSlashMocks({
        config: { trailingSlash },
        appPathRoutes: { "/about/page": "/about" },
        routesManifest: {
          rewrites: {
            beforeFiles: [],
            afterFiles: [
              {
                source: "/old-page",
                destination: "/new-page",
                regex: rewriteRegex,
              },
            ],
            fallback: [],
          },
          redirects: [
            {
              source: "/legacy",
              destination: "/modern",
              regex: redirectRegex,
              statusCode: 308,
            },
          ],
        },
      });

      const manifest = generateHostingManifest(makeMockOptions(), "default");
      const routes = manifest.routes;

      // Rewrite route source matches regex field exactly
      const rewriteRoute = routes.find(
        (r) => r.target?.kind === "compute" && r.source === rewriteRegex,
      );
      expect(rewriteRoute).toBeDefined();
      expect(rewriteRoute!.source).toBe(rewriteRegex);

      // Redirect route source matches regex field exactly
      const redirectRoute = routes.find(
        (r) => r.target?.kind === "redirect" && r.source === redirectRegex,
      );
      expect(redirectRoute).toBeDefined();
      expect(redirectRoute!.source).toBe(redirectRegex);

      // App route compute sources DO use toTrailingSlashRegex (they differ from raw toRegex when trailingSlash=true)
      const rawAboutRegex = toRegex("/about");
      const adjustedAboutRegex = toTrailingSlashRegex(
        rawAboutRegex,
        trailingSlash,
      );
      const appComputeRoute = routes.find(
        (r) =>
          r.target?.kind === "compute" &&
          r.source !== rewriteRegex &&
          r.source !== "^/.*$",
      );
      expect(appComputeRoute).toBeDefined();
      expect(appComputeRoute!.source).toContain(adjustedAboutRegex.slice(1)); // slice(1) to skip leading ^

      if (trailingSlash) {
        // When trailingSlash=true, app route regex should differ from raw toRegex
        expect(adjustedAboutRegex).not.toBe(rawAboutRegex);
      }
    },
  );

  // Test 2: Existing app route trailing slash redirects are unaffected
  it.each(trailingSlashValues)(
    "existing app route trailing slash redirects are unaffected when trailingSlash=%s",
    (trailingSlash) => {
      setupTrailingSlashMocks({
        config: { trailingSlash },
        appPathRoutes: { "/about/page": "/about", "/contact/page": "/contact" },
        routesManifest: {
          rewrites: {
            beforeFiles: [],
            afterFiles: [
              { source: "/old", destination: "/new", regex: "^/old(?:/)?$" },
            ],
            fallback: [],
          },
          redirects: [
            {
              source: "/legacy",
              destination: "/modern",
              regex: "^/legacy(?:/)?$",
              statusCode: 308,
            },
          ],
        },
      });

      const manifest = generateHostingManifest(makeMockOptions(), "default");
      const routes = manifest.routes;

      // Static app routes should still have trailing slash redirect routes
      const appRedirects = routes.filter(
        (r) =>
          r.target?.kind === "redirect" &&
          (r.target as any).statusCode === 308 &&
          r.source !== "^/legacy(?:/)?$",
      );

      // /about and /contact are static routes, each should have a trailing slash redirect
      expect(appRedirects.length).toBe(2);

      for (const redirect of appRedirects) {
        const target = redirect.target as any;
        expect(target.kind).toBe("redirect");
        expect(target.statusCode).toBe(308);

        if (trailingSlash) {
          // Redirect targets should end with /
          expect(target.targetUri).toMatch(/\/$/);
        } else {
          // Redirect targets should NOT end with /
          expect(target.targetUri).not.toMatch(/\/$/);
        }
      }
    },
  );

  // Test 3: Trailing slash redirects for app routes appear after next.config.js redirect rules
  it.each(trailingSlashValues)(
    "trailing slash redirects for app routes appear after next.config.js redirect rules when trailingSlash=%s",
    (trailingSlash) => {
      const configRedirectRegex = "^/config-redirect(?:/)?$";

      setupTrailingSlashMocks({
        config: { trailingSlash },
        appPathRoutes: { "/about/page": "/about" },
        routesManifest: {
          redirects: [
            {
              source: "/config-redirect",
              destination: "/dest",
              regex: configRedirectRegex,
              statusCode: 301,
            },
          ],
        },
      });

      const manifest = generateHostingManifest(makeMockOptions(), "default");
      const routes = manifest.routes;

      // Find the next.config.js redirect (from routes-manifest)
      const configRedirectIdx = routes.findIndex(
        (r) => r.source === configRedirectRegex,
      );
      expect(configRedirectIdx).toBeGreaterThanOrEqual(0);

      // Find the app route trailing slash redirect (for /about)
      const appSlashRedirectIdx = routes.findIndex(
        (r) =>
          r.target?.kind === "redirect" &&
          (r.target as any).statusCode === 308 &&
          r.source !== configRedirectRegex,
      );
      expect(appSlashRedirectIdx).toBeGreaterThanOrEqual(0);

      // All routes-manifest redirect routes should appear before app route trailing slash redirects
      expect(configRedirectIdx).toBeLessThan(appSlashRedirectIdx);
    },
  );
});

describe("createSlashRedirect for the root path with trailingSlash", () => {
  it("never redirects / (to //)", () => {
    const r = createSlashRedirect("/", "", true);
    expect(new RegExp(r.source).test("/")).toBe(false);
    expect((r.target as { targetUri: string }).targetUri).not.toBe("//");
  });

  it("redirects a bare basePath to basePath/", () => {
    const r = createSlashRedirect("/", "/docs", true);
    const re = new RegExp(r.source);
    expect(re.test("/docs")).toBe(true);
    expect(re.test("/docs/")).toBe(false);
    expect((r.target as { targetUri: string }).targetUri).toBe("/docs/");
  });
});
