import { describe, it, expect } from "vitest";
import fc from "fast-check";
import amplifyCacheProvider from "../../src/runtime/amplify-cache-provider";

/**
 * Conditional header mapping
 *
 * For any `Cache_Options`, `setHeaders` SHALL set the `Last-Modified` header
 * when (and only when) `options.lastModified` is present, and the `ETag` header
 * when (and only when) `options.etag` is present, reflecting the supplied
 * values:
 *  - `lastModified` (a Date) → `Last-Modified` = `date.toUTCString()`;
 *  - `etag` (a string) → `ETag` set verbatim;
 *  - when an option is absent (undefined), the corresponding header is not set
 *    (`headers.get(...)` returns `null`).
 */

const NUM_RUNS = 100;
const REQUEST = new Request("https://example.com/p");

// Build the provider once; setHeaders is pure with respect to the conditional
// headers under test.
const provider = amplifyCacheProvider({});

// ETag values constrained to characters that are valid in an HTTP header value
// and free of leading/trailing whitespace, so the assertion exercises the
// provider's mapping rather than `Headers` value normalization/validation.
// The empty string is intentionally included to cover the present-but-empty
// case.
const etagChar = fc.constantFrom(
  "a",
  "Z",
  "0",
  "9",
  '"',
  "-",
  "_",
  ".",
  "/",
  ":",
  "x",
  "W",
  "8",
);
const etagValue = fc
  .array(etagChar, { minLength: 0, maxLength: 40 })
  .map((chars) => chars.join(""));

const optionalLastModified = fc.option(fc.date({ noInvalidDate: true }), {
  nil: undefined,
});
const optionalEtag = fc.option(etagValue, { nil: undefined });

describe("Conditional header mapping", () => {
  it("sets Last-Modified / ETag iff present and reflects the supplied values", () => {
    fc.assert(
      fc.property(optionalLastModified, optionalEtag, (lastModified, etag) => {
        const headers = provider.setHeaders({ lastModified, etag }, REQUEST);

        if (lastModified === undefined) {
          expect(headers.get("Last-Modified")).toBeNull();
        } else {
          expect(headers.get("Last-Modified")).toBe(lastModified.toUTCString());
        }

        if (etag === undefined) {
          expect(headers.get("ETag")).toBeNull();
        } else {
          expect(headers.get("ETag")).toBe(etag);
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("sets neither header when both options are absent", () => {
    fc.assert(
      fc.property(fc.constant(undefined), () => {
        const headers = provider.setHeaders({}, REQUEST);
        expect(headers.get("Last-Modified")).toBeNull();
        expect(headers.get("ETag")).toBeNull();
      }),
      { numRuns: NUM_RUNS },
    );
  });
});
