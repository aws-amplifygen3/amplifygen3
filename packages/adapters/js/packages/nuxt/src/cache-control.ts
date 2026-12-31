import type { NitroRouteRule } from "./types.js";

/**
 * Total cache lifetime (TTL) for the indefinite ISR/SWR form and the cap for
 * the numeric form: one year. The fresh window (`s-maxage`) plus the stale
 * window (`stale-while-revalidate`) always sums to this value.
 */
export const ONE_YEAR_SECONDS = 31536000;

/**
 * `Cache-Control` for a route whose rule turns caching off (`swr: false` or
 * `isr: false`). Nitro merges every route rule that matches a path, so without
 * an explicit value such a route inherits the directive stamped on a broader
 * caching rule (a catch-all `swr` rule, for example) and is cached anyway.
 */
export const NO_CACHE_CONTROL = "private, no-store";

/** Whether a rule explicitly turns ISR/SWR caching off. */
export function disablesCaching(rule: NitroRouteRule): boolean {
  return rule.swr === false || rule.isr === false;
}

/** Whether `headers` already sets `Cache-Control`, in any letter case. */
export function hasCacheControl(
  headers: Record<string, string> | undefined,
): boolean {
  return Object.keys(headers ?? {}).some(
    (key) => key.toLowerCase() === "cache-control",
  );
}

function assertNonNegativeAge(name: "isr" | "swr", value: number): void {
  if (typeof value === "number" && value < 0) {
    throw new Error(
      `Invalid ${name} value: ${value}. Must be a non-negative number.`,
    );
  }
}

/**
 * Formats the `Cache-Control` directive for an ISR/SWR route. The total time an
 * entry may live in the cache (TTL = `s-maxage + stale-while-revalidate`) is one
 * year: `s-maxage` is the fresh window (the configured interval, `0` for the
 * indefinite form) and `stale-while-revalidate` fills the remainder of the year.
 * When the fresh window already meets or exceeds one year, no
 * `stale-while-revalidate` is added.
 */
function cacheControlDirective(sMaxAge: number): string {
  const staleWhileRevalidate = ONE_YEAR_SECONDS - sMaxAge;
  if (staleWhileRevalidate > 0) {
    return `s-maxage=${sMaxAge}, stale-while-revalidate=${staleWhileRevalidate}`;
  }
  return `s-maxage=${sMaxAge}`;
}

/**
 * Builds a `Cache-Control` header value from a rule's SWR or ISR settings, or
 * returns `undefined` when the rule declares neither (or declares the disabled
 * `false` form).
 *
 * - swr/isr: number `N` → `s-maxage=N, stale-while-revalidate=31536000 - N`
 * - swr/isr: `true`     → `s-maxage=0, stale-while-revalidate=31536000`
 *
 * SWR takes precedence over ISR when both are present.
 */
export function buildCacheControlValue(
  rule: NitroRouteRule,
): string | undefined {
  if (rule.swr !== undefined) {
    if (rule.swr === false) return undefined;
    const sMaxAge = rule.swr === true ? 0 : rule.swr;
    assertNonNegativeAge("swr", sMaxAge);
    return cacheControlDirective(sMaxAge);
  }

  if (rule.isr !== undefined) {
    if (rule.isr === false) return undefined;
    const sMaxAge = rule.isr === true ? 0 : rule.isr;
    assertNonNegativeAge("isr", sMaxAge);
    return cacheControlDirective(sMaxAge);
  }

  return undefined;
}
