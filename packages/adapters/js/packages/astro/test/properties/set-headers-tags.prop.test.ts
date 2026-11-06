import { describe, it, expect } from "vitest";
import fc from "fast-check";
import amplifyCacheProvider, {
  sanitizeTags,
  AMPLIFY_CACHE_TAGS_HEADER,
} from "../../src/runtime/amplify-cache-provider";

/**
 * Cache tag emission includes Path_Tag and only valid tags
 *
 * For any tag array in Cache_Options and any request, when at least one valid
 * tag remains after sanitization the `x-amplify-cache-tags` header SHALL be
 * emitted as the sanitized tags joined by commas with no surrounding spaces
 *, SHALL include the sanitized Path_Tag
 * (`astro-path:{path}`) for the request's path, and SHALL contain
 * only tags matching the Cache_Tag_Pattern; when no valid tag remains the
 * header SHALL NOT be emitted.
 */

const CACHE_TAG_PATTERN = /^[ %a-zA-Z0-9_.:=~/+@!$&()*-]+$/;
const PATH_TAG_PREFIX = "astro-path:";
const NUM_RUNS = 100;

// Adversarial tag fragments: allowed symbols, disallowed punctuation, unicode,
// whitespace, and empty strings — so some tags survive sanitization and some
// are stripped entirely.
const adversarialChar = fc.constantFrom(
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
  " ",
  "\t",
  "\n",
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
  "é",
  "中",
  "🚀",
  "\u0000",
);

const tagCandidate = fc
  .array(adversarialChar, { minLength: 0, maxLength: 40 })
  .map((chars) => chars.join(""));

const tagsArb = fc.array(tagCandidate, { minLength: 0, maxLength: 20 });

// URL-safe path segments so the request pathname round-trips through URL()
// unchanged and the derived Path_Tag stays Cache_Tag_Pattern-valid.
const segmentChar = fc.constantFrom(
  "a",
  "b",
  "c",
  "X",
  "Y",
  "0",
  "1",
  "9",
  "-",
  "_",
  ".",
);
const segment = fc
  .array(segmentChar, { minLength: 1, maxLength: 8 })
  .map((chars) => chars.join(""));
const pathArb = fc
  .array(segment, { minLength: 0, maxLength: 5 })
  .map((segments) => "/" + segments.join("/"));

function emit(tags: string[], path: string): string | null {
  const provider = amplifyCacheProvider({});
  const headers = provider.setHeaders(
    { tags },
    new Request(`https://example.com${path}`),
  );
  return headers.get(AMPLIFY_CACHE_TAGS_HEADER);
}

describe("Cache tag emission includes Path_Tag and only valid tags", () => {
  it("emits a comma-joined header of only valid tags including the sanitized Path_Tag, or omits it when none remain", () => {
    fc.assert(
      fc.property(tagsArb, pathArb, (tags, path) => {
        const value = emit(tags, path);

        const pathname = new URL(`https://example.com${path}`).pathname;
        const expected = sanitizeTags([
          ...tags,
          `${PATH_TAG_PREFIX}${pathname}`,
        ]);

        // Header omitted when no valid tag remains; otherwise emitted.
        if (expected.length === 0) {
          expect(value).toBeNull();
          return;
        }

        // Comma-joined, exact sanitized set.
        expect(value).toBe(expected.join(","));

        const parts = (value as string).split(",");
        for (const part of parts) {
          // No surrounding whitespace around any tag.
          expect(part).toBe(part.trim());
          expect(part.length).toBeGreaterThan(0);
          // Only Cache_Tag_Pattern-valid characters survive.
          expect(part).toMatch(CACHE_TAG_PATTERN);
        }

        // The sanitized Path_Tag for the request path is included.
        const sanitizedPathTag = sanitizeTags(`${PATH_TAG_PREFIX}${pathname}`);
        expect(sanitizedPathTag.length).toBeGreaterThan(0);
        expect(parts).toContain(sanitizedPathTag[0]);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("always includes the Path_Tag even when options.tags is empty", () => {
    fc.assert(
      fc.property(pathArb, (path) => {
        const value = emit([], path);
        const pathname = new URL(`https://example.com${path}`).pathname;
        const sanitizedPathTag = sanitizeTags(`${PATH_TAG_PREFIX}${pathname}`);

        expect(value).not.toBeNull();
        expect((value as string).split(",")).toContain(sanitizedPathTag[0]);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("drops all-invalid customer tags but still emits the Path_Tag", () => {
    fc.assert(
      fc.property(pathArb, (path) => {
        // Tags composed solely of disallowed characters sanitize away.
        const value = emit(["###", "   ", "🚀🚀"], path);
        const pathname = new URL(`https://example.com${path}`).pathname;
        const expected = sanitizeTags([
          "###",
          "   ",
          "🚀🚀",
          `${PATH_TAG_PREFIX}${pathname}`,
        ]);

        expect(value).toBe(expected.join(","));
        expect(expected).toEqual(sanitizeTags(`${PATH_TAG_PREFIX}${pathname}`));
      }),
      { numRuns: NUM_RUNS },
    );
  });
});
