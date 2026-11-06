import { describe, it, expect } from "vitest";
import fc from "fast-check";
import { sanitizeTags } from "../../src/runtime/amplify-cache-provider";

/**
 * Tag sanitization idempotence
 *
 * For any input (a string, an array of strings, or null/undefined), sanitizing
 * and then re-sanitizing SHALL produce the same result:
 * `sanitizeTags(sanitizeTags(x))` equals `sanitizeTags(x)`.
 */

describe("Tag sanitization idempotence", () => {
  it("re-sanitizing a sanitized result yields the same array (string array input)", () => {
    fc.assert(
      fc.property(fc.array(fc.string()), (input) => {
        const once = sanitizeTags(input);
        const twice = sanitizeTags(once);
        expect(twice).toEqual(once);
      }),
      { numRuns: 100 },
    );
  });

  it("re-sanitizing a sanitized result yields the same array (single string input)", () => {
    fc.assert(
      fc.property(fc.string(), (input) => {
        const once = sanitizeTags(input);
        const twice = sanitizeTags(once);
        expect(twice).toEqual(once);
      }),
      { numRuns: 100 },
    );
  });

  it("is idempotent for adversarial inputs (unicode, over-length, duplicates, disallowed chars, empties)", () => {
    const tagArb = fc.oneof(
      fc.string(),
      fc.string({ minLength: 257, maxLength: 600 }),
      fc.constantFrom("", "valid-tag", "astro-path:/products", "a,b,c", "***"),
      fc.stringMatching(/^[\u0080-\uFFFF]+$/),
    );
    fc.assert(
      fc.property(fc.array(tagArb, { maxLength: 200 }), (input) => {
        const once = sanitizeTags(input);
        const twice = sanitizeTags(once);
        expect(twice).toEqual(once);
      }),
      { numRuns: 100 },
    );
  });

  it("is idempotent for null and undefined", () => {
    expect(sanitizeTags(sanitizeTags(null))).toEqual(sanitizeTags(null));
    expect(sanitizeTags(sanitizeTags(undefined))).toEqual(
      sanitizeTags(undefined),
    );
  });
});
