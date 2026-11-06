import { describe, it, expect } from "vitest";
import fc from "fast-check";
import amplifyCacheProvider from "../../src/runtime/amplify-cache-provider";

/**
 * Cache-Control verbatim pass-through
 *
 * For any non-negative integers `maxAge` and `swr` supplied in `Cache_Options`,
 * the directive emitted by `setHeaders` SHALL contain the freshness window
 * `s-maxage=${maxAge}` (the `max-age`/`s-maxage` form the edge cache consumes) and
 * `stale-while-revalidate=${swr}` exactly as specified, with no remainder fill
 * and no TTL cap applied; and when neither `maxAge` nor `swr` is present,
 * `setHeaders` SHALL emit no cache-control directive.
 */

const NUM_RUNS = 100;

const provider = amplifyCacheProvider({});

// A request whose path does not influence the Cache-Control directive.
function makeRequest(): Request {
  return new Request("https://example.com/some/path");
}

// Non-negative integer freshness/stale windows, plus an "absent" variant.
const maybeNonNegInt = fc.option(fc.nat(), { nil: undefined });

describe("Cache-Control verbatim pass-through", () => {
  it("emits s-maxage and stale-while-revalidate verbatim, omitting the directive when both are absent", () => {
    fc.assert(
      fc.property(maybeNonNegInt, maybeNonNegInt, (maxAge, swr) => {
        const headers = provider.setHeaders({ maxAge, swr }, makeRequest());
        const cacheControl = headers.get("Cache-Control");

        const hasMaxAge = maxAge !== undefined;
        const hasSwr = swr !== undefined;

        if (!hasMaxAge && !hasSwr) {
          // No directive when neither value is present.
          expect(cacheControl).toBeNull();
          return;
        }

        expect(cacheControl).not.toBeNull();
        const directive = cacheControl as string;

        if (hasMaxAge) {
          // Freshness window emitted verbatim as s-maxage=${maxAge}.
          expect(directive).toContain(`s-maxage=${maxAge}`);
        } else {
          expect(directive).not.toContain("s-maxage=");
        }

        if (hasSwr) {
          // Stale window emitted verbatim as stale-while-revalidate=${swr}.
          expect(directive).toContain(`stale-while-revalidate=${swr}`);
        } else {
          expect(directive).not.toContain("stale-while-revalidate=");
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("applies no remainder fill or TTL cap to the supplied values", () => {
    fc.assert(
      fc.property(fc.nat(), fc.nat(), (maxAge, swr) => {
        const headers = provider.setHeaders({ maxAge, swr }, makeRequest());
        const directive = headers.get("Cache-Control");

        // Both values present → directive carries exactly the two supplied
        // numbers, joined with ", ", with no synthesized stale window.
        expect(directive).toBe(
          `s-maxage=${maxAge}, stale-while-revalidate=${swr}`,
        );
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("emits only the freshness window when swr is absent", () => {
    fc.assert(
      fc.property(fc.nat(), (maxAge) => {
        const headers = provider.setHeaders({ maxAge }, makeRequest());
        expect(headers.get("Cache-Control")).toBe(`s-maxage=${maxAge}`);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it("emits only the stale window when maxAge is absent", () => {
    fc.assert(
      fc.property(fc.nat(), (swr) => {
        const headers = provider.setHeaders({ swr }, makeRequest());
        expect(headers.get("Cache-Control")).toBe(
          `stale-while-revalidate=${swr}`,
        );
      }),
      { numRuns: NUM_RUNS },
    );
  });
});
