import { describe, it, expect } from "vitest";
import {
  toTrailingSlashRegex,
  createSlashRedirect,
  ManifestGenerator,
} from "../src/adapter/manifest_generator";
import type { TrailingSlashMode } from "../src/adapter/manifest_generator";

// --- Unit Tests ---

describe("Trailing slash handling", () => {
  describe("toTrailingSlashRegex", () => {
    it('with "always" requires trailing slash', () => {
      const base = "^/about$";
      const result = toTrailingSlashRegex(base, "always");
      const re = new RegExp(result);

      expect(re.test("/about/")).toBe(true);
      expect(re.test("/about")).toBe(false);
    });

    it('with "never" disallows trailing slash', () => {
      const base = "^/about$";
      const result = toTrailingSlashRegex(base, "never");
      const re = new RegExp(result);

      expect(re.test("/about")).toBe(true);
      expect(re.test("/about/")).toBe(false);
    });

    it('with "ignore" accepts both forms', () => {
      const base = "^/about$";
      const result = toTrailingSlashRegex(base, "ignore");
      const re = new RegExp(result);

      expect(re.test("/about")).toBe(true);
      expect(re.test("/about/")).toBe(true);
    });
  });

  describe("createSlashRedirect", () => {
    it('with "always" produces 308 redirect to path with slash', () => {
      const result = createSlashRedirect("/about", "always");

      expect(result).toBeDefined();
      expect(result!.target).toEqual({
        kind: "redirect",
        statusCode: 308,
        targetUri: "/about/",
      });
      expect(result!.fallback).toEqual({ kind: "static" });
      // Source should match /about (without slash)
      const re = new RegExp(result!.source);
      expect(re.test("/about")).toBe(true);
      expect(re.test("/about/")).toBe(false);
    });

    it('with "never" produces 308 redirect to path without slash', () => {
      const result = createSlashRedirect("/about", "never");

      expect(result).toBeDefined();
      expect(result!.target).toEqual({
        kind: "redirect",
        statusCode: 308,
        targetUri: "/about",
      });
      expect(result!.fallback).toEqual({ kind: "static" });
      // Source should match /about/ (with slash)
      const re = new RegExp(result!.source);
      expect(re.test("/about/")).toBe(true);
      expect(re.test("/about")).toBe(false);
    });

    it('with "ignore" returns undefined', () => {
      const result = createSlashRedirect("/about", "ignore");
      expect(result).toBeUndefined();
    });
  });

  describe("/_astro/* and catch-all unchanged regardless of setting", () => {
    const modes: TrailingSlashMode[] = ["always", "never", "ignore"];

    for (const mode of modes) {
      it(`static asset route /_astro/* unchanged with mode "${mode}"`, () => {
        const generator = new ManifestGenerator("default");
        const buildOutput = {
          buildMode: "static" as const,
          pages: {
            "/about": {
              path: "/about",
              isStatic: true,
              isDynamic: false,
              htmlPath: "about/index.html",
            },
          },
          ssrRoutes: {},
          staticAssets: ["_astro/chunk.abc123.js"],
          clientScripts: [],
          astroVersion: "4.0.0",
        };

        const manifest = generator.generate(buildOutput, [], [], [], mode);
        const astroRoute = manifest.routes.find((r) =>
          r.source.includes("_astro"),
        );
        const catchAllRoute = manifest.routes[manifest.routes.length - 1];

        // /_astro/* route should always be ^/_astro/.*$
        expect(astroRoute).toBeDefined();
        expect(astroRoute!.source).toBe("^/_astro/.*$");

        // Catch-all should always be ^/.*$
        expect(catchAllRoute.source).toBe("^/.*$");
      });
    }
  });
});

// --- Property-Based Tests (migrated from fast-check to explicit cases) ---

const routePaths = [
  "/about",
  "/blog",
  "/docs",
  "/pricing",
  "/team/faq",
  "/contact/help",
  "/api/v1",
  "/a",
  "/deep/nested/path",
];

const trailingSlashModes: TrailingSlashMode[] = ["always", "never", "ignore"];

describe("Trailing slash regex adjustment", () => {
  /**
   *
   * For any route path and trailing slash mode, toTrailingSlashRegex SHALL produce
   * a regex that: when mode is "always", requires a trailing slash; when mode is
   * "never", does not allow a trailing slash; when mode is "ignore", accepts both forms.
   */
  it("regex behavior matches trailing slash mode for any route path", () => {
    for (const routePath of routePaths) {
      for (const mode of trailingSlashModes) {
        const generator = new ManifestGenerator("default");
        const baseRegex = generator.convertRoutePattern(routePath);
        const adjusted = toTrailingSlashRegex(baseRegex, mode);

        expect(() => new RegExp(adjusted)).not.toThrow();
        const re = new RegExp(adjusted);

        const withSlash = `${routePath}/`;
        const withoutSlash = routePath;

        switch (mode) {
          case "always":
            expect(re.test(withSlash)).toBe(true);
            expect(re.test(withoutSlash)).toBe(false);
            break;
          case "never":
            expect(re.test(withoutSlash)).toBe(true);
            expect(re.test(withSlash)).toBe(false);
            break;
          case "ignore":
            expect(re.test(withoutSlash)).toBe(true);
            expect(re.test(withSlash)).toBe(true);
            break;
        }
      }
    }
  });
});

describe("Trailing slash normalization redirects", () => {
  /**
   *
   * For any static route path with "always", createSlashRedirect SHALL produce a 308
   * redirect from the path without trailing slash to the path with trailing slash.
   * For "never", it SHALL produce a 308 redirect from the path with trailing slash
   * to the path without. For "ignore", no redirect SHALL be produced.
   * Static asset routes and catch-all routes SHALL never have trailing slash redirects.
   */
  it("createSlashRedirect produces correct redirects for any route path and mode", () => {
    for (const routePath of routePaths) {
      for (const mode of trailingSlashModes) {
        const result = createSlashRedirect(routePath, mode);

        switch (mode) {
          case "always": {
            expect(result).toBeDefined();
            expect(result!.target).toEqual({
              kind: "redirect",
              statusCode: 308,
              targetUri: `${routePath}/`,
            });
            expect(result!.fallback).toEqual({ kind: "static" });
            const re = new RegExp(result!.source);
            expect(re.test(routePath)).toBe(true);
            break;
          }
          case "never": {
            expect(result).toBeDefined();
            expect(result!.target).toEqual({
              kind: "redirect",
              statusCode: 308,
              targetUri: routePath,
            });
            expect(result!.fallback).toEqual({ kind: "static" });
            const re = new RegExp(result!.source);
            expect(re.test(`${routePath}/`)).toBe(true);
            break;
          }
          case "ignore":
            expect(result).toBeUndefined();
            break;
        }
      }
    }
  });
});
