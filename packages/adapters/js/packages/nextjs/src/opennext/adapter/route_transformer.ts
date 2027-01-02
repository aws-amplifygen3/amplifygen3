import { assertValidRegex } from "@aws-amplifygen3/deployment-manifest/regex";
import { validateHeaderName, validateHeaderValue } from "node:http";
import type {
  LogicStatement,
  MatcherCondition,
  MatcherStatement,
  MiddlewareSection,
  RouteCondition,
  RouteConfiguration,
} from "@aws-amplifygen3/deployment-manifest";
import logger from "@opennextjs/aws/logger.js";
import { pathToRegexp } from "path-to-regexp";
import { readMiddlewareManifest } from "./build_analyzer.js";
import { MIDDLEWARE_COMPUTE_NAME, NEXT_DATA_PATTERN } from "./types.js";
import { replaceAnyCharClass } from "../../route-regex.js";
import {
  type LocalizeMatcherOptions,
  localizeMiddlewareMatcherRegex,
  localizeOptionsFor,
  pickMiddlewareNextConfig,
  unlocalizedMatcherMessage,
} from "../../runtime/i18n-middleware.js";
import {
  COOKIE_HEADER_KEY,
  anchorHeaderName,
  anchorHostValue,
  anchorKey,
  anchorValue,
  assignOnce,
  hasCookiePattern,
  missingCookiePattern,
  presenceOr,
} from "../../condition-patterns.js";
import type {
  RouteHasCondition,
  RoutesManifestRewrite,
  RoutesManifestRedirect,
  RoutesManifestHeader,
  RoutesManifestHeaderEntry,
  MiddlewareManifest,
} from "./types.js";

const VALID_DIRECTIVES =
  /^(public|private|no-cache|no-store|must-revalidate|immutable|max-age=\d+|s-maxage=\d+|stale-while-revalidate=\d+)$/;

export function validateCacheControl(value: string, routeSource: string): void {
  if (!value || !value.trim()) {
    throw new Error(`Empty cache-control value for route "${routeSource}"`);
  }
  const directives = value.split(",").map((d) => d.trim());
  for (const directive of directives) {
    if (!VALID_DIRECTIVES.test(directive)) {
      throw new Error(
        `Invalid cache-control directive "${directive}" in value "${value}" for route "${routeSource}"`,
      );
    }
  }
}

/**
 * Validates that a regex pattern compiles with Rust's fancy-regex engine,
 * the same engine used by the Amplify data-plane at runtime.
 *
 * This uses a WASM build of the fancy-regex crate to perform real compilation
 * at build time, catching incompatible patterns before deployment rather than
 * at request time.
 *
 * @see https://docs.rs/fancy-regex/latest/fancy_regex/struct.Regex.html
 */
export function toFancyRegex(jsRegex: string): string {
  assertValidRegex(jsRegex);
  return jsRegex;
}

export function transformConditionEntries(
  conditions: RouteHasCondition[],
  options: { negated: boolean } = { negated: false },
): MatcherCondition[] {
  return conditions.map((condition) =>
    transformConditions([condition], options),
  );
}

export function transformConditions(
  conditions: RouteHasCondition[],
  options: { negated: boolean } = { negated: false },
): MatcherCondition {
  const headers: Record<string, string> = {};
  const query: Record<string, string> = {};

  for (const condition of conditions) {
    switch (condition.type) {
      case "header":
        assignOnce(
          headers,
          anchorHeaderName(condition.key),
          anchorValue(presenceOr(condition.value, ".+")),
        );
        break;
      case "query":
        assignOnce(
          query,
          anchorKey(condition.key),
          anchorValue(presenceOr(condition.value, ".+")),
        );
        break;
      case "cookie":
        assignOnce(
          headers,
          COOKIE_HEADER_KEY,
          options.negated
            ? missingCookiePattern(condition.key, condition.value)
            : hasCookiePattern(condition.key, condition.value),
        );
        break;
      case "host":
        assignOnce(
          headers,
          anchorHeaderName("host"),
          anchorHostValue(presenceOr(condition.value, ".+"), options.negated),
        );
        break;
    }
  }

  for (const pattern of Object.values(headers).concat(Object.values(query))) {
    toFancyRegex(pattern);
  }

  const result: MatcherCondition = {};
  if (Object.keys(headers).length > 0) result.headers = headers;
  if (Object.keys(query).length > 0) result.query = query;
  return result;
}

export function transformMiddlewareMatchers(
  manifest: MiddlewareManifest,
  locales: readonly string[] = [],
  options: LocalizeMatcherOptions = {},
): MatcherStatement[] {
  const statements: MatcherStatement[] = [];

  for (const key of manifest.sortedMiddleware) {
    const entry = manifest.middleware[key];
    if (!entry) continue;

    for (const matcher of entry.matchers) {
      const statement: MatcherStatement = {
        source: toFancyRegex(
          localizeMiddlewareMatcherRegex(matcher.regexp, locales, options),
        ),
      };

      if (matcher.has && matcher.has.length > 0) {
        statement.has = transformConditionEntries(matcher.has);
      }
      if (matcher.missing && matcher.missing.length > 0) {
        statement.missing = transformConditionEntries(matcher.missing, {
          negated: true,
        });
      }

      statements.push(statement);
    }
  }

  return statements;
}

export function generateMiddlewareSection(
  appBuildOutputPath: string,
  config?: unknown,
): MiddlewareSection | undefined {
  const manifest = readMiddlewareManifest(appBuildOutputPath);
  if (!manifest) return undefined;

  const nextConfig = pickMiddlewareNextConfig(config);
  const matcher = transformMiddlewareMatchers(
    manifest,
    nextConfig?.i18n?.locales ?? [],
    {
      ...localizeOptionsFor(nextConfig),
      onUnrecognized: (regexSource) => {
        logger.warn(unlocalizedMatcherMessage(regexSource));
      },
    },
  );
  if (matcher.length === 0) return undefined;

  // Always append _next/data matcher per Amplify Middleware-Adapter API spec.
  // A redundant matcher is harmless (first match wins), while missing it when
  // a negative lookahead excludes _next/data is a correctness issue.
  matcher.push({ source: toFancyRegex(NEXT_DATA_PATTERN) });

  return {
    preCache: {
      computeName: MIDDLEWARE_COMPUTE_NAME,
      includeBody: true,
      matcher: matcher as [MatcherStatement, ...MatcherStatement[]],
    },
  };
}

export function mapCondition(
  condition: RouteHasCondition,
  isMissing: boolean,
): RouteCondition | undefined {
  // Base mapping shared by both isMissing and non-missing paths.
  // Each type maps to its operationType, key, and a default value used for
  // the "missing" case (where condition.value is ignored).
  const baseMap: Record<
    string,
    {
      operationType: RouteCondition["operationType"];
      key: string;
      value: string;
    }
  > = {
    header: { operationType: "Header", key: condition.key, value: "" },
    query: { operationType: "Query", key: condition.key, value: "" },
    cookie: { operationType: "Header", key: "cookie", value: condition.key },
    host: { operationType: "Header", key: "host", value: "" },
  };

  const base = baseMap[condition.type];
  if (!base) {
    logger.warn(`Unrecognized condition type: ${(condition as any).type}`);
    return undefined;
  }

  if (isMissing) {
    // Known limitation: For cookies, this checks whether the entire Cookie
    // header is absent, NOT whether the specific cookie (e.g. "session") is
    // missing. A request with Cookie: "other=value" (no "session" cookie)
    // would incorrectly fail the Missing check because the Cookie header is
    // present. A NotContains operation on the Cookie header would be more
    // accurate, but RouteCondition does not currently support it.
    //
    // For a header, query or host, `missing` with a value means "absent or a
    // different value", which is NotEq that value.
    if (condition.type !== "cookie" && condition.value !== undefined) {
      return { ...base, value: condition.value, operation: "NotEq" };
    }
    return { ...base, operation: "Missing" };
  }

  // Non-missing: determine operation and value based on type + whether
  // condition.value is provided.
  switch (condition.type) {
    case "header":
    case "query":
      // `has` without a value means "is present", which is Contains "".
      // NotEq "" also matched a request where the header/param is absent.
      return condition.value !== undefined
        ? { ...base, value: condition.value, operation: "Eq" }
        : { ...base, value: "", operation: "Contains" };
    case "cookie":
      // Known limitation: Cookie matching uses a simple "Contains" check on
      // the raw Cookie header. This can produce false positives — e.g. a
      // condition for cookie "id" with value "1" would match a Cookie header
      // containing "userid=1" or "id=10". Proper cookie parsing would require
      // splitting on "; " and matching individual name=value pairs, which
      // RouteCondition does not support.
      return condition.value !== undefined
        ? {
            ...base,
            value: `${condition.key}=${condition.value}`,
            operation: "Contains",
          }
        : { ...base, value: condition.key, operation: "Contains" };
    case "host":
      // Same as header — see comment above.
      return condition.value !== undefined
        ? { ...base, value: condition.value, operation: "Eq" }
        : { ...base, value: "", operation: "Contains" };
    default:
      return undefined;
  }
}

export function buildCondition(
  has?: RouteHasCondition[],
  missing?: RouteHasCondition[],
): LogicStatement | undefined {
  const conditions: RouteCondition[] = [];

  if (has) {
    for (const c of has) {
      const mapped = mapCondition(c, false);
      if (mapped) conditions.push(mapped);
    }
  }

  if (missing) {
    for (const c of missing) {
      const mapped = mapCondition(c, true);
      if (mapped) conditions.push(mapped);
    }
  }

  if (conditions.length === 0) return undefined;
  if (conditions.length === 1) return conditions[0];
  return { and: conditions };
}

export function transformRewriteRule(
  rule: RoutesManifestRewrite,
  computeName: string,
): RouteConfiguration {
  return withCondition(
    { source: rule.regex, target: { kind: "compute", computeName } },
    buildCondition(rule.has, rule.missing),
  );
}

/**
 * A headers() rule with any `has`/`missing` condition is skipped: route
 * conditions do not reach the router yet, so the rule would apply its headers
 * to every request.
 */
export function isConditionalHeaderRule(rule: RoutesManifestHeader): boolean {
  const hasConditions = rule.has ?? [];
  const missingConditions = rule.missing ?? [];
  return hasConditions.length > 0 || missingConditions.length > 0;
}

export function flattenHeaders(
  entries: RoutesManifestHeaderEntry[],
  source: string,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const entry of entries) {
    try {
      validateHeaderName(entry.key);
      validateHeaderValue(entry.key, entry.value);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(
        `[Next.js] Invalid header "${entry.key}" in headers() rule (source: ${source}): ${reason}`,
      );
    }
    result[entry.key.toLowerCase()] = entry.value;
  }
  return result;
}

export function transformHeaderRule(
  rule: RoutesManifestHeader,
): RouteConfiguration {
  const route: RouteConfiguration = {
    source: toFancyRegex(rule.regex),
    target: { kind: "headers" },
    headers: flattenHeaders(rule.headers, rule.source),
  };
  const condition = buildCondition(rule.has, rule.missing);
  if (condition !== undefined) {
    route.condition = condition;
  }
  return route;
}

export function transformRedirectRule(
  rule: RoutesManifestRedirect,
): RouteConfiguration {
  const statusCode = rule.statusCode ?? (rule.permanent === true ? 308 : 307);
  return withCondition(
    {
      source: rule.regex,
      target: { kind: "redirect", statusCode, targetUri: rule.destination },
    },
    buildCondition(rule.has, rule.missing),
  );
}

/**
 * A conditioned route gets no fallback, so it serves only its own target; when
 * its condition fails the route is skipped and the routes below answer. An
 * unconditioned route keeps the static fallback.
 */
function withCondition(
  route: RouteConfiguration,
  condition: LogicStatement | undefined,
): RouteConfiguration {
  if (condition) {
    route.condition = condition;
  } else {
    route.fallback = { kind: "static" };
  }
  return route;
}

/** Adjusts the regex source to enforce or strip a trailing slash. */
export function toTrailingSlashRegex(
  baseRegexSource: string,
  trailingSlash: boolean,
): string {
  if (trailingSlash) {
    return baseRegexSource.replace(/\$\/?$/, "") + "\\/$";
  }
  return baseRegexSource;
}

/** Prepend basePath to a regex source that starts with `^`. */
export function prependBasePath(basePath: string, regexSource: string): string {
  return `^${basePath}${regexSource.slice(1)}`;
}

export function createSlashRedirect(
  routePath: string,
  basePath: string,
  trailingSlash: boolean,
): RouteConfiguration {
  if (trailingSlash) {
    // The root has no unslashed form: "/" is already slashed. Only a basePath
    // root has one (/docs -> /docs/). Without this, "/" matched its own
    // redirect and was sent to "//".
    if (routePath === "/") {
      return {
        source: `^${basePath}$`,
        target: {
          kind: "redirect",
          statusCode: 308,
          targetUri: `${basePath}/`,
        },
        fallback: { kind: "static" },
      };
    }
    // Match path WITHOUT trailing slash, redirect to path WITH trailing slash.
    // path-to-regexp ends the regex with an optional slash, "(?:\/$)?$"; strip
    // it so /about/ does not match too and redirect to itself (as the native
    // adapter's createSlashRedirect does).
    const baseRegex = toRegex(routePath);
    const optionalSlashSuffix = "(?:\\/$)?$";
    const withoutSlash = baseRegex.endsWith(optionalSlashSuffix)
      ? baseRegex.slice(0, -optionalSlashSuffix.length) + "$"
      : baseRegex;
    return {
      source: prependBasePath(basePath, withoutSlash),
      target: {
        kind: "redirect",
        statusCode: 308,
        targetUri: `${basePath}${routePath}/`,
      },
      fallback: { kind: "static" },
    };
  } else {
    // Match path WITH exactly one trailing slash, redirect to path WITHOUT trailing slash.
    // We take the base route regex and replace the optional trailing slash group
    // (?:\/$)?$ with a mandatory single slash \/$, because passing routePath + "/"
    // to toRegex causes pathToRegexp to add its own optional trailing slash on top,
    // which would also match double-slash paths like /about//.
    const baseRegex = toRegex(routePath);
    const optionalSlashSuffix = "(?:\\/$)?$";
    const exactSlashRegex = baseRegex.endsWith(optionalSlashSuffix)
      ? baseRegex.slice(0, -optionalSlashSuffix.length) + "\\/$"
      : baseRegex.replace(/\$$/, "") + "\\/$";
    return {
      source: prependBasePath(basePath, exactSlashRegex),
      target: {
        kind: "redirect",
        statusCode: 308,
        targetUri: `${basePath}${routePath}`,
      },
      fallback: { kind: "static" },
    };
  }
}

/**
 * Source regex for a prerendered page's own URL. The root page has exactly one
 * URL: `/`, or the basePath itself (`/docs`, or `/docs/` with trailingSlash).
 * The generic form would require `/docs/` or `//` there and never match.
 */
export function prerenderPageSource(
  routePath: string,
  basePath: string,
  trailingSlash: boolean,
): string {
  if (routePath === "/") {
    return basePath && !trailingSlash ? `^${basePath}$` : `^${basePath}\\/$`;
  }
  return prependBasePath(
    basePath,
    toTrailingSlashRegex(toRegex(routePath), trailingSlash),
  );
}

export function buildComputeRoute(
  routePath: string,
  basePath: string,
  trailingSlash: boolean,
  computeName: string,
): RouteConfiguration {
  const baseRegex = toRegex(routePath);
  return {
    source: prependBasePath(
      basePath,
      toTrailingSlashRegex(baseRegex, trailingSlash),
    ),
    target: { kind: "compute", computeName },
    fallback: { kind: "static" },
  };
}

export function toRegex(routePath: string): string {
  const converted = routePath
    .replace(/\[\[\.\.\.(\w+)\]\]/g, "{*$1}")
    .replace(/\[\.\.\.(\w+)\]/g, "*$1")
    .replace(/\[(\w+)\]/g, ":$1");
  return toFancyRegex(
    replaceAnyCharClass(pathToRegexp(converted).regexp.source),
  );
}

/**
 * A prerendered page is a file whose name differs from its URL (`/secret` is
 * `secret.html`). The static catch-all would serve that file at its own URL,
 * where a middleware matcher written for `/secret` does not match. Next has no
 * such URL, so send it to the compute, which answers as Next does.
 *
 * One rule keyed on the files' extensions, for the caller to place just before
 * the catch-all, not one alternative per file: per-file lists grow the routes
 * with every page, and a list long enough to be useful does not compile under
 * the edge's regex size limit, so the deployment is rejected.
 */
export function prerenderArtifactDenyRoutes(
  destFilenames: Iterable<string>,
  basePath: string,
  computeName: string,
): RouteConfiguration[] {
  const extensions = new Set<string>();
  for (const filename of destFilenames) {
    extensions.add(filename.slice(filename.lastIndexOf(".") + 1));
  }
  const sorted = Array.from(extensions)
    .sort()
    .map((ext) => ext.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (sorted.length === 0) {
    return [];
  }
  return [
    {
      source: prependBasePath(
        basePath,
        `^/(?!_next/).+\\.(?:${sorted.join("|")})/?$`,
      ),
      target: { kind: "compute", computeName },
    },
  ];
}
