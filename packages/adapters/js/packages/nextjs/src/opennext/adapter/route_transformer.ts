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

/**
 * A `redirects()` rule. The router expands only `$N` capture references in a
 * redirect target, so the destination's `:name` params become `$N` (as the
 * native adapter's `convertRedirects` input does). A destination the router
 * cannot expand, such as one using a value captured by `has`, is sent to the
 * compute instead, where Next.js applies the redirect itself.
 */
export function transformRedirectRule(
  rule: RoutesManifestRedirect,
  computeName: string,
): RouteConfiguration {
  const statusCode = rule.statusCode ?? (rule.permanent === true ? 308 : 307);
  const targetUri = toCaptureRefTarget(rule);
  if (targetUri === undefined) {
    logger.warn(
      `[Next.js] Redirect ${rule.source} -> ${rule.destination} uses a value the router cannot substitute; ` +
        `requests matching its source and has keys go to the compute, which applies the redirect.`,
    );
    return computeHandoff(rule, computeName);
  }
  return withCondition(
    {
      source: rule.regex,
      target: { kind: "redirect", statusCode, targetUri },
    },
    buildCondition(rule.has, rule.missing),
  );
}

/**
 * The routes for a `redirects()` rule. When the destination uses a source
 * param that may be absent (`:b?`, `:path*`), the router would fill it in as
 * empty, but Next.js does something else for each shape: it drops the slash
 * before it, keeps the literal `:b` in a query, or fails with a 500. So the
 * edge redirect only matches when every param the destination uses is
 * present, and a request without one goes to the compute, where Next.js
 * handles it.
 */
export function transformRedirectRoutes(
  rule: RoutesManifestRedirect,
  computeName: string,
): RouteConfiguration[] {
  const route = transformRedirectRule(rule, computeName);
  if (route.target?.kind !== "redirect") return [route];
  const keys = redirectSourceKeys(rule.source);
  const used = new Set(
    [...rule.destination.matchAll(DESTINATION_PARAM)]
      .map((match) => keys.indexOf(match[1]) + 1)
      .filter((group) => group > 0),
  );
  const strict = requireCaptureGroups(rule.regex, [...used]);
  if (strict === rule.regex) return [route];
  if (strict === undefined) {
    logger.warn(
      `[Next.js] Redirect ${rule.source} -> ${rule.destination} uses an optional param the router cannot ` +
        `tell apart from an empty one; it is served by the compute.`,
    );
    return [computeHandoff(rule, computeName)];
  }
  return [{ ...route, source: strict }, computeHandoff(rule, computeName)];
}

function computeHandoff(
  rule: RoutesManifestRedirect,
  computeName: string,
): RouteConfiguration {
  return withCondition(
    { source: rule.regex, target: { kind: "compute", computeName } },
    presenceCondition(rule.has),
  );
}

interface RegexGroup {
  close: number;
  capturing: boolean;
  parent: RegexGroup | undefined;
}

/**
 * `regex` with the given capture groups made required: the `?` after each
 * group that holds one, which is how path-to-regexp v6 makes a token optional
 * (`(?:/([^/]+?))?`), is removed. Group numbers do not change. `undefined`
 * when a group is optional some other way (`*`, `{0,n}`), so the edge cannot
 * match only its present form.
 */
export function requireCaptureGroups(
  regex: string,
  groups: number[],
): string | undefined {
  const captures: RegexGroup[] = [];
  const stack: RegexGroup[] = [];
  let inClass = false;
  for (let i = 0; i < regex.length; i++) {
    const char = regex[i];
    if (char === "\\") {
      i++;
    } else if (inClass) {
      if (char === "]") inClass = false;
    } else if (char === "[") {
      inClass = true;
    } else if (char === "(") {
      const capturing =
        regex[i + 1] !== "?" ||
        (regex[i + 2] === "<" && regex[i + 3] !== "=" && regex[i + 3] !== "!");
      const group: RegexGroup = { close: -1, capturing, parent: stack.at(-1) };
      stack.push(group);
      if (capturing) captures.push(group);
    } else if (char === ")") {
      const group = stack.pop();
      if (group) group.close = i;
    }
  }

  const removals = new Set<number>();
  for (const index of groups) {
    for (
      let group: RegexGroup | undefined = captures[index - 1];
      group;
      group = group.parent
    ) {
      const quantifier = regex[group.close + 1];
      if (quantifier === "?" && regex[group.close + 2] !== "?") {
        removals.add(group.close + 1);
      } else if (quantifier === "*" || quantifier === "{") {
        return undefined;
      }
    }
  }
  return regex
    .split("")
    .filter((_, i) => !removals.has(i))
    .join("");
}

/**
 * The edge gate for a redirect handed to the compute: only that each `has`
 * header, query or cookie key is present. The edge compares values literally,
 * but Next.js matches them as regexes, so a value or `missing` gate could turn
 * away a request Next.js would redirect. The compute checks the full
 * condition, and a request that fails it is served as usual. A host item
 * gates nothing: every request has a host.
 */
function presenceCondition(
  has: RouteHasCondition[] = [],
): LogicStatement | undefined {
  return buildCondition(
    has
      .filter((item) => item.type !== "host")
      .map((item) => ({ type: item.type, key: item.key })),
  );
}

const PARAM_NAME_CHAR = /[A-Za-z0-9_]/;
// Named groups in a `has` value. Next.js copies every group of the match into
// the params at runtime, so any JS group name counts, not only the names it
// accepts in a destination at build time.
const HAS_NAMED_GROUP = /\(\?<([A-Za-z_$][\w$]*)>/g;
// A destination param with an optional modifier. The name is greedy, so
// `:slug` never matches inside `:slugs`; an escaped `\:` is a literal colon.
const DESTINATION_PARAM = /(?<!\\):([A-Za-z0-9_]+)([*+?])?/g;

/** Index past the `)` that closes the pattern opened at `source[start]`. */
function skipPattern(source: string, start: number): number {
  let depth = 0;
  let i = start;
  while (i < source.length) {
    const char = source[i];
    if (char === "\\") {
      i += 2;
      continue;
    }
    if (char === "(") depth++;
    if (char === ")" && --depth === 0) return i + 1;
    i++;
  }
  return i;
}

/**
 * The keys path-to-regexp v6 (the parser Next.js compiles `source` with)
 * reads from a source, in order: `:name`, with or without a `(pattern)`, and
 * an unnamed `(pattern)` numbered from 0. Key i is capture group i + 1 of the
 * rule's `regex`. A pattern body is skipped, so a `:` inside it is no key.
 */
export function redirectSourceKeys(source: string): string[] {
  return sourceTokens(source).map((token) => token.name);
}

/** Named source keys that repeat (`:path*`, `:path+`). */
export function repeatedSourceKeys(source: string): Set<string> {
  return new Set(
    sourceTokens(source)
      .filter((token) => token.repeats)
      .map((token) => token.name),
  );
}

function sourceTokens(source: string): { name: string; repeats: boolean }[] {
  const keys: { name: string; repeats: boolean }[] = [];
  let unnamed = 0;
  let i = 0;
  while (i < source.length) {
    const char = source[i];
    if (char === "\\") {
      i += 2;
    } else if (char === ":") {
      let end = i + 1;
      while (end < source.length && PARAM_NAME_CHAR.test(source[end])) end++;
      if (end === i + 1) {
        i++;
        continue;
      }
      const name = source.slice(i + 1, end);
      i = source[end] === "(" ? skipPattern(source, end) : end;
      keys.push({ name, repeats: source[i] === "*" || source[i] === "+" });
    } else if (char === "(") {
      i = skipPattern(source, i);
      keys.push({ name: String(unnamed++), repeats: false });
    } else {
      i++;
    }
  }
  return keys;
}

/**
 * Names a `has` condition lets a destination use, as Next.js collects them:
 * the key of an item without a value, named groups in a value, and `host` for
 * a host item with a value. At runtime they win over a source param of the
 * same name.
 */
export function hasParamNames(has: RouteHasCondition[] = []): Set<string> {
  const names = new Set<string>();
  for (const item of has) {
    if (!item.value && item.key) {
      names.add(item.key);
      names.add(item.key.replace(/[^A-Za-z]/g, ""));
    }
    if (item.value) {
      for (const match of item.value.matchAll(HAS_NAMED_GROUP)) {
        names.add(match[1]);
      }
      if (item.type === "host") names.add("host");
    }
  }
  return names;
}

function captureGroupCount(regex: string): number | undefined {
  try {
    return new RegExp(`${regex}|`).exec("")!.length - 1;
  } catch {
    return undefined;
  }
}

/**
 * The destination with each source param, modifier included (`:path*`,
 * `:id?`), replaced by its `$N` capture reference. `undefined` when the router
 * cannot produce the URL: the destination uses a `has` value or a param in a
 * query key, or the regex's capture groups do not line up with the source's
 * keys. A `:` that names no param (a port) stays as written.
 */
export function toCaptureRefTarget(
  rule: Pick<
    RoutesManifestRedirect,
    "source" | "destination" | "regex" | "has"
  >,
): string | undefined {
  const keys = redirectSourceKeys(rule.source);
  const fromHas = hasParamNames(rule.has);
  const destinationNames = [
    ...rule.destination.matchAll(DESTINATION_PARAM),
  ].map((match) => match[1]);
  if (destinationNames.some((name) => fromHas.has(name))) return undefined;
  if (!destinationNames.some((name) => keys.includes(name))) {
    return rule.destination;
  }
  if (captureGroupCount(rule.regex) !== keys.length) return undefined;

  const substitute = (part: string): string =>
    part
      .replace(DESTINATION_PARAM, (whole, name: string) => {
        const index = keys.indexOf(name);
        return index === -1 ? whole : `$${index + 1}`;
      })
      .replaceAll("\\:", ":");

  // Split as Next.js does (a URL parse): path, then query, then hash. A
  // trailing `?` (`/f/:id?`) is an empty query, so it is dropped.
  const hashAt = rule.destination.indexOf("#");
  const beforeHash =
    hashAt === -1 ? rule.destination : rule.destination.slice(0, hashAt);
  const hash = hashAt === -1 ? "" : rule.destination.slice(hashAt);
  const queryAt = beforeHash.indexOf("?");
  const pathPart = queryAt === -1 ? beforeHash : beforeHash.slice(0, queryAt);
  const query = queryAt === -1 ? "" : beforeHash.slice(queryAt + 1);
  // Next.js fills params into query values only; a param in a key comes out
  // mangled (`/products/:b?/:a` makes the key `/:a`), so leave it to Next.js.
  const paramInQueryKey = query
    .split("&")
    .some((pair) =>
      [...pair.split("=", 1)[0].matchAll(DESTINATION_PARAM)].some((match) =>
        keys.includes(match[1]),
      ),
    );
  if (paramInQueryKey) return undefined;
  // Next.js fills a repeated param (`:path*`) in as its segments joined by the
  // character before it, encodes it in a query, and fails without a `/` or
  // `.` before it. The capture is the raw `a/b`, which only matches Next.js in
  // the path right after a `/`, with the param's `*` or `+` kept.
  const repeated = repeatedSourceKeys(rule.source);
  const repeatedOutsidePath = [query, hash].some((part) =>
    [...part.matchAll(DESTINATION_PARAM)].some((match) =>
      repeated.has(match[1]),
    ),
  );
  const repeatedMisplaced = [...pathPart.matchAll(DESTINATION_PARAM)].some(
    (match) =>
      repeated.has(match[1]) &&
      (pathPart[match.index - 1] !== "/" ||
        (match[2] !== "*" && match[2] !== "+")),
  );
  if (repeatedOutsidePath || repeatedMisplaced) return undefined;
  return (
    substitute(pathPart) +
    (query ? `?${substitute(query)}` : "") +
    substitute(hash)
  );
}

/**
 * A conditioned route gets no fallback: when its condition fails the request
 * must fall through to the routes below, and a fallback would catch it
 * instead. An unconditioned route keeps the static fallback.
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

const ARTIFACT_ROUTE_CHUNK_SIZE = 200;
const ARTIFACT_ROUTE_MAX_PATTERN_CHARS = 4000;

/**
 * A prerendered page is a file whose name differs from its URL (`/secret` is
 * `secret.html`). The static catch-all would serve that file at its own URL,
 * where a middleware matcher written for `/secret` does not match. Next has no
 * such URL, so send each one to the compute, which answers as Next does.
 */
export function prerenderArtifactDenyRoutes(
  destFilenames: Iterable<string>,
  basePath: string,
  computeName: string,
): RouteConfiguration[] {
  const routes: RouteConfiguration[] = [];
  let chunk: string[] = [];
  let chunkChars = 0;
  const flush = () => {
    if (chunk.length === 0) {
      return;
    }
    routes.push({
      source: prependBasePath(basePath, `^/(?:${chunk.join("|")})/?$`),
      target: { kind: "compute", computeName },
    });
    chunk = [];
    chunkChars = 0;
  };
  for (const filename of Array.from(new Set(destFilenames)).sort()) {
    const escaped = filename.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (
      chunk.length >= ARTIFACT_ROUTE_CHUNK_SIZE ||
      chunkChars + escaped.length + 1 > ARTIFACT_ROUTE_MAX_PATTERN_CHARS
    ) {
      flush();
    }
    chunk.push(escaped);
    chunkChars += escaped.length + 1;
  }
  flush();
  return routes;
}
