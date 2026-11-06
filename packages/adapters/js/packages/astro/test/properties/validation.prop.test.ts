import { describe, it, expect } from "vitest";
import { validateCacheControl } from "../../src/adapter/manifest_generator";

/**
 * Cache-control validation
 *
 * For any string composed of valid Cache-Control directives separated by
 * commas and optional whitespace, validateCacheControl SHALL accept the
 * string without throwing. For any string containing a directive not in
 * the allowed list, validateCacheControl SHALL throw an error including the
 * invalid directive and the route source.
 */

// --- Representative test cases ---

const validCacheControlValues = [
  "public",
  "private",
  "no-cache",
  "no-store",
  "must-revalidate",
  "immutable",
  "max-age=0",
  "max-age=3600",
  "max-age=31536000",
  "s-maxage=60",
  "s-maxage=999999",
  "stale-while-revalidate=120",
  "public, max-age=3600",
  "public, max-age=31536000, immutable",
  "private, no-cache, must-revalidate",
  "no-store, max-age=0",
  "public, s-maxage=3600, stale-while-revalidate=60",
];

const invalidCacheControlValues = [
  "max-age=abc",
  "unknown-directive",
  "pubic",
  "no_cache",
  "max-age",
  "s-maxage=",
  "stale-while-revalidate=abc",
  "proxy-revalidate",
  "no-transform",
  "public, max-age=abc",
  "no-store, unknown-directive, max-age=100",
  "public, pubic",
];

// --- Property Tests ---

describe("Cache-control validation", () => {
  /**
   */
  it("should accept any combination of valid cache-control directives", () => {
    for (const value of validCacheControlValues) {
      expect(() => validateCacheControl(value, "^/test$")).not.toThrow();
    }
  });

  it("should reject any cache-control string containing an invalid directive", () => {
    for (const value of invalidCacheControlValues) {
      expect(() => validateCacheControl(value, "^/test$")).toThrow(
        /Invalid cache-control directive/,
      );
    }
  });
});
