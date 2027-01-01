import type { RouteConfiguration } from "@aws-amplifygen3/deployment-manifest";
import {
  canonicalPath,
  canonicalPathFragment,
  decodePercentRuns,
} from "./canonical-path.js";

export const IMMUTABLE_CACHE_CONTROL = "public, max-age=31536000, immutable";
/**
 * Revalidate at the browser, cache an hour at the edge. A manifest with any
 * route loses the platform's generous zero-route default caching for every
 * serve without an explicit cacheControl, so every static route must carry
 * one.
 */
export const DEFAULT_CACHE_CONTROL = "public, max-age=0, s-maxage=3600";

/** `vite preview`'s html fallback only answers GET and HEAD. */
const REWRITE_METHODS: RouteConfiguration["methods"] = ["GET", "HEAD"];

/**
 * The Accept gate on `vite preview`'s html fallback: it resolves `.html` and
 * falls back to the index only when the request has no Accept header, an empty
 * one, or one admitting HTML. A route whose condition fails is skipped, and
 * matching continues.
 */
const HTML_FALLBACK_CONDITION: RouteConfiguration["condition"] = {
  or: [
    { operationType: "Header", key: "Accept", operation: "Missing", value: "" },
    { operationType: "Header", key: "Accept", operation: "Eq", value: "" },
    {
      operationType: "Header",
      key: "Accept",
      operation: "Contains",
      value: "text/html",
    },
    {
      operationType: "Header",
      key: "Accept",
      operation: "Contains",
      value: "*/*",
    },
  ],
};

export type AppType = "spa" | "mpa" | "custom";

/**
 * A production response rule (`amplify({ headers })`): `path` is a
 * base-relative URL path, matched exactly, with `*` for one segment's worth
 * and a double-star segment spanning zero or more whole segments (glob
 * semantics: the rule "/docs/" + double-star + "/x.json" covers both
 * "/docs/x.json" and "/docs/sub/x.json"). Percent-escapes in the rule and in
 * the file name meet on one decoded spelling. `headers` land on every
 * response the deployment serves for matching paths. `cacheControl` replaces
 * the automatic policy of matching static files. When several rules match the
 * same path or file, the last one wins, for its headers and its cacheControl
 * alike.
 */
export interface HeaderRule {
  path: string;
  headers?: Record<string, string>;
  cacheControl?: string;
}

export interface RoutePlanInput {
  /** Posix-relative paths of every file under the served base directory. */
  files: string[];
  /** Subset of `files` whose names are content-hashed. */
  immutable: Set<string>;
  /** Subset of `files` copied verbatim from `publicDir`. */
  publicDirFiles?: Set<string>;
  /** Client html emitted as explicit URL assets: never page templates. */
  urlAssetHtml?: Set<string>;
  /** Resolved `build.assetsDir`, relative, no surrounding slashes. */
  assetsDir: string;
  /** Normalized base: absolute path with leading and trailing slash. */
  base: string;
  /** Whether the configured base was relative (`''`, `'./'`). */
  relativeBase?: boolean;
  appType: AppType;
  /**
   * A declared server owns every page (`routes: ["/"]`): plan exact routes for
   * the emitted asset files only (no grouped prefixes, html routes, clean
   * URLs, favicon parity or catch-all), and let the compute catch-all appended
   * after this plan answer everything else. Built html files are renderer
   * templates and get no route, with two exceptions that keep serving
   * statically: `publicDir` html files, which are the user's own files, and
   * html the client imported as a URL asset (`urlAssetHtml`).
   */
  computeOwnsPages?: boolean;
  headerRules?: HeaderRule[];
}

export interface RoutePlan {
  routes: RouteConfiguration[];
  /**
   * Response-header rules, as routes whose matching continues. Composed ahead
   * of every other route, compute prefixes included, so they apply to
   * whatever ends up serving the path.
   */
  headersRoutes: RouteConfiguration[];
  warnings: string[];
}

/**
 * Serving rules, mirroring `vite preview` on the hosting platform's
 * primitives:
 *
 * - Real files serve as themselves, with explicit cacheControl: immutable for
 *   content-hashed names (grouped under one assets-directory route when
 *   possible), edge-cached-with-revalidation for everything else.
 * - `foo.html` also serves at `/foo`, and `dir/index.html` at `/dir/`, via
 *   rewrites (the platform's static origin never resolves `.html` itself).
 *   The platform ignores cacheControl on rewrites, but a fallback-less
 *   rewrite re-resolves the route table at the target and lands on the
 *   file's own route, which supplies the caching.
 * - `spa` ends with a catch-all rewrite to `index.html`, matching preview's
 *   total fallback (even file-looking misses get the index, with a 200).
 * - Route order is precedence: exact files, then clean URLs, then the hashed
 *   prefix, then the catch-all.
 */
export function planRoutes(input: RoutePlanInput): RoutePlan {
  const { immutable, assetsDir, base, appType, computeOwnsPages } = input;
  const files = [...input.files].sort();
  const fileSet = new Set(files);
  const publicDirFiles = input.publicDirFiles ?? new Set<string>();
  const urlAssetHtml = input.urlAssetHtml ?? new Set<string>();
  const warnings: string[] = [];
  const routes: RouteConfiguration[] = [];

  const basePrefix =
    base === "/" ? "" : canonicalPathFragment(base.slice(0, -1));
  const exact = (file: string) =>
    `^${basePrefix}/${canonicalPathFragment(file)}$`;
  const headersRoutes = buildHeadersRoutes(input.headerRules ?? [], basePrefix);
  const cacheControlFor = (file: string, automatic: string): string =>
    effectiveCacheControl(input.headerRules ?? [], base, file, automatic);
  const htmlContext: HtmlRouteContext = {
    appType,
    base,
    fileSet,
    headerRules: input.headerRules ?? [],
    missingUri: missingTargetUri(files, base),
  };
  const fallbackRewrite = (source: string, file: string): RouteConfiguration =>
    htmlFallbackRewrite(source, file, base);

  if (input.relativeBase && appType === "spa") {
    warnings.push(
      `a relative base with appType "spa" breaks deep links in production: the fallback-served index.html resolves its relative asset URLs against the request path`,
    );
  }

  // `spa` never groups: a grouped prefix route would turn misses under the
  // assets directory into 404s instead of the total index fallback preview
  // gives them. A page server never groups either: a grouped route would
  // answer every path under the prefix, so it would serve public html under
  // it with a year of caching and answer paths only the server can render
  // with a static 404. Exact file routes leave both to their owners.
  const prefixDir = normalizeAssetsDir(assetsDir);
  const groupable =
    appType !== "spa" &&
    !computeOwnsPages &&
    prefixDir !== "" &&
    [...immutable].some((file) => file.startsWith(`${prefixDir}/`));

  for (const file of files) {
    // With a page-owning server, built html files are templates for the
    // renderer, not pages the static origin should answer. The user's own
    // html in publicDir still serves as-is.
    if (
      computeOwnsPages &&
      file.endsWith(".html") &&
      !publicDirFiles.has(file) &&
      // An html file the client imported as a URL asset is a resource the
      // import's URL must serve, not a template the renderer owns.
      !urlAssetHtml.has(file)
    ) {
      continue;
    }
    if (immutable.has(file)) {
      const cacheControl = cacheControlFor(file, IMMUTABLE_CACHE_CONTROL);
      if (
        groupable &&
        file.startsWith(`${prefixDir}/`) &&
        cacheControl === IMMUTABLE_CACHE_CONTROL
      ) {
        continue;
      }
      routes.push({
        source: exact(file),
        target: { kind: "static", cacheControl },
      });
      continue;
    }
    routes.push({
      source: exact(file),
      target: {
        kind: "static",
        cacheControl: cacheControlFor(file, DEFAULT_CACHE_CONTROL),
      },
    });
  }

  if (!computeOwnsPages) {
    for (const file of files) {
      if (!file.endsWith(".html")) continue;
      routes.push(...htmlCleanUrlRoutes(file, htmlContext));
    }
    for (const file of files) {
      routes.push(...indexDirectoryPolicyRoutes(file, htmlContext));
    }
  }

  if (groupable) {
    routes.push({
      source: `^${basePrefix}/${canonicalPathFragment(prefixDir)}/.*$`,
      target: { kind: "static", cacheControl: IMMUTABLE_CACHE_CONTROL },
    });
  }

  if (appType === "spa" && !computeOwnsPages) {
    if (fileSet.has("index.html")) {
      // Preview's favicon exception: a missing /favicon.ico 404s instead of
      // falling back. A static route for the absent file reproduces the 404.
      if (!fileSet.has("favicon.ico")) {
        routes.push({
          source: `^${basePrefix}/favicon\\.ico$`,
          target: { kind: "static", cacheControl: DEFAULT_CACHE_CONTROL },
        });
      }
      routes.push(fallbackRewrite(`^${basePrefix}/.*$`, "index.html"));
    } else {
      warnings.push(
        `appType is "spa" but the build produced no index.html under the base, so unmatched paths 404 instead of falling back`,
      );
    }
  }

  // Vite's base middleware 302s exactly `/` and `/index.html` to the base
  // (the platform drops the query string Vite would carry over) and 404s
  // every other out-of-base path, as an unmatched path does here.
  if (base !== "/") {
    for (const source of ["^/$", "^/index\\.html$"]) {
      routes.push({
        source,
        target: {
          kind: "redirect",
          statusCode: 302,
          targetUri: canonicalPath(base),
        },
      });
    }
  }

  return { routes, headersRoutes, warnings };
}

/**
 * The plan inputs one html file's non-exact routes depend on, shared by the
 * full client plan and the server-build refresh so a file whose html set
 * changes between builds earns exactly the routes a fresh build would give it.
 */
export interface HtmlRouteContext {
  appType: AppType;
  /** The static plan's base (the client build's). */
  base: string;
  /** Base-relative names of every deployed file under the base. */
  fileSet: ReadonlySet<string>;
  headerRules: HeaderRule[];
  /** See missingTargetUri. */
  missingUri: string;
}

/** Every html-serving resolution (directory URLs, extensionless clean URLs
 *  and the spa catch-all) sits behind preview's Accept gate. */
function htmlFallbackRewrite(
  source: string,
  file: string,
  base: string,
): RouteConfiguration {
  return {
    source,
    methods: REWRITE_METHODS,
    target: { kind: "rewrite", targetUri: fileUri(base, file) },
    condition: HTML_FALLBACK_CONDITION,
  };
}

/**
 * One html file's directory and extensionless rewrites: `dir/index.html`
 * serves at `/dir/`, and every html file at its extensionless path, as
 * preview's `<path>.html` probe does, behind its Accept gate. When the
 * Accept gate skips a directory rewrite, the static origin would still serve
 * the directory's index on fallthrough. A second, ungated rewrite to a path
 * that cannot exist turns that into preview's 404.
 */
export function htmlCleanUrlRoutes(
  file: string,
  context: HtmlRouteContext,
): RouteConfiguration[] {
  if (context.appType === "custom" || !file.endsWith(".html")) return [];
  const basePrefix = rulesBasePrefix(context.base);
  const routes: RouteConfiguration[] = [];
  const directoryRewrite = (source: string) => {
    routes.push(htmlFallbackRewrite(source, file, context.base), {
      source,
      methods: REWRITE_METHODS,
      target: { kind: "rewrite", targetUri: context.missingUri },
    });
  };
  if (file === "index.html") {
    directoryRewrite(`^${basePrefix}/$`);
  } else if (file.endsWith("/index.html")) {
    const dir = file.slice(0, -"/index.html".length);
    directoryRewrite(`^${basePrefix}/${canonicalPathFragment(dir)}/$`);
  }
  const clean = file.slice(0, -".html".length);
  if (!context.fileSet.has(clean)) {
    routes.push(
      htmlFallbackRewrite(
        `^${basePrefix}/${canonicalPathFragment(clean)}$`,
        file,
        context.base,
      ),
    );
  }
  return routes;
}

/**
 * An index file's directory-URL policy routes. The static origin resolves a
 * directory URL to its index in every spelling, slashless included, so each
 * spelling needs a route carrying the index file's policy. Otherwise a serve
 * of the same bytes loses it (and under a grouped prefix would even inherit
 * `immutable`). The clean-URL rewrites already route `/dir/` (and `/`) for
 * mpa. `custom` has no rewrites, so it needs every spelling here.
 */
export function indexDirectoryPolicyRoutes(
  file: string,
  context: HtmlRouteContext,
): RouteConfiguration[] {
  if (context.appType === "spa") return [];
  const isRootIndex = file === "index.html";
  if (!isRootIndex && !file.endsWith("/index.html")) return [];
  const basePrefix = rulesBasePrefix(context.base);
  const dirPolicy = effectiveCacheControl(
    context.headerRules,
    context.base,
    file,
    DEFAULT_CACHE_CONTROL,
  );
  const routes: RouteConfiguration[] = [];
  if (isRootIndex) {
    if (context.appType === "custom") {
      routes.push({
        source: `^${basePrefix}/$`,
        target: { kind: "static", cacheControl: dirPolicy },
      });
    }
    return routes;
  }
  const dir = file.slice(0, -"/index.html".length);
  // In mpa a same-named page's clean-URL rewrite owns the slashless
  // spelling already, exactly as vite preview resolves it.
  if (context.appType === "custom" || !context.fileSet.has(`${dir}.html`)) {
    routes.push({
      source: `^${basePrefix}/${canonicalPathFragment(dir)}$`,
      target: { kind: "static", cacheControl: dirPolicy },
    });
  }
  if (context.appType === "custom") {
    routes.push({
      source: `^${basePrefix}/${canonicalPathFragment(dir)}/$`,
      target: { kind: "static", cacheControl: dirPolicy },
    });
  }
  return routes;
}

/**
 * Every route source `htmlCleanUrlRoutes` or `indexDirectoryPolicyRoutes`
 * could have planned for this html file, whatever the appType or inventory
 * was at planning time: the refresh drops these before regenerating, so a
 * renamed or retired document loses its clean URLs with its exact route.
 */
export function htmlSupportSources(file: string, base: string): string[] {
  if (!file.endsWith(".html")) return [];
  const basePrefix = rulesBasePrefix(base);
  const sources: string[] = [];
  if (file === "index.html") {
    sources.push(`^${basePrefix}/$`);
  } else if (file.endsWith("/index.html")) {
    const dir = file.slice(0, -"/index.html".length);
    sources.push(
      `^${basePrefix}/${canonicalPathFragment(dir)}/$`,
      `^${basePrefix}/${canonicalPathFragment(dir)}$`,
    );
  }
  const clean = file.slice(0, -".html".length);
  sources.push(`^${basePrefix}/${canonicalPathFragment(clean)}$`);
  return sources;
}

/**
 * A rewrite target the static origin can never resolve, so the route serves
 * the platform's 404. `/__amplify-404__` unless the build emitted a file or
 * directory of that name at the static root (then a numbered sibling).
 */
export function missingTargetUri(files: string[], base: string): string {
  const atStaticRoot =
    base === "/" ? files : files.map((file) => `${base.slice(1)}${file}`);
  const taken = (name: string) =>
    atStaticRoot.some((file) => file === name || file.startsWith(`${name}/`));
  let candidate = "__amplify-404__";
  for (let n = 2; taken(candidate); n++) candidate = `__amplify-404__${n}`;
  return `/${candidate}`;
}

function buildHeadersRoutes(
  rules: HeaderRule[],
  basePrefix: string,
): RouteConfiguration[] {
  const routes: RouteConfiguration[] = [];
  for (const rule of rules) {
    if (!rule.headers || Object.keys(rule.headers).length === 0) continue;
    routes.push({
      source: ruleSource(rule.path, basePrefix),
      target: { kind: "headers" },
      headers: { ...rule.headers },
    });
  }
  return routes;
}

/**
 * `path` as a platform route source: a slash-wrapped double-star spans zero
 * or more whole segments (so the glob form of "/docs/.../a.json" includes
 * "/docs/a.json"), a remaining double-star spans anything, `*` stays within
 * one segment, and literal spans go through the same decoding and
 * canonical-spelling treatment file routes get, so an encoded rule
 * (`/C%2B%2B.txt`) meets its file on one representation. Wildcards are
 * recognized before any decoding: an encoded star (`%2A`) is the literal
 * character, never a wildcard.
 */
function ruleSource(rulePath: string, basePrefix: string): string {
  let out = `^${basePrefix}`;
  for (const token of rulePath.split(GLOB_TOKENS)) {
    if (token === "/**/") out += "/(?:[^/]+/)*";
    else if (token === "**") out += ".*";
    else if (token === "*") out += "[^/]*";
    else if (token) out += canonicalPathFragment(decodePercentRuns(token));
  }
  return `${out}$`;
}

const GLOB_TOKENS = /(\/\*\*\/|\*\*|\*)/;

function rulesBasePrefix(base: string): string {
  return base === "/" ? "" : canonicalPathFragment(base.slice(0, -1));
}

/** The canonical URI a deployed file serves at (route targetUri form). */
export function fileUri(base: string, file: string): string {
  const baseUri = base === "/" ? "/" : canonicalPath(base);
  return `${baseUri}${canonicalPath(file)}`;
}

/** The exact route source matching a deployed file's URL. */
export function fileRouteSource(base: string, file: string): string {
  return `^${rulesBasePrefix(base)}/${canonicalPathFragment(file)}$`;
}

/** The spa plan's total catch-all source under `base`. */
export function spaCatchAllSource(base: string): string {
  return `^${rulesBasePrefix(base)}/.*$`;
}

/**
 * The cacheControl a deployed file must carry: the last matching rule's
 * override, or the automatic policy. Every writer (client emit and
 * server-build refresh) uses this one calculation, so a file gets the same
 * policy whichever build produced it.
 */
export function effectiveCacheControl(
  rules: HeaderRule[],
  base: string,
  file: string,
  automatic: string,
): string {
  return lastMatchingCacheControl(
    rules,
    rulesBasePrefix(base),
    fileUri(base, file),
    automatic,
  );
}

/**
 * The same calculation for a file named by its public (static-root-relative)
 * path. Rules stay anchored at `ruleBase` whatever base the file's own
 * producer built under, so a policy never depends on which build order
 * deployed the file. `ruleBase` is the static plan's base: the one the
 * documented base-relative `path` semantics and the deployed headers routes
 * use.
 */
export function cacheControlForPublicKey(
  rules: HeaderRule[],
  ruleBase: string,
  key: string,
  automatic: string,
): string {
  return lastMatchingCacheControl(
    rules,
    rulesBasePrefix(ruleBase),
    fileUri("/", key),
    automatic,
  );
}

function lastMatchingCacheControl(
  rules: HeaderRule[],
  basePrefix: string,
  uri: string,
  automatic: string,
): string {
  let winner = automatic;
  for (const rule of rules) {
    if (rule.cacheControl === undefined) continue;
    if (new RegExp(ruleSource(rule.path, basePrefix)).test(uri)) {
      winner = rule.cacheControl;
    }
  }
  return winner;
}

/**
 * The cacheControl rules matching none of the deployed files, named by their
 * public (static-root-relative) paths with the rules anchored at `ruleBase`.
 * Computed only when a manifest is written against the complete inventory: a
 * client build must not flag a rule whose file the server build is about to
 * emit.
 */
export function unmatchedCacheControlRules(
  rules: HeaderRule[],
  ruleBase: string,
  publicFiles: string[],
): HeaderRule[] {
  const basePrefix = rulesBasePrefix(ruleBase);
  const uris = publicFiles.map((file) => fileUri("/", file));
  return rules.filter((rule) => {
    if (rule.cacheControl === undefined) return false;
    const regex = new RegExp(ruleSource(rule.path, basePrefix));
    return !uris.some((uri) => regex.test(uri));
  });
}

export function assertValidHeaderRules(rules: HeaderRule[]): void {
  for (const rule of rules) {
    if (typeof rule.path !== "string" || !rule.path.startsWith("/")) {
      throw new Error(
        `headers rules match base-relative URL paths, so "${String(rule.path)}" must start with "/"`,
      );
    }
    const hasHeaders = rule.headers && Object.keys(rule.headers).length > 0;
    if (!hasHeaders && rule.cacheControl === undefined) {
      throw new Error(
        `the headers rule for "${rule.path}" sets neither "headers" nor "cacheControl"`,
      );
    }
  }
}

function normalizeAssetsDir(assetsDir: string): string {
  const trimmed = assetsDir.replace(/^[/.]+|\/+$/g, "");
  return trimmed === "." ? "" : trimmed;
}
