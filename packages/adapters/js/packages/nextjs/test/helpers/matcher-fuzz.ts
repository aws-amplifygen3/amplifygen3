import { createRequire } from "node:module";
import { localizeMiddlewareMatcherRegex } from "../../src/runtime/i18n-middleware.js";

const require = createRequire(import.meta.url);

export const FUZZ_BUILD_ID = "abc123";

type GetMiddlewareMatchers = (
  matchers: unknown,
  nextConfig: Record<string, unknown>,
) => Array<{ regexp?: string }>;

export function loadGetMiddlewareMatchers(): GetMiddlewareMatchers | null {
  try {
    require.resolve("next/package.json");
  } catch {
    return null;
  }
  const loaded = require("next/dist/build/analysis/get-page-static-info.js");
  if (typeof loaded.getMiddlewareMatchers !== "function") {
    throw new Error(
      "next is installed but getMiddlewareMatchers is missing from next/dist/build/analysis/get-page-static-info.js",
    );
  }
  return loaded.getMiddlewareMatchers;
}

export interface FuzzConfig {
  locales: string[];
  defaultLocale: string;
  domainDefaultLocales: string[];
  basePath: string;
}

export interface UnderMatch {
  source: string;
  localeFalse: boolean;
  config: FuzzConfig;
  path: string;
  tested: string;
  original: string;
  localized: string;
}

export interface FuzzStats {
  shapes: number;
  invalidSources: number;
  cases: number;
  oracleRan: number;
  overMatches: number;
  platformExcludedInternalNext: number;
  underMatches: UnderMatch[];
  reported: number;
  relocalizedDiffers: number;
}

export interface FuzzOptions {
  seed: number;
  shapesPerConfig: number;
  pathsPerShape: number;
  maxUnderMatches?: number;
  localize?: typeof localizeMiddlewareMatcherRegex;
  onLocalized?: (localized: string) => void;
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Random = () => number;

function pick<T>(random: Random, items: readonly T[]): T {
  return items[Math.floor(random() * items.length)];
}

function chance(random: Random, probability: number): boolean {
  return random() < probability;
}

const LOCALE_SETS = [
  ["en", "fr"],
  ["en-US", "fr", "de"],
  ["en", "fr", "de-AT"],
];

export function fuzzConfigs(): FuzzConfig[] {
  const configs: FuzzConfig[] = [];
  for (const locales of LOCALE_SETS) {
    for (const defaultLocale of [locales[0], locales[1]]) {
      for (const basePath of ["", "/docs"]) {
        for (const withDomain of [false, true]) {
          const others = locales.filter((l) => l !== defaultLocale);
          const domainDefault = withDomain
            ? others[others.length - 1]
            : undefined;
          configs.push({
            locales,
            defaultLocale,
            domainDefaultLocales:
              domainDefault !== undefined ? [domainDefault] : [],
            basePath,
          });
        }
      }
    }
  }
  return configs;
}

function literalPool(config: FuzzConfig): string[] {
  const fromLocales = config.locales.flatMap((locale) => [
    locale,
    locale.toLowerCase(),
    locale.toUpperCase(),
    locale.slice(0, 1),
    ...locale.split("-"),
  ]);
  return Array.from(
    new Set([...fromLocales, "about", "mw", "x", "api", "index", "docs"]),
  );
}

function prefixPool(config: FuzzConfig): string[] {
  const prefixes = config.locales.flatMap((locale) => {
    const language = locale.split("-")[0];
    return [
      locale,
      `${locale}-`,
      `${language}-`,
      language,
      locale.slice(0, 1),
      locale.slice(0, 1).toUpperCase(),
    ];
  });
  return Array.from(new Set([...prefixes, "x-", "a"]));
}

function generateSource(random: Random, config: FuzzConfig): string {
  if (chance(random, 0.03)) {
    return "/";
  }
  const literals = literalPool(config);
  const prefixes = prefixPool(config);
  const depth = 1 + Math.floor(random() * 4);
  let counter = 0;
  const name = () => `p${counter++}`;
  const alternatives = () => {
    const first = pick(random, literals);
    const others = literals.filter((literal) => literal !== first);
    return `${first}|${pick(random, others)}`;
  };
  const tails = ["-US", "n", "-x", ".html", "-AT", "r", "-:t"];
  const segment = (): string => {
    const base = segmentBase();
    return chance(random, 0.12) ? `${base}${pick(random, tails)}` : base;
  };
  const segmentBase = (): string => {
    const kind = Math.floor(random() * 32);
    switch (kind) {
      case 0:
      case 1:
      case 2:
      case 3:
        return `/${pick(random, literals)}`;
      case 4:
      case 5:
        return `/${pick(random, prefixes)}:${name()}`;
      case 6:
        return `/:${name()}-${pick(random, literals)}`;
      case 7:
        return `/${pick(random, prefixes)}:${name()}?`;
      case 8:
        return `/:${name()}`;
      case 9:
        return `/:${name()}?`;
      case 10:
        return `/:${name()}*`;
      case 11:
        return `/:${name()}+`;
      case 12:
        return `/:${name()}(\\d+)`;
      case 13:
        return `/:${name()}(${alternatives()})`;
      case 14:
        return `/(${alternatives()})`;
      case 15:
        return `/(${alternatives()})?`;
      case 16:
        return `{/${pick(random, literals)}}?`;
      case 17:
        return `{/:${name()}}?`;
      case 18:
        return "/(.*)";
      case 19:
        return `/((?!${pick(random, literals)}|_next/static).*)`;
      case 20:
        return `/:${name()}((?!${pick(random, literals)}).*)`;
      case 21:
        return `/:${name()}(\\d+)?`;
      case 22:
        return `/:${name()}(${alternatives()})*`;
      case 23:
        return `/(${alternatives()})+`;
      case 24:
        return `/:${name()}(.*)`;
      case 25:
        return `/:${name()}([a-z-]+)`;
      case 26:
        return `/:${name()}-:${name()}`;
      case 27:
        return `/${pick(random, literals)}-:${name()}*`;
      case 28:
        return `/:${name()}(.+)`;
      case 29:
        return `{/${pick(random, literals)}/:${name()}}?`;
      case 30:
        return `/${pick(random, literals)}.${pick(random, ["json", "html"])}`;
      default:
        return `/${pick(random, literals)}${pick(random, ["", "", "-x", ".html"])}`;
    }
  };
  let source = "";
  for (let i = 0; i < depth; i++) {
    let next = segment();
    while (i === 0 && !next.startsWith("/")) {
      next = segment();
    }
    source += next;
  }
  return source;
}

function pathPool(config: FuzzConfig, source: string): string[] {
  const fromSource = source
    .split(/[^A-Za-z0-9_.-]+/)
    .filter((part) => part !== "");
  const localeVariants = config.locales.flatMap((locale) => [
    locale,
    locale.toLowerCase(),
    locale.toUpperCase(),
  ]);
  const prefixed = prefixPool(config).flatMap((prefix) => [
    `${prefix}zz`,
    `${prefix}US`,
  ]);
  return Array.from(
    new Set([
      ...localeVariants,
      ...prefixed,
      ...fromSource,
      "zz",
      "index",
      "api",
      "about",
      "mw",
      "x",
      "favicon.ico",
      "docs",
    ]),
  );
}

function normalizeLocalePath(
  pathname: string,
  locales: readonly string[],
): { pathname: string; detected: boolean } {
  const segment = pathname.split("/", 2)[1];
  if (segment === undefined || segment === "") {
    return { pathname, detected: false };
  }
  const found = locales.find((l) => l.toLowerCase() === segment.toLowerCase());
  if (found === undefined) {
    return { pathname, detected: false };
  }
  return { pathname: pathname.slice(found.length + 1) || "/", detected: true };
}

function hasPrefix(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(`${prefix}/`);
}

function removePrefix(path: string, prefix: string): string {
  if (!hasPrefix(path, prefix)) {
    return path;
  }
  const rest = path.slice(prefix.length);
  return rest.startsWith("/") ? rest : `/${rest}`;
}

function denormalizePagePath(page: string): string {
  return page === "/index" ? "/" : page;
}

export function pathsNextTests(
  rawPath: string,
  config: FuzzConfig,
  defaultLocale: string,
): string[] {
  const hadBasePath =
    config.basePath !== "" && hasPrefix(rawPath, config.basePath);
  const normalized = hadBasePath
    ? removePrefix(rawPath, config.basePath)
    : rawPath;
  const initial = normalizeLocalePath(normalized, config.locales);
  let pathname = rawPath;
  if (!initial.detected && !initial.pathname.startsWith("/_next/")) {
    const injected =
      initial.pathname === "/"
        ? `/${defaultLocale}`
        : `/${defaultLocale}${initial.pathname}`;
    pathname = `${hadBasePath ? config.basePath : ""}${injected}`;
  }
  const tested: string[] = [];
  const hadBase2 =
    config.basePath !== "" && hasPrefix(pathname, config.basePath);
  let data = hadBase2 ? removePrefix(pathname, config.basePath) : pathname;
  const dataPrefix = `/_next/data/${FUZZ_BUILD_ID}`;
  if (hasPrefix(data, dataPrefix) && data.endsWith(".json")) {
    const stripped = denormalizePagePath(
      data.length === dataPrefix.length
        ? "/"
        : data.slice(dataPrefix.length, -".json".length) || "/",
    );
    let afterData = stripped;
    const current = normalizeLocalePath(stripped, config.locales);
    if (!current.detected && !current.pathname.startsWith("/_next/")) {
      afterData =
        current.pathname === "/"
          ? `/${defaultLocale}`
          : `/${defaultLocale}${current.pathname}`;
    }
    tested.push(
      hadBase2
        ? afterData === "/"
          ? config.basePath
          : `${config.basePath}${afterData}`
        : afterData,
    );
  }
  if (tested.length === 0) {
    tested.push(pathname);
  }
  return tested;
}

function generatePaths(
  random: Random,
  config: FuzzConfig,
  source: string,
  count: number,
): string[] {
  const pool = pathPool(config, source);
  const decorate = (segments: string[]): string => {
    let path = segments.length === 0 ? "" : `/${segments.join("/")}`;
    const kind = random();
    if (kind < 0.12 && segments.length > 0) {
      path = `${path}.json`;
    } else if (kind < 0.16 && segments.length > 0) {
      path = `${path}.rsc`;
    } else if (kind < 0.3 && segments.length > 0) {
      path = `${path}/`;
    } else if (kind < 0.45 && !path.endsWith(".json")) {
      path = `/_next/data/${FUZZ_BUILD_ID}${path === "" ? "/index" : path}.json`;
    }
    const base = chance(random, 0.95) ? config.basePath : "";
    return `${base}${path}` === "" ? "/" : `${base}${path}`;
  };
  const paths = new Set<string>();
  paths.add(config.basePath === "" ? "/" : config.basePath);
  paths.add(`${config.basePath}/`);
  paths.add(`${config.basePath}/_next/static/x.js`);
  paths.add(`${config.basePath}/_next/image`);
  paths.add(`${config.basePath}/${config.locales[0]}/_next/static/x.js`);
  for (const first of pool) {
    paths.add(decorate([first]));
  }
  for (let i = 0; i < count; i++) {
    const depth = Math.floor(random() * 5);
    const segments = Array.from({ length: depth }, () => pick(random, pool));
    paths.add(decorate(segments));
  }
  return Array.from(paths);
}

function isInternalNextPage(rawPath: string, config: FuzzConfig): boolean {
  const normalized =
    hasPrefix(rawPath, config.basePath) && config.basePath !== ""
      ? removePrefix(rawPath, config.basePath)
      : rawPath;
  return (
    normalized.startsWith("/_next/") && !normalized.startsWith("/_next/data/")
  );
}

export function runMatcherFuzz(
  getMiddlewareMatchers: GetMiddlewareMatchers,
  options: FuzzOptions,
): FuzzStats {
  const random = mulberry32(options.seed);
  const stats: FuzzStats = {
    shapes: 0,
    invalidSources: 0,
    cases: 0,
    oracleRan: 0,
    overMatches: 0,
    platformExcludedInternalNext: 0,
    underMatches: [],
    reported: 0,
    relocalizedDiffers: 0,
  };
  const maxUnderMatches = options.maxUnderMatches ?? 50;
  const realExit = process.exit;
  const build = (source: string, localeFalse: boolean, config: FuzzConfig) => {
    process.exit = (() => {
      throw new Error("invalid source");
    }) as never;
    try {
      const matcher = getMiddlewareMatchers(
        localeFalse ? { source, locale: false } : source,
        {
          i18n: {
            locales: config.locales,
            defaultLocale: config.defaultLocale,
          },
          ...(config.basePath !== "" ? { basePath: config.basePath } : {}),
        },
      )[0];
      return matcher.regexp ?? null;
    } catch {
      return null;
    } finally {
      process.exit = realExit;
    }
  };
  for (const config of fuzzConfigs()) {
    const defaults = [config.defaultLocale, ...config.domainDefaultLocales];
    for (let i = 0; i < options.shapesPerConfig; i++) {
      const source = generateSource(random, config);
      const paths = generatePaths(
        random,
        config,
        source,
        options.pathsPerShape,
      );
      for (const localeFalse of [true, false]) {
        const regexp = build(source, localeFalse, config);
        if (regexp === null) {
          stats.invalidSources++;
          continue;
        }
        stats.shapes++;
        const original = new RegExp(regexp);
        let reported = 0;
        const localize = options.localize ?? localizeMiddlewareMatcherRegex;
        const localizeOptions = {
          defaultLocale: config.defaultLocale,
          domainDefaultLocales: config.domainDefaultLocales,
          ...(config.basePath !== "" ? { basePath: config.basePath } : {}),
        };
        const localizedSource = localize(regexp, config.locales, {
          ...localizeOptions,
          onUnrecognized: () => {
            reported++;
          },
        });
        const relocalizedSource = localize(
          localizedSource,
          config.locales,
          localizeOptions,
        );
        if (relocalizedSource !== localizedSource) {
          stats.relocalizedDiffers++;
        }
        stats.reported += reported;
        if (options.onLocalized !== undefined) {
          options.onLocalized(localizedSource);
        }
        const localized = new RegExp(localizedSource);
        const relocalized = new RegExp(relocalizedSource);
        for (const path of paths) {
          stats.cases++;
          const adapterMatches = localized.test(path);
          const relocalizedMatches = relocalized.test(path);
          if (isInternalNextPage(path, config)) {
            if (original.test(path) && !adapterMatches) {
              stats.platformExcludedInternalNext++;
            }
            continue;
          }
          const testedPaths = defaults.flatMap((d) =>
            pathsNextTests(path, config, d),
          );
          const tested = testedPaths.find((candidate) =>
            original.test(candidate),
          );
          const nextRan = tested !== undefined;
          if (nextRan) {
            stats.oracleRan++;
          }
          if (nextRan && (!adapterMatches || !relocalizedMatches)) {
            if (stats.underMatches.length < maxUnderMatches) {
              stats.underMatches.push({
                source,
                localeFalse,
                config,
                path,
                tested,
                original: regexp,
                localized: adapterMatches ? relocalizedSource : localizedSource,
              });
            }
          } else if (!nextRan && adapterMatches) {
            stats.overMatches++;
          }
        }
      }
    }
  }
  return stats;
}
