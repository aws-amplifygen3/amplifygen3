import { assertValidRegex } from "@aws-amplifygen3/deployment-manifest/regex";
import type { RouteConfiguration } from "@aws-amplifygen3/deployment-manifest";

import type { NormalizedServer } from "../types.js";
import { normalizePrefix, RoutePrefixError } from "./prefix.js";

export { RoutePrefixError } from "./prefix.js";

const ROOT_PREFIX = "/";
const STATIC_CATCH_ALL_SOURCE = "^/.*$";
/**
 * A manifest with any route loses the platform's zero-route default caching:
 * a response served without an explicit cacheControl gets `no-cache`. Browser
 * revalidation with an hour at the edge is the safe general-purpose value for
 * static files this adapter cannot classify further.
 */
const STATIC_CACHE_CONTROL = "public, max-age=0, s-maxage=3600";
const REGEX_METACHARACTERS = /[.*+?^${}()|[\]\\]/g;

/**
 * A declared route prefix that the compute routes place ahead of the static
 * catch-all. Because matching is first-match-wins, every entry here takes
 * precedence over static assets at or beneath `prefix`. `assertStaticNotShadowed`
 * consumes this list to reject without re-deriving prefix semantics.
 */
export interface StaticShadowingPrefix {
  declaredPrefix: string;
  prefix: string;
  source: string;
  shadowsEntireStaticTree: boolean;
}

function escapeRegex(literal: string): string {
  return literal.replace(REGEX_METACHARACTERS, "\\$&");
}

function isAncestorPrefix(candidate: string, descendant: string): boolean {
  if (candidate === descendant) {
    return false;
  }
  if (candidate === ROOT_PREFIX) {
    return true;
  }
  return descendant.startsWith(`${candidate}/`);
}

function prefixToSource(prefix: string): string {
  if (prefix === ROOT_PREFIX) {
    return STATIC_CATCH_ALL_SOURCE;
  }
  return `^${escapeRegex(prefix)}(?:/.*)?$`;
}

interface NormalizedPrefix {
  declaredPrefix: string;
  prefix: string;
}

/**
 * How a root route (`"/"`) relates to the other declared prefixes.
 *
 * In a contiguous route list the root swallows everything, so declaring it
 * alongside a prefix is a mistake. A caller that places its own static plan
 * between them (prefix routes ahead of it, the root route behind it) composes
 * the two meaningfully: the prefixes beat static files, and the root catches
 * what no static file answers. Nested non-root prefixes (`/api` and
 * `/api/v2`) stay conflicts either way, because nothing is ever evaluated
 * between them.
 */
export interface PrefixCompositionOptions {
  rootComposesWithPrefixes?: boolean;
}

function assertNoPrefixConflicts(
  computeName: string,
  entries: readonly NormalizedPrefix[],
  options: PrefixCompositionOptions,
): void {
  const composes = (ancestor: string): boolean =>
    options.rootComposesWithPrefixes === true && ancestor === ROOT_PREFIX;
  for (const [index, left] of entries.entries()) {
    for (const right of entries.slice(index + 1)) {
      if (left.prefix === right.prefix) {
        throw new RoutePrefixError(
          `Server "${computeName}": route prefixes "${left.declaredPrefix}" and "${right.declaredPrefix}" both resolve to "${left.prefix}". Declare each prefix once.`,
        );
      }

      if (
        isAncestorPrefix(left.prefix, right.prefix) &&
        !composes(left.prefix)
      ) {
        throw new RoutePrefixError(
          `Server "${computeName}": route prefix "${left.declaredPrefix}" already matches every path beneath it, so nested prefix "${right.declaredPrefix}" is unreachable. Remove one of them.`,
        );
      }

      if (
        isAncestorPrefix(right.prefix, left.prefix) &&
        !composes(right.prefix)
      ) {
        throw new RoutePrefixError(
          `Server "${computeName}": route prefix "${right.declaredPrefix}" already matches every path beneath it, so nested prefix "${left.declaredPrefix}" is unreachable. Remove one of them.`,
        );
      }
    }
  }
}

/**
 * Machine-readable view of the prefixes that take precedence over static
 * assets. Validation and conflict detection are identical to
 * `buildStaticWithApiRoutes`, so a caller that only needs to warn does not
 * have to build routes first.
 */
export function listStaticShadowingPrefixes(
  server: NormalizedServer,
  options: PrefixCompositionOptions = {},
): StaticShadowingPrefix[] {
  const normalized = server.routePrefixes.map((declaredPrefix) => ({
    declaredPrefix,
    prefix: normalizePrefix(server.computeName, declaredPrefix),
  }));

  assertNoPrefixConflicts(server.computeName, normalized, options);

  return normalized.map(({ declaredPrefix, prefix }) => ({
    declaredPrefix,
    prefix,
    source: prefixToSource(prefix),
    shadowsEntireStaticTree: prefix === ROOT_PREFIX,
  }));
}

/**
 * Compute routes for one API server's declared prefixes, in declaration order.
 *
 * No static fallback is appended, so this is the half a caller uses when it owns
 * its own static route: the returned routes must be inserted ahead of it,
 * because route matching is first-match-wins, both in hosting and in the local
 * emulator.
 * The request path is never rewritten — the customer server receives
 * `/api/users` exactly as the client sent it.
 */
export function buildApiPrefixRoutes(
  server: NormalizedServer,
  options: PrefixCompositionOptions = {},
): RouteConfiguration[] {
  const routes: RouteConfiguration[] = listStaticShadowingPrefixes(
    server,
    options,
  ).map(({ source }) => ({
    source,
    target: { kind: "compute", computeName: server.computeName },
    fallback: { kind: "compute", computeName: server.computeName },
  }));

  for (const route of routes) {
    assertValidRegex(route.source);
  }

  return routes;
}

/**
 * Compose the routes for a static site that is fronted by one API server.
 *
 * The prefix routes come from `buildApiPrefixRoutes`, so a caller that composes
 * its own static route and a caller that wants the whole set share one
 * definition of prefix semantics and ordering.
 */
export function buildStaticWithApiRoutes(
  server: NormalizedServer,
  staticAssetsDir: string,
): RouteConfiguration[] {
  if (staticAssetsDir.trim().length === 0) {
    throw new RoutePrefixError(
      `Server "${server.computeName}": staticAssetsDir must name the static output directory; "" is the platform's no-static-assets sentinel and cannot back a static route.`,
    );
  }

  const routes = buildApiPrefixRoutes(server);

  routes.push({
    source: STATIC_CATCH_ALL_SOURCE,
    target: { kind: "static", cacheControl: STATIC_CACHE_CONTROL },
    fallback: { kind: "static" },
  });

  assertValidRegex(STATIC_CATCH_ALL_SOURCE);

  return routes;
}
