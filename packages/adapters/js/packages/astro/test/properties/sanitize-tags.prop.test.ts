import { describe, it, expect } from "vitest";
import fc from "fast-check";
import {
  sanitizeTags,
  MAX_TAG_COUNT,
  MAX_TAG_LENGTH,
} from "../../src/runtime/amplify-cache-provider";

/**
 * Tag sanitization invariants
 *
 * For any input (a string, an array of strings, or null/undefined),
 * `sanitizeTags` SHALL return a list in which:
 *  - the length is at most 128;
 *  - every tag is at most 256 characters;
 *  - every tag matches the shared adapter charset
 *    `^[ %a-zA-Z0-9_.:=~/+@!$&()*-]+$` with no leading/trailing whitespace;
 *  - no tag is the empty string;
 *  - no tag is duplicated.
 */

const CACHE_TAG_PATTERN = /^[ %a-zA-Z0-9_.:=~/+@!$&()*-]+$/;
const NUM_RUNS = 100;

// Generates adversarial tag fragments: unicode, disallowed punctuation,
// allowed symbols, whitespace, and empty strings.
const adversarialChar = fc.constantFrom(
  // allowed characters
  "a",
  "Z",
  "9",
  "_",
  ".",
  ":",
  "=",
  "~",
  "/",
  "+",
  "@",
  "!",
  "$",
  "&",
  "(",
  ")",
  "*",
  "-",
  // characters that cause the whole tag to be dropped
  " ",
  "\t",
  "\n",
  ",",
  "#",
  "%",
  "^",
  "{",
  "}",
  "[",
  "]",
  "<",
  ">",
  "?",
  ";",
  "'",
  '"',
  "\\",
  "é",
  "中",
  "🚀",
  "ñ",
  "\u0000",
);

// A single tag candidate built from adversarial characters; can be empty or
// far longer than the 256-char limit.
const tagCandidate = fc
  .array(adversarialChar, { minLength: 0, maxLength: 300 })
  .map((chars) => chars.join(""));

// Occasionally inject a guaranteed-valid long run to exercise truncation and
// the 128-count cap with values that survive sanitization.
const validLongTag = fc
  .integer({ min: 200, max: 400 })
  .map((n) => "a".repeat(n));

const anyTag = fc.oneof(tagCandidate, validLongTag);

function assertInvariants(result: string[]): void {
  // At most 128 tags.
  expect(result.length).toBeLessThanOrEqual(MAX_TAG_COUNT);

  const seen = new Set<string>();
  for (const tag of result) {
    // No empty strings.
    expect(tag.length).toBeGreaterThan(0);
    // At most 256 characters.
    expect(tag.length).toBeLessThanOrEqual(MAX_TAG_LENGTH);
    // Only allowed characters remain, and edge whitespace
    // (which would not survive HTTP header transport) never does.
    expect(tag).toMatch(CACHE_TAG_PATTERN);
    expect(tag).toBe(tag.trim());
    // No duplicates.
    expect(seen.has(tag)).toBe(false);
    seen.add(tag);
  }
}

describe("Tag sanitization invariants", () => {
  it("holds for arrays of adversarial strings", () => {
    fc.assert(
      fc.property(
        fc.array(anyTag, { minLength: 0, maxLength: 200 }),
        (tags) => {
          assertInvariants(sanitizeTags(tags));
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it("holds for a single adversarial string (comma-splitting)", () => {
    fc.assert(
      fc.property(anyTag, (tag) => {
        assertInvariants(sanitizeTags(tag));
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("holds for comma-joined strings that exercise splitting and dedupe", () => {
    fc.assert(
      fc.property(
        fc.array(anyTag, { minLength: 0, maxLength: 200 }),
        (tags) => {
          assertInvariants(sanitizeTags(tags.join(",")));
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it("returns an empty list for null and undefined", () => {
    expect(sanitizeTags(null)).toEqual([]);
    expect(sanitizeTags(undefined)).toEqual([]);
  });
});
