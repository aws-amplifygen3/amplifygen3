import type { NitroRouteRule } from "./types.js";
import {
  buildCacheControlValue,
  disablesCaching,
  markExclusionStamp,
  NO_CACHE_CONTROL,
} from "./cache-control.js";

/**
 * Suffix of the route-rule keys Nuxt auto-generates for a page's extracted
 * payload (e.g. `/swr/_payload.json`). These are synthesized by Nuxt's payload
 * plumbing, not authored by the customer.
 */
const PAYLOAD_ROUTE_SUFFIX = "/_payload.json";

/**
 * Rewrites every `swr` route rule into the equivalent `isr` rule before the
 * Nitro compute bundle is built.
 *
 * On the `node-server` preset (which this adapter extends) Nitro normalizes a
 * `swr` rule into a `cache` block and wires a `cachedEventHandler`, so the
 * compute server emits its own (bare, valueless) `stale-while-revalidate`
 * directive and keeps a redundant in-process `useStorage` cache. That compute
 * header overrides the standards-compliant directive the adapter writes into
 * the deployment manifest, so the Amplify edge cache would see the bare
 * token instead.
 *
 * `isr` rules, by contrast, are left raw by `node-server` (no `cache` block, no
 * cached handler, no emitted header), which lets the manifest directive be the
 * single authoritative `Cache-Control` at the edge. Mapping `swr` -> `isr`
 * therefore makes `swr` and `isr` behave identically: one synthesized edge
 * directive, no compute-side caching. This mirrors Nitro's own Vercel preset,
 * which collapses `swr` into `isr`.
 *
 * Two forms are handled:
 *
 * 1. The author-facing `swr` keyword on a page route (e.g. `{ swr: 60 }`). At
 *    this hook (`rollup:before`) these are still raw, so we rewrite the `swr`
 *    value (number / `true` / `false`) to `isr` and drop any `cache` block.
 *
 * 2. The `swr`-derived `cache` block on Nuxt's auto-generated `_payload.json`
 *    routes. Nuxt synthesizes these already-normalized into
 *    `cache: { swr: true, maxAge?: N }` with no top-level `swr`, so form (1)
 *    misses them and the compute would wire a `cachedEventHandler` backed by
 *    in-memory `useStorage` for the payload. We convert those to `isr` too
 *    (`maxAge` -> numeric `isr`, absent `maxAge` -> `isr: true`) so no route
 *    uses compute-local memory for caching. Scoping to the `_payload.json`
 *    suffix leaves a customer's explicit `cache` config on real routes
 *    untouched.
 *
 * Mutates `routeRules` in place.
 */
export function convertSwrToIsr(
  routeRules: Record<string, NitroRouteRule> | undefined,
): void {
  if (!routeRules) {
    return;
  }

  for (const [pattern, rule] of Object.entries(routeRules)) {
    if (rule.swr !== undefined) {
      rule.isr = rule.swr;
      delete rule.swr;
      delete rule.cache;
      continue;
    }

    if (
      pattern.endsWith(PAYLOAD_ROUTE_SUFFIX) &&
      isSwrDerivedCacheBlock(rule.cache)
    ) {
      rule.isr = cacheBlockToIsr(rule.cache);
      delete rule.cache;
    }
  }
}

/**
 * Stamps the computed ISR/SWR `Cache-Control` directive onto each caching
 * route rule's `headers`, so Nitro's `node-server` preset emits it on the
 * **compute (origin) response**.
 *
 * This is required because the Amplify edge caches based on the origin response's
 * `Cache-Control`, not on the deployment-manifest route headers.
 * Relying on the manifest header alone produces edge caching
 * in the local emulator (which applies manifest headers)
 * but NOT on the real platform, where a dynamic compute response
 * without an origin `Cache-Control` is served uncached. Emitting the directive
 * from the origin makes ISR/SWR take effect at the real edge.
 *
 * Runs after {@link convertSwrToIsr} (so `swr` has already become `isr`) and
 * emits a concrete `s-maxage=N, stale-while-revalidate=M` value — never Nitro's
 * bare `stale-while-revalidate` token. This origin value is authoritative for
 * compute routes: `ManifestGenerator` leaves `cache-control` off their manifest
 * routes, because a manifest header would replace the origin's and the first
 * matching (often broadest) route would win over more specific rules.
 *
 * A rule that turns caching off (`swr: false` / `isr: false`) and whose paths
 * a caching rule also matches gets {@link NO_CACHE_CONTROL}, unless it sets its
 * own `cache-control`. Nitro merges every matching rule at request time, most
 * specific first, so this value wins over the caching rule's stamped directive
 * instead of inheriting it. An exclusion no caching rule overlaps is left as
 * written. The stamp is marked so `RouteRuleParser` ignores it in the manifest.
 *
 * Mutates `routeRules` in place.
 */
export function stampIsrCacheControlHeaders(
  routeRules: Record<string, NitroRouteRule> | undefined,
): void {
  if (!routeRules) {
    return;
  }

  const cachingPatterns = Object.entries(routeRules)
    .filter(
      ([pattern, rule]) =>
        !pattern.startsWith("/_nuxt") && buildCacheControlValue(rule),
    )
    .map(([pattern]) => pattern);

  for (const [pattern, rule] of Object.entries(routeRules)) {
    if (pattern.startsWith("/_nuxt")) {
      continue;
    }
    const cacheControl = buildCacheControlValue(rule);
    if (cacheControl) {
      // The computed directive replaces a developer's own `cache-control` in
      // any letter case, as the manifest always did. Nitro's merge is
      // case-sensitive, so a `Cache-Control` key left beside the stamp would
      // be written after it and win.
      rule.headers = {
        ...withoutCacheControl(rule.headers),
        "cache-control": cacheControl,
      };
    } else if (
      disablesCaching(rule) &&
      cachingPatterns.some((caching) => reachesInto(caching, pattern))
    ) {
      // A caching rule inside the exclusion is a deliberate cached section.
      // Nitro may still apply the exclusion's stamp ahead of it (a `:param`
      // exclusion outranks a literal child), and then that section is not
      // cached; say so rather than change it silently.
      for (const inner of cachingPatterns) {
        if (
          coveredBy(routeSegments(inner), routeSegments(pattern)) &&
          nitroRank(inner, pattern) < 0
        ) {
          console.warn(
            `[nuxt] Warning: Route rule "${pattern}" turns caching off and Nitro ` +
              `applies it ahead of "${inner}", so paths under "${inner}" are not ` +
              `cached. Use a literal pattern for "${pattern}" to keep "${inner}" cached.`,
          );
        }
      }
      for (const caching of cachingPatterns) {
        if (outranksLiteral(caching, pattern)) {
          console.warn(
            `[nuxt] Warning: Route rule "${caching}" caches paths under "${pattern}", ` +
              `which turns caching off. Nitro applies a rule with a ":param" or "*" ` +
              `segment ahead of a literal one, so "${caching}" wins there and those ` +
              `pages are cached. Use a literal pattern for the caching rule, or turn ` +
              `caching off in a rule Nitro ranks higher.`,
          );
        }
      }
      // Nitro merges every matching rule, so `swr: false` under a caching rule
      // would inherit that rule's stamped directive. State the exclusion
      // explicitly, under the lowercase key the stamp uses: the merge is
      // case-sensitive, so a `Cache-Control` key would sit beside the
      // parent's `cache-control` and the parent's would be written last.
      const own = ownCacheControl(rule.headers);
      rule.headers = {
        ...withoutCacheControl(rule.headers),
        "cache-control": own ?? NO_CACHE_CONTROL,
      };
      if (own === undefined) markExclusionStamp(rule);
    } else if (
      ownCacheControl(rule.headers) !== undefined &&
      cachingPatterns.some((caching) => patternsOverlap(caching, pattern))
    ) {
      // A headers-only rule's `Cache-Control` that meets a caching rule must
      // merge under the same key as the stamps, or it is written after them
      // and wins at any depth.
      rule.headers = {
        ...withoutCacheControl(rule.headers),
        "cache-control": ownCacheControl(rule.headers)!,
      };
    }
  }
}

/**
 * Whether Nitro applies `caching` ahead of an overlapping exclusion, so the
 * exclusion's `cache-control` loses the merge and its pages are cached. A
 * caching rule inside the exclusion is a deliberate cached section and is not
 * reported.
 */
/**
 * Whether `caching` can leak its stamped directive into `exclusion`: they
 * overlap and the caching rule is not a section inside the exclusion. Only
 * such a rule makes the exclusion need its own stamp; a caching rule inside
 * it never applies to the rest of the exclusion's paths.
 */
function reachesInto(caching: string, exclusion: string): boolean {
  return (
    patternsOverlap(caching, exclusion) &&
    !coveredBy(routeSegments(caching), routeSegments(exclusion))
  );
}

function outranksLiteral(caching: string, exclusion: string): boolean {
  if (coveredBy(routeSegments(caching), routeSegments(exclusion))) {
    return false;
  }
  return nitroRank(caching, exclusion) > 0;
}

type MatchFrame = { kind: "wildcard" | "dynamic" | "static"; key: string };

/** Push order of a match category inside one radix3 route table. */
const CATEGORY_ORDER = { wildcard: 0, dynamic: 1, static: 2 } as const;

/**
 * Where a pattern sits in radix3's `toRouteMatcher` table: one `dynamic` frame
 * per `:param`/`*` segment, keyed by the literal prefix before it, then a
 * final `wildcard` (for `**`) or `static` frame.
 */
function matchFrames(pattern: string): MatchFrame[] {
  const frames: MatchFrame[] = [];
  let prefix = "";
  for (const segment of routeSegments(pattern)) {
    if (isCatchAll(segment)) {
      frames.push({ kind: "wildcard", key: prefix });
      return frames;
    }
    if (isOneSegmentWildcard(segment)) {
      frames.push({ kind: "dynamic", key: prefix });
      prefix = "";
    } else {
      prefix += `/${segment}`;
    }
  }
  frames.push({ kind: "static", key: prefix || "/" });
  return frames;
}

/**
 * Which of two patterns that match the same path Nitro applies: positive when
 * `a` wins, negative when `b` wins, 0 when the order is not decided by the
 * patterns. radix3 `matchAll` walks each table pushing wildcard matches
 * (shortest key first), then each dynamic sub-table's matches, then the static
 * match; Nitro reverses that list and `defu` keeps the first value, so the
 * match pushed last wins.
 */
function nitroRank(a: string, b: string): number {
  const left = matchFrames(a);
  const right = matchFrames(b);
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    const x = left[i];
    const y = right[i];
    if (x.kind === y.kind && x.key === y.key) continue;
    if (x.kind !== y.kind) {
      return CATEGORY_ORDER[x.kind] - CATEGORY_ORDER[y.kind];
    }
    return x.key.length - y.key.length;
  }
  return 0;
}

/**
 * Whether some path matches both Nitro route patterns, compared segment by
 * segment: a literal matches the same literal, `*` and `:param` match any one
 * segment, and a trailing `**` (or `**:name`) matches the rest of the path,
 * including nothing. Used to ask whether a caching rule reaches an exclusion.
 */
export function patternsOverlap(a: string, b: string): boolean {
  const left = routeSegments(a);
  const right = routeSegments(b);
  for (let i = 0; ; i++) {
    const x = left[i];
    const y = right[i];
    if (x === undefined || y === undefined) {
      const rest = (x === undefined ? right : left).slice(i);
      return rest.length === 0 || (rest.length === 1 && isCatchAll(rest[0]));
    }
    if (isCatchAll(x) || isCatchAll(y)) return true;
    if (!isOneSegmentWildcard(x) && !isOneSegmentWildcard(y) && x !== y) {
      return false;
    }
  }
}

/** Whether every path `inner` matches is also matched by `outer`. */
function coveredBy(inner: string[], outer: string[]): boolean {
  for (let i = 0; ; i++) {
    const x = inner[i];
    const y = outer[i];
    if (y === undefined) return x === undefined;
    if (isCatchAll(y)) return true;
    if (x === undefined || isCatchAll(x)) return false;
    if (isOneSegmentWildcard(y)) continue;
    if (isOneSegmentWildcard(x) || x !== y) return false;
  }
}

function routeSegments(pattern: string): string[] {
  return pattern.split("/").filter((segment) => segment !== "");
}

function isCatchAll(segment: string): boolean {
  return segment === "**" || segment.startsWith("**:");
}

function isOneSegmentWildcard(segment: string): boolean {
  return segment === "*" || segment.startsWith(":");
}

function ownCacheControl(
  headers: Record<string, string> | undefined,
): string | undefined {
  return Object.entries(headers ?? {}).find(
    ([key]) => key.toLowerCase() === "cache-control",
  )?.[1];
}

function withoutCacheControl(
  headers: Record<string, string> | undefined,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers ?? {}).filter(
      ([key]) => key.toLowerCase() !== "cache-control",
    ),
  );
}

function isSwrDerivedCacheBlock(
  cache: Record<string, unknown> | undefined,
): cache is Record<string, unknown> {
  return !!cache && cache.swr === true;
}

function cacheBlockToIsr(cache: Record<string, unknown>): number | boolean {
  return typeof cache.maxAge === "number" ? cache.maxAge : true;
}
