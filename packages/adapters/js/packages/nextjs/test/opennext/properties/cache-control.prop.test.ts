import { describe, it, expect } from "vitest";
import { validateCacheControl } from "../../../src/opennext/createAmplifyBundle.js";

const VALID_DIRECTIVES = [
  "public",
  "private",
  "no-cache",
  "no-store",
  "must-revalidate",
  "immutable",
  "max-age=0",
  "max-age=31536000",
  "s-maxage=3600",
  "stale-while-revalidate=60",
];

const INVALID_DIRECTIVES = [
  "pubic",
  "no-transform",
  "proxy-revalidate",
  "max-stale=100",
  "only-if-cached",
  "random-directive",
  "max-age=abc",
  "",
];

describe("Cache-control directive validation", () => {
  describe("accepts valid single directives", () => {
    for (const directive of VALID_DIRECTIVES) {
      it(`should accept "${directive}"`, () => {
        expect(() => validateCacheControl(directive, "^/test$")).not.toThrow();
      });
    }
  });

  describe("accepts valid combinations", () => {
    const validCombinations = [
      "public, max-age=31536000, immutable",
      "public, max-age=3600",
      "private, no-cache, must-revalidate",
      "public, s-maxage=3600, stale-while-revalidate=60",
      "no-store",
      "public, max-age=0, must-revalidate",
    ];

    for (const combo of validCombinations) {
      it(`should accept "${combo}"`, () => {
        expect(() => validateCacheControl(combo, "^/test$")).not.toThrow();
      });
    }
  });

  describe("rejects strings containing invalid directives", () => {
    for (const invalid of INVALID_DIRECTIVES) {
      if (invalid === "") continue;
      it(`should reject "${invalid}"`, () => {
        expect(() => validateCacheControl(invalid, "^/test$")).toThrow(
          /Invalid cache-control directive/,
        );
      });
    }
  });

  describe("rejects mixed valid/invalid combinations", () => {
    const mixedCombinations = [
      "public, no-transform, max-age=3600",
      "pubic, max-age=31536000",
      "public, max-age=abc",
    ];

    for (const combo of mixedCombinations) {
      it(`should reject "${combo}"`, () => {
        expect(() => validateCacheControl(combo, "^/test$")).toThrow(
          /Invalid cache-control directive/,
        );
      });
    }
  });

  it("should reject empty string", () => {
    expect(() => validateCacheControl("", "^/test$")).toThrow(
      /Empty cache-control value/,
    );
  });

  it("should reject whitespace-only string", () => {
    expect(() => validateCacheControl("   ", "^/test$")).toThrow(
      /Empty cache-control value/,
    );
  });
});
