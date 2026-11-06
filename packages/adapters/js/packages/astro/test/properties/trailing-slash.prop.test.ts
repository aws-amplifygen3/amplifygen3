import { describe, it, expect } from "vitest";
import {
  toTrailingSlashRegex,
  createSlashRedirect,
  ManifestGenerator,
} from "../../src/adapter/manifest_generator";
import type { TrailingSlashMode } from "../../src/adapter/manifest_generator";

// --- Representative test cases ---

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

// --- Property Tests ---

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
