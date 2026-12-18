export interface MiddlewareNextConfig {
  basePath?: string;
  trailingSlash?: boolean;
  i18n?: {
    locales: string[];
    defaultLocale: string;
    domains?: unknown[];
  };
}

const DATA_PREFIX_GROUP = "(?:\\/(_next\\/data\\/[^/]{1,}))";

const DATA_INDEX_ALTERNATIVE = "(?:\\/index(?=\\.json))?";

const NEXT_DATA_PREFIX = `${DATA_PREFIX_GROUP}?`;

const NEXT_DATA_PREFIX_WITH_INDEX = `(?:${DATA_PREFIX_GROUP}${DATA_INDEX_ALTERNATIVE})?`;

const LOCALE_SEGMENT_PATTERN = "(?:\\/((?!_next\\/)[^/.]{1,}))";

function escapeLiteral(char: string): string {
  return /[A-Za-z0-9_-]/.test(char) ? char : `\\${char}`;
}

function caseInsensitiveLiteral(locale: string): string {
  return Array.from(locale)
    .map((char) => {
      const lower = char.toLowerCase();
      const upper = char.toUpperCase();
      if (lower === upper) {
        return escapeLiteral(char);
      }
      return `[${lower}${upper}]`;
    })
    .join("");
}

function localeAlternation(locales: readonly string[]): string {
  const unique = Array.from(new Set(locales.map((l) => l.toLowerCase())));
  unique.sort((a, b) => b.length - a.length || a.localeCompare(b));
  return unique.map(caseInsensitiveLiteral).join("|");
}

export interface LocalizeMatcherOptions {
  defaultLocale?: string;
  domainDefaultLocales?: readonly string[];
  basePath?: string;
  onUnrecognized?: (regexSource: string) => void;
}

export function localizeOptionsFor(
  nextConfig: MiddlewareNextConfig | undefined,
): LocalizeMatcherOptions {
  const i18n = nextConfig?.i18n;
  if (i18n === undefined) {
    return {};
  }
  const domainDefaultLocales = (i18n.domains ?? []).flatMap((domain) => {
    const defaultLocale = (domain as { defaultLocale?: unknown } | null)
      ?.defaultLocale;
    return typeof defaultLocale === "string" ? [defaultLocale] : [];
  });
  return {
    defaultLocale: i18n.defaultLocale,
    domainDefaultLocales,
    ...(nextConfig?.basePath !== undefined
      ? { basePath: nextConfig.basePath }
      : {}),
  };
}

export function unlocalizedMatcherMessage(regexSource: string): string {
  return `Middleware matcher '${regexSource}' on an app with i18n could not be localized exactly, so middleware matches every request path for it and can run on more requests than Next.js runs it.`;
}

const INTERNAL_NEXT_GUARD = "(?!\\/_next\\/)";

const RELAXED_BODY_MARKER = `(?:${INTERNAL_NEXT_GUARD}`;

const ALLOW_ONLY_NEXT_DATA_UNDER_NEXT = "(?!\\/_next\\/(?!data\\/))";

const MATCH_ANY_PATH = `^${ALLOW_ONLY_NEXT_DATA_UNDER_NEXT}[\\s\\S]*$`;

const MATCHES_EVERY_PATH = new Set([
  ".*",
  "^.*$",
  "^/.*$",
  "^\\/.*$",
  "^[\\s\\S]*$",
]);

const ROOT_BODY_HEAD = String.raw`(?:\/(|\.json|\/?index|\/?index\.json`;

const ROOT_BODY_RSC = String.raw`|\/?index(?:\.rsc|\.segments\/.+\.segment\.rsc)`;

const ROOT_BODY_TAIL = String.raw`))?[\/#\?]?$`;

const ROOT_LOCALE_FALSE_BODIES = new Set([
  `${ROOT_BODY_HEAD}${ROOT_BODY_TAIL}`,
  `${ROOT_BODY_HEAD}${ROOT_BODY_RSC}${ROOT_BODY_TAIL}`,
]);

const MULTI_SEGMENT_PARAM = String.raw`(?:[^\/#\?]+?)(?:\/(?:[^\/#\?]+?))*`;

const SINGLE_SEGMENT_PARAM = /^\[\^((?:[^\]\\]|\\.)*)\](?:\+\??|\{1,\}\??)$/;

const CATCH_ALL_WITH_EXCLUSION = /^(?:\(\?!(?:[^()\\]|\\.)*\))*\.[*+]$/;

const STATIC_ALTERNATION = /^[A-Za-z0-9_-]+(?:\|[A-Za-z0-9_-]+)*$/;

const LITERAL_SEGMENT = /^\\\/((?:[A-Za-z0-9_-]|\\[^A-Za-z0-9/])+)/;

const OPTIONAL_LITERAL_SEGMENT =
  /^\(\?:\\\/((?:[A-Za-z0-9_-]|\\[^A-Za-z0-9/])+)\)\?/;

function isLiteralBasePath(source: string): boolean {
  return !source.replace(/\\./g, "").includes("(");
}

function unescapeLiteral(source: string): string {
  return source.replace(/\\(.)/g, "$1");
}

function findClosingParen(source: string, openIndex: number): number {
  let depth = 0;
  let inClass = false;
  for (let i = openIndex; i < source.length; i++) {
    const char = source[i];
    if (char === "\\") {
      i++;
    } else if (inClass) {
      if (char === "]") {
        inClass = false;
      }
    } else if (char === "[") {
      inClass = true;
    } else if (char === "(") {
      depth++;
    } else if (char === ")") {
      depth--;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}

const SEGMENT_START = /^(?:\\\/|\(\\\.|\[\\\/#\\\?\]|\$|\(\|\\\.json\|)/;

function startsAtSegmentBoundary(rest: string): boolean {
  let remaining = rest;
  while (remaining !== "" && !SEGMENT_START.test(remaining)) {
    if (!remaining.startsWith("(?:\\/")) {
      return false;
    }
    const close = findClosingParen(remaining, 0);
    if (close === -1) {
      return false;
    }
    const modifier = remaining[close + 1];
    if (modifier !== "?" && modifier !== "*") {
      return true;
    }
    remaining = remaining.slice(close + 2);
  }
  return true;
}

const SUFFIX_ONLY_REST = /^(?:\(\\\.[^()]*\)\?)?\[\\\/#\\\?\]\?\$$/;

function startsWithRequiredLiteralOtherThan(
  source: string,
  candidates: readonly string[],
): boolean {
  if (SUFFIX_ONLY_REST.test(source)) {
    return true;
  }
  const literal = LITERAL_SEGMENT.exec(source);
  if (literal === null) {
    return false;
  }
  if (!startsAtSegmentBoundary(source.slice(literal[0].length))) {
    return false;
  }
  const text = unescapeLiteral(literal[1]).toLowerCase();
  return !candidates.some((c) => c.toLowerCase() === text);
}

function isLocaleCandidate(
  literal: string,
  candidates: readonly string[],
): boolean {
  return candidates.some((c) => c.toLowerCase() === literal.toLowerCase());
}

function relaxOptionalLiteral(
  body: string,
  optionalLiteral: RegExpExecArray,
  candidates: readonly string[],
): string | null {
  const absorbsInjectedLocale = isLocaleCandidate(
    unescapeLiteral(optionalLiteral[1]),
    candidates,
  );
  return absorbsInjectedLocale &&
    startsWithRequiredLiteralOtherThan(
      body.slice(optionalLiteral[0].length),
      candidates,
    )
    ? body
    : null;
}

function relaxLiteral(
  body: string,
  literal: RegExpExecArray,
  candidates: readonly string[],
): string | null {
  const afterLiteral = body.slice(literal[0].length);
  if (!startsAtSegmentBoundary(afterLiteral)) {
    return null;
  }
  if (!isLocaleCandidate(unescapeLiteral(literal[1]), candidates)) {
    return body;
  }
  if (afterLiteral.startsWith("(?:\\/")) {
    return null;
  }
  return `(?:${literal[0]})?${afterLiteral}`;
}

function relaxGroup(
  body: string,
  candidates: readonly string[],
): string | null {
  if (!body.startsWith("(?:\\/(")) {
    return null;
  }
  const innerStart = "(?:\\/(".length;
  const innerEnd = findClosingParen(body, innerStart - 1);
  if (innerEnd === -1 || body[innerEnd + 1] !== ")") {
    return null;
  }
  const modifier = body[innerEnd + 2];
  if (modifier === "*" || modifier === "+") {
    return null;
  }
  const isOptional = modifier === "?";
  const tokenEnd = innerEnd + (isOptional ? 3 : 2);
  const token = body.slice(0, tokenEnd);
  const rest = body.slice(tokenEnd);
  const inner = body.slice(innerStart, innerEnd);

  if (!startsAtSegmentBoundary(rest)) {
    return null;
  }

  if (CATCH_ALL_WITH_EXCLUSION.test(inner)) {
    return `${RELAXED_BODY_MARKER}(?:\\/.*)?|${token})${rest}`;
  }

  const singleSegment = SINGLE_SEGMENT_PARAM.exec(inner);
  const isSegmentParam =
    inner === MULTI_SEGMENT_PARAM ||
    (singleSegment !== null && singleSegment[1].includes("/"));
  const isStaticAlternation = STATIC_ALTERNATION.test(inner);
  const matchesDefaultLocale =
    isStaticAlternation &&
    inner.split("|").some((literal) => isLocaleCandidate(literal, candidates));
  const isOtherStaticAlternation = isStaticAlternation && !matchesDefaultLocale;
  if (!isSegmentParam && !isStaticAlternation) {
    return null;
  }
  if (isOptional) {
    return startsWithRequiredLiteralOtherThan(rest, candidates) ? body : null;
  }
  return isOtherStaticAlternation ? body : `${token}?${rest}`;
}

function relaxLocaleFalseBody(
  body: string,
  candidates: readonly string[],
): string | null {
  if (
    body.startsWith(RELAXED_BODY_MARKER) ||
    ROOT_LOCALE_FALSE_BODIES.has(body)
  ) {
    return body;
  }
  const optionalLiteral = OPTIONAL_LITERAL_SEGMENT.exec(body);
  if (optionalLiteral !== null) {
    return relaxOptionalLiteral(body, optionalLiteral, candidates);
  }
  const literal = LITERAL_SEGMENT.exec(body);
  if (literal !== null) {
    return relaxLiteral(body, literal, candidates);
  }
  return relaxGroup(body, candidates);
}

function addRootDataIndex(
  original: string,
  localized: string,
  basePath: string,
  defaultLocales: readonly string[],
): string {
  let originalRegex: RegExp;
  let localizedRegex: RegExp;
  try {
    originalRegex = new RegExp(original);
    localizedRegex = new RegExp(localized);
  } catch {
    return localized;
  }
  const nextRunsOnRoot = defaultLocales.some((locale) =>
    originalRegex.test(`${basePath}/${locale}`),
  );
  if (
    !nextRunsOnRoot ||
    localizedRegex.test(`${basePath}/_next/data/id/index.json`)
  ) {
    return localized;
  }
  const start = localized.indexOf(DATA_PREFIX_GROUP);
  if (start === -1) {
    return localized;
  }
  const end = start + DATA_PREFIX_GROUP.length;
  if (localized[end] === "?") {
    return `${localized.slice(0, start)}(?:${DATA_PREFIX_GROUP}${DATA_INDEX_ALTERNATIVE})?${localized.slice(end + 1)}`;
  }
  return `${localized.slice(0, end)}${DATA_INDEX_ALTERNATIVE}${localized.slice(end)}`;
}

function localeGroups(locales: readonly string[]) {
  const alternation = localeAlternation(locales);
  const noLocalePrefix = `(?!\\/(?:${alternation})(?:[\\/?#]|$))`;
  const optionalLocale = (boundary: string) =>
    `(?:\\/(?:${alternation})(?=${boundary})|${noLocalePrefix}${INTERNAL_NEXT_GUARD})`;
  const dataUrlLocale = (index: string) =>
    `${DATA_PREFIX_GROUP}${index}${optionalLocale("[\\/?#]|\\.json|$")}`;
  const pageUrlLocale = optionalLocale("[\\/?#]|$");
  return {
    dataOrPageUrlLocale: `(?:${dataUrlLocale("")}|${pageUrlLocale})`,
    dataOrPageUrlLocaleWithIndex: `(?:${dataUrlLocale(DATA_INDEX_ALTERNATIVE)}|${pageUrlLocale})`,
  };
}

function matchAnyPathFor(basePath: string | undefined): string {
  if (basePath === undefined || basePath === "") {
    return MATCH_ANY_PATH;
  }
  const escapedBasePath = Array.from(basePath).map(escapeLiteral).join("");
  return `^${escapedBasePath}${ALLOW_ONLY_NEXT_DATA_UNDER_NEXT}(?:[\\/#?][\\s\\S]*)?$`;
}

export function localizeMiddlewareMatcherRegex(
  regexSource: string,
  locales: readonly string[],
  options: LocalizeMatcherOptions = {},
): string {
  if (locales.length === 0 || MATCHES_EVERY_PATH.has(regexSource)) {
    return regexSource;
  }
  const { dataOrPageUrlLocale, dataOrPageUrlLocaleWithIndex } =
    localeGroups(locales);
  const plainDataPrefixIndex = regexSource.indexOf(NEXT_DATA_PREFIX);
  const dataPrefix =
    plainDataPrefixIndex !== -1
      ? NEXT_DATA_PREFIX
      : NEXT_DATA_PREFIX_WITH_INDEX;
  const dataPrefixIndex =
    plainDataPrefixIndex !== -1
      ? plainDataPrefixIndex
      : regexSource.indexOf(NEXT_DATA_PREFIX_WITH_INDEX);
  const isLocalized = [dataOrPageUrlLocale, dataOrPageUrlLocaleWithIndex].some(
    (localizedGroup) => {
      const index = regexSource.indexOf(localizedGroup);
      return (
        regexSource.startsWith("^") &&
        index > 0 &&
        isLiteralBasePath(regexSource.slice(1, index))
      );
    },
  );
  if (isLocalized) {
    return regexSource;
  }
  const hasOnlyBasePathBeforeDataPrefix =
    regexSource.startsWith("^") &&
    dataPrefixIndex > 0 &&
    isLiteralBasePath(regexSource.slice(1, dataPrefixIndex));
  const reportUnrecognized = () => {
    if (options.onUnrecognized !== undefined) {
      options.onUnrecognized(regexSource);
    }
  };
  if (!hasOnlyBasePathBeforeDataPrefix) {
    const matchAnyPath = matchAnyPathFor(options.basePath);
    if (regexSource === matchAnyPath) {
      return regexSource;
    }
    reportUnrecognized();
    return matchAnyPath;
  }
  const basePath = unescapeLiteral(regexSource.slice(1, dataPrefixIndex));
  const defaultLocales =
    options.defaultLocale !== undefined
      ? [options.defaultLocale, ...(options.domainDefaultLocales ?? [])]
      : locales;
  const finish = (localized: string) =>
    dataPrefix === NEXT_DATA_PREFIX
      ? addRootDataIndex(regexSource, localized, basePath, defaultLocales)
      : localized;
  const localeStart = dataPrefixIndex + dataPrefix.length;
  const head = regexSource.slice(0, localeStart);
  const body = regexSource.slice(localeStart);
  let relaxed: string | null;
  if (regexSource.startsWith(LOCALE_SEGMENT_PATTERN, localeStart)) {
    const afterLocale = regexSource.slice(
      localeStart + LOCALE_SEGMENT_PATTERN.length,
    );
    relaxed = startsAtSegmentBoundary(afterLocale)
      ? regexSource.slice(0, dataPrefixIndex) +
        dataOrPageUrlLocale +
        afterLocale
      : null;
    if (relaxed !== null) {
      return finish(relaxed);
    }
  } else {
    relaxed = relaxLocaleFalseBody(body, defaultLocales);
  }
  if (relaxed !== null) {
    return finish(head + relaxed);
  }
  reportUnrecognized();
  return `${head}${RELAXED_BODY_MARKER}(?:[\\/#?][\\s\\S]*)?$|${body})`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function pickMiddlewareNextConfig(
  config: unknown,
): MiddlewareNextConfig | undefined {
  if (!isRecord(config) || !isRecord(config.i18n)) {
    return undefined;
  }
  const { locales, defaultLocale, domains } = config.i18n;
  if (!Array.isArray(locales) || typeof defaultLocale !== "string") {
    return undefined;
  }
  const basePath =
    typeof config.basePath === "string" && config.basePath !== ""
      ? config.basePath
      : undefined;
  return {
    ...(basePath !== undefined ? { basePath } : {}),
    ...(config.trailingSlash === true ? { trailingSlash: true } : {}),
    i18n: {
      locales: locales as string[],
      defaultLocale,
      ...(Array.isArray(domains) ? { domains: domains as unknown[] } : {}),
    },
  };
}

export function localizeEdgeRoutes(
  routes: unknown,
  locales: readonly string[],
  options: LocalizeMatcherOptions = {},
): void {
  if (!Array.isArray(routes)) {
    return;
  }
  for (const route of routes) {
    if (
      route !== null &&
      typeof route === "object" &&
      Array.isArray(route.regex)
    ) {
      route.regex = route.regex.map((regex: unknown) =>
        typeof regex === "string"
          ? localizeMiddlewareMatcherRegex(regex, locales, options)
          : regex,
      );
    }
  }
}

type MiddlewareArg = Request | { request: Record<string, unknown> };

let warnedUnextensibleRequest = false;

function warnUnextensibleRequestOnce(): void {
  if (warnedUnextensibleRequest) {
    return;
  }
  warnedUnextensibleRequest = true;
  console.warn(
    "Middleware received a request that cannot be extended, so nextConfig was not set on it and nextUrl.locale and nextUrl.basePath can differ from Next.",
  );
}

export function withNextConfig<Args extends unknown[], Result>(
  middleware: (arg: MiddlewareArg, ...rest: Args) => Result,
  nextConfig: MiddlewareNextConfig | undefined,
): (arg: MiddlewareArg, ...rest: Args) => Result {
  if (nextConfig === undefined) {
    return middleware;
  }
  localizeEdgeRoutes(
    (globalThis as { _ROUTES?: unknown })._ROUTES,
    nextConfig.i18n?.locales ?? [],
    localizeOptionsFor(nextConfig),
  );
  return (arg, ...rest) => {
    if (arg instanceof Request) {
      if (!Object.isExtensible(arg)) {
        warnUnextensibleRequestOnce();
        return middleware(arg, ...rest);
      }
      Object.defineProperty(arg, "nextConfig", {
        value: nextConfig,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    } else if (arg !== null && typeof arg === "object" && "request" in arg) {
      if (Object.isExtensible(arg.request)) {
        arg.request.nextConfig = nextConfig;
      } else {
        return middleware(
          { ...arg, request: { ...arg.request, nextConfig } },
          ...rest,
        );
      }
    }
    return middleware(arg, ...rest);
  };
}

export function pickBasePath(config: unknown): string | undefined {
  return isRecord(config) &&
    typeof config.basePath === "string" &&
    config.basePath !== ""
    ? config.basePath
    : undefined;
}

export function renderCreateHandlerCall(
  contract: "adapter" | undefined,
  nextConfig: MiddlewareNextConfig | undefined,
  basePath?: string,
): string {
  const middleware =
    nextConfig === undefined
      ? "middleware"
      : `withNextConfig(middleware, ${JSON.stringify(nextConfig)})`;
  const options = [
    ...(contract !== undefined
      ? [`contract: ${JSON.stringify(contract)}`]
      : []),
    ...(basePath !== undefined
      ? [`basePath: ${JSON.stringify(basePath)}`]
      : []),
  ];
  if (options.length === 0) {
    return `createHandler(${middleware})`;
  }
  return `createHandler(${middleware}, { ${options.join(", ")} })`;
}

export function renderAdapterImport(
  adapterSourcePath: string,
  nextConfig: MiddlewareNextConfig | undefined,
): string {
  const names =
    nextConfig === undefined
      ? "createHandler"
      : "createHandler, withNextConfig";
  return `import { ${names} } from "${adapterSourcePath.replace(/\\/g, "/")}";`;
}
