import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createContext, trySerializeLocals } from "astro/middleware";
import type { APIContext, MiddlewareNext } from "astro";
import { readBundleFile } from "./bundle-files.js";
import { REWRITE_METHOD_HEADER } from "./middleware-adapter.js";

/**
 * Runs the app's Astro middleware outside the render, ahead of routing.
 *
 * Astro hands the adapter a standalone middleware module when the adapter
 * declares `adapterFeatures.edgeMiddleware` (see integration.ts), and removes
 * middleware from the SSR bundle in exchange, so it executes exactly once per
 * request — here.
 *
 * The output is deliberately shaped like Next's middleware response, because
 * `middleware-adapter.ts` already translates that into Amplify's protocol:
 * `x-middleware-next` to continue, `x-middleware-rewrite` to re-target, an ordinary
 * `Response` to answer early, and `x-middleware-override-headers` plus
 * `x-middleware-request-*` to add request headers. Nothing about that translation is
 * Astro-specific, so this module is the only Astro-aware piece.
 *
 * `REWRITE_METHOD_HEADER` goes beyond that vocabulary, since Astro middleware can replace
 * the whole `Request` and Next's cannot. It is imported from the translator so neither
 * side can carry a directive the other ignores.
 */

/**
 * Carries `Astro.locals` across to the render compute. See readForwardedLocals.
 *
 * Not under `x-amplify-`, a prefix the hosting platform reserves: it refuses middleware
 * edits to those names and strips them before compute. Not under Astro's own `x-astro-*` either.
 * A client can send this name, so middleware always overwrites it and the render
 * trusts only a value signed with this build's key. The signature binds no path or
 * time: a value that leaked could be replayed for the life of the build on a path
 * middleware does not cover. It never leaves the platform, so that is accepted.
 */
export const LOCALS_HEADER = "amplify-astro-locals";

/** Methods a request body cannot accompany, per the Fetch spec's own restriction. */
const BODILESS_METHODS = new Set(["GET", "HEAD"]);

/**
 * Where `sequence()` looks for the render pipeline in Astro 5 and 6: 6 renamed it and
 * dropped the old name, so only one of these is ever read — but which one depends on
 * the app's installed Astro, not on anything visible here.
 *
 * @see rewritePipelineShim
 */
export const PIPELINE_SYMBOLS = [
  Symbol.for("context.routes"),
  Symbol.for("astro.pipeline"),
];

/**
 * Where Astro 7's `sequence()` looks instead: the per-request state, whose `manifest`
 * is the key Astro resolves the rewrite through.
 *
 * @see rewriteFetchStateShim
 */
export const FETCH_STATE_SYMBOL = Symbol.for("astro.fetchState");

/**
 * Whether a request arrived with a body.
 *
 * `content-length` is the authority when present — that is what the router forwards on —
 * but a `Request` built in-process from a string carries none, because the Fetch spec
 * computes it at send time. Body presence is the fallback for exactly that case.
 */
function carriesBody(request: Request): boolean {
  const contentLength = request.headers.get("content-length");
  if (contentLength !== null) return contentLength !== "0";
  return request.body !== null;
}

/**
 * The file both compute bundles read the signing key from, written by the build.
 *
 * Absent for an app with no middleware, which is exactly right: nothing can then
 * present locals that this runtime will trust.
 */
export const LOCALS_KEY_FILE = ".amplify-astro-locals-key";

/** Generates a fresh key for one build. Exported for the build; never at runtime. */
export function generateLocalsKey(): string {
  return randomBytes(32).toString("base64url");
}

/**
 * The key, read once per process. `null` means this bundle ships no key.
 */
let localsKey: string | null | undefined;

async function signingKey(): Promise<string | null> {
  if (localsKey === undefined) {
    const raw = await readBundleFile(LOCALS_KEY_FILE);
    localsKey = raw === null ? null : raw.trim() || null;
  }
  return localsKey;
}

/** @internal Test seam: pins the key without touching the filesystem. */
export function setSigningKeyForTests(key: string | null): void {
  localsKey = key;
}

function sign(payload: string, key: string): string {
  return createHmac("sha256", key).update(payload).digest("base64url");
}

/**
 * Compares two signatures without leaking their contents through timing.
 */
function signatureMatches(expected: string, provided: string): boolean {
  const a = Buffer.from(expected);
  const b = Buffer.from(provided);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * What the build knows about the app and the standalone context cannot derive.
 *
 * `createContext()` computes `Astro.currentLocale`, `preferredLocale` and
 * `preferredLocaleList` from the app's locales, and `sequence()` reads the trailing
 * slash and build format when an earlier middleware rewrites. None of that is
 * reachable from a request alone, so the build bakes it into this compute (see
 * bundleMiddleware) — without it, i18n middleware that works in classic mode sees no
 * locale at all.
 */
/**
 * One of the app's routes, as the build knows it.
 *
 * Enough to answer what `createContext` cannot: which route a path belongs to, what its
 * dynamic segments are called, and whether it was prerendered.
 */
export interface MiddlewareRoute {
  /** Astro's compiled matcher, as a source string. */
  pattern: string;
  /** Dynamic segment names, in the order the pattern captures them. */
  params: string[];
  /** The route template, e.g. `/blog/[slug]` — Astro's `context.routePattern`. */
  route: string;
  /** Astro's `context.isPrerendered`. */
  prerendered: boolean;
}

export interface MiddlewareSiteContext {
  /** `i18n.locales`, in the config's own shape (`string | { path, codes }`). */
  locales?: unknown[];
  /** `i18n.defaultLocale`. */
  defaultLocale?: string;
  /** `trailingSlash`, for the rewrite bookkeeping `sequence()` does. */
  trailingSlash?: string;
  /** `build.format`, likewise. */
  buildFormat?: string;
  /** The app's routes, so a request can be attributed to one. */
  routes?: MiddlewareRoute[];
}

/**
 * Attributes a path to one of the app's routes.
 *
 * Astro's middleware contract includes `context.params`, `context.routePattern` and
 * `context.isPrerendered`, all of which come from the matched route — and a standalone
 * context has no route table, so they came out empty: `/posts/[slug]` saw `slug` as
 * undefined, and middleware keyed off a dynamic segment behaved differently here than
 * in classic mode. The build knows every route, so it ships them.
 *
 * First match wins, in the order Astro reported them, which is the order Astro itself
 * resolves routes in.
 */
function matchRoute(
  pathname: string,
  routes: MiddlewareRoute[] | undefined,
):
  | { route: MiddlewareRoute; params: Record<string, string | undefined> }
  | undefined {
  for (const route of routes ?? []) {
    let matched: RegExpExecArray | null;
    try {
      matched = new RegExp(route.pattern).exec(pathname);
    } catch {
      continue;
    }
    if (!matched) continue;

    const params: Record<string, string | undefined> = {};
    route.params.forEach((name, index) => {
      const value = matched[index + 1];
      // A rest segment (`[...slug]`) keeps its captured path; an absent optional one
      // stays undefined, which is what Astro's own getParams does.
      params[name.startsWith("...") ? name.slice(3) : name] = value;
    });
    return { route, params };
  }
  return undefined;
}

/**
 * The slice of Astro's render pipeline that `sequence()` reaches for when an EARLIER
 * middleware in a chain rewrites.
 *
 * Astro composes multiple middleware — an integration's and the app's — with
 * `sequence()`, and for `next(payload)` from any handler but the last it looks the
 * pipeline up on the context and calls `pipeline.tryRewrite()`. A standalone context has
 * none, so that call throws `TypeError: Cannot read properties of undefined` and the whole
 * chain answers 500.
 *
 * The rewrite is resolved against the app's own route table (baked in by the build), so
 * the later handlers receive the rewritten request AND its route metadata — params,
 * pattern, prerendered flag. The router performs the real rewrite afterwards, from the
 * payload this runner reports.
 */
function rewritePipelineShim(site: MiddlewareSiteContext) {
  return {
    // `serverLike` in both the places Astro has read it — 5 on the pipeline, 6 on its
    // manifest — and false in both so the ForbiddenRewrite check stays inert: whether the
    // target is prerendered is not knowable here, and guessing would reject rewrites that
    // are perfectly valid.
    serverLike: false,
    manifest: {
      serverLike: false,
      trailingSlash: site.trailingSlash ?? "ignore",
      buildFormat: site.buildFormat ?? "directory",
    },
    tryRewrite: async (payload: string | URL | Request, request: Request) => {
      const pathname = new URL(
        rewriteTargetOf(payload, request.url),
        request.url,
      ).pathname;
      const target = matchRoute(pathname, site.routes);
      return {
        pathname,
        // The rewritten target's own route, so `sequence()` hands the next middleware
        // real params: a rewrite into `/blog/[slug]` used to leave them empty. Astro
        // calls getParams(routeData, pathname), which needs the pattern to extract
        // them, and returns {} when there are none.
        routeData: {
          route: target?.route.route ?? pathname,
          params: target?.route.params ?? [],
          prerender: target?.route.prerendered ?? false,
          component: "",
          pattern: target ? new RegExp(target.route.pattern) : undefined,
          fallbackRoutes: [],
        },
      };
    },
  };
}

/**
 * What a route carries in Astro's own manifest, as far as the rewrite path reads it.
 * Named after the fields Astro reads, not Astro's full `RouteData`.
 */
interface ShimRouteData {
  route: string;
  component: string;
  params: string[];
  pattern: RegExp;
  prerender: boolean;
  type: "page";
  segments: never[];
  fallbackRoutes: never[];
  distURL: unknown;
}

/**
 * Stands in for the built pages a dynamic route would list, so Astro treats every path
 * the pattern matches as the route's own.
 *
 * Astro 7 only trusts a dynamic route with a rewrite after checking that the route
 * produces the path: against its built pages when it has any (`distURL`), else by
 * calling the page's `getStaticPaths()`. Neither is knowable here — the pages are not
 * in this bundle — and the router performs the real rewrite afterwards, so this claims
 * the match and leaves the verdict to the render, exactly as the pipeline shim does
 * for Astro 5 and 6. Astro reads two things of `distURL`: a non-zero `length`, and
 * `find()` with a predicate it expects to be true for a built page.
 */
const OWNS_EVERY_MATCHING_PATH = Object.freeze({
  length: 1,
  find: () => true,
});

/**
 * The slice of Astro's request state that Astro 7's `sequence()` reaches for when an
 * EARLIER middleware in a chain rewrites.
 *
 * Astro 7 moved the lookup off the pipeline object (see rewritePipelineShim) onto the
 * request state: `sequence()` reads the state's `manifest`, resolves the rewrite through
 * the environment registered for that manifest — the bundled production one, when none
 * is — and copies the request with the state's `logger`. A standalone context has no
 * state, so the chain throws "FetchState not found" and answers 500.
 *
 * The production environment resolves a rewrite against `manifest.routes`, so the app's
 * route table (baked in by the build) is presented in the shape Astro reads, and the
 * later handlers receive the rewritten request with its real params and route template.
 * Three fields are set for the environment's own needs rather than for the rewrite:
 *
 *   - `base` is `/` although the app may have one: the table's patterns already carry
 *     the deployed base (the request arrives with it), and Astro would otherwise strip
 *     a prefix the patterns expect.
 *   - `pageModule` is a stub. Astro loads the target's page module to hand it back
 *     alongside the route, and `sequence()` discards it.
 *   - `rootDir`/`outDir` are placeholders Astro parses as URLs when it derives its
 *     built-in routes for a manifest it has not seen before.
 *
 * Built once per site: Astro caches derivations per manifest object, so a fresh one on
 * every request would grow those caches.
 */
function rewriteFetchStateShim(site: MiddlewareSiteContext) {
  const routes: Array<{ routeData: ShimRouteData }> = [];
  for (const route of site.routes ?? []) {
    let pattern: RegExp;
    try {
      pattern = new RegExp(route.pattern);
    } catch {
      continue;
    }
    routes.push({
      routeData: {
        route: route.route,
        component: "",
        params: route.params,
        pattern,
        prerender: route.prerendered,
        type: "page",
        segments: [],
        fallbackRoutes: [],
        distURL: OWNS_EVERY_MATCHING_PATH,
      },
    });
  }
  return {
    manifest: {
      // False keeps the ForbiddenRewrite check inert, as on the pipeline shim: whether
      // the target is prerendered is not knowable here.
      serverLike: false,
      trailingSlash: site.trailingSlash ?? "ignore",
      buildFormat: site.buildFormat ?? "directory",
      base: "/",
      rootDir: "file:///",
      outDir: "file:///",
      logLevel: "warn",
      routes,
      pageModule: { page: () => Promise.resolve({}) },
    },
    // Astro's request copy takes the logger for a warning it only emits about
    // prerendered pages, which a rewrite from here never is.
    logger: {
      debug() {},
      info() {},
      warn() {},
      error() {},
    },
  };
}

/** Astro's middleware signature: `onRequest(context, next)`. */
export type AstroOnRequest = (
  context: APIContext,
  next: MiddlewareNext,
) => Promise<Response | void> | Response | void;

/**
 * Resolves a rewrite payload to a path the router can act on.
 *
 * Astro accepts a string, URL or Request (`context.rewrite`, `next(path)`); the
 * router wants a path with its query, resolved against the incoming URL so a
 * relative target behaves the way it does in the app.
 */
function rewriteTargetOf(
  payload: string | URL | Request,
  requestUrl: string,
): string {
  const raw =
    typeof payload === "string"
      ? payload
      : payload instanceof URL
        ? payload.toString()
        : payload.url;
  const resolved = new URL(raw, requestUrl);
  return `${resolved.pathname}${resolved.search}`;
}

/**
 * Wraps the app's `onRequest` in a plain `Request -> Response` function.
 *
 * Two of Astro's context APIs cannot work as written outside the render, and both
 * are re-implemented against the router instead of left broken:
 *
 *   - `context.rewrite()` — Astro's own standalone context stubs this to an empty
 *     response (`createContext` in `astro/middleware`), which would make a rewrite
 *     silently answer 200 with no body. Here it records the target and the router
 *     performs the rewrite.
 *   - `await next()` — there is no page response to post-process before the render
 *     has happened. `next()` returns a sentinel whose headers and cookies ARE
 *     collected, so `next()` followed by `response.headers.set(...)` still applies
 *     to the real response; reading the body cannot work and does not pretend to.
 */
export function createAstroMiddlewareFn(
  onRequest: AstroOnRequest,
  site: MiddlewareSiteContext = {},
): (request: Request) => Promise<Response> {
  const fetchState = rewriteFetchStateShim(site);
  return async (request: Request): Promise<Response> => {
    // `locals` starts empty and middleware fills it. The locales come from the app's
    // own i18n config, baked in by the build: without them `Astro.currentLocale` and
    // `preferredLocale` read as unset here while working in classic mode, which
    // misroutes exactly the locale-aware middleware this feature is for.
    const matched = matchRoute(new URL(request.url).pathname, site.routes);
    const context = createContext({
      request,
      // The matched route's segments, so `context.params.slug` reads the same out here
      // as it does inside the render.
      params: matched?.params ?? {},
      userDefinedLocales: (site.locales ?? []) as string[],
      defaultLocale: site.defaultLocale ?? "",
      locals: {},
    });
    if (matched !== undefined) {
      // `createContext` has no route to derive these two from.
      (context as { routePattern: string }).routePattern = matched.route.route;
      (context as { isPrerendered: boolean }).isPrerendered =
        matched.route.prerendered;
    }

    // What `sequence()` needs before it will let an earlier middleware rewrite. Under
    // every name Astro has looked it up by, since this adapter supports the versions on
    // every side of the renames and a miss is a 500 on the whole chain.
    const pipeline = rewritePipelineShim(site);
    for (const symbol of PIPELINE_SYMBOLS) {
      Reflect.set(context, symbol, pipeline);
    }
    Reflect.set(context, FETCH_STATE_SYMBOL, fetchState);

    let rewriteTarget: string | undefined;
    let rewriteRequest: Request | undefined;
    const sentinel = new Response(null, { status: 200 });

    const recordRewrite = (payload: string | URL | Request): void => {
      rewriteTarget = rewriteTargetOf(payload, request.url);
      // A `Request` payload replaces more than the URL — Astro hands the whole thing
      // to what runs next — so its method and headers are carried too (see
      // rewrittenRequestDirectives).
      rewriteRequest = payload instanceof Request ? payload : undefined;
    };

    const next = ((payload?: string | URL | Request) => {
      if (payload !== undefined) recordRewrite(payload);
      return Promise.resolve(sentinel);
    }) as MiddlewareNext;

    // `context` is a plain object; replacing the stub is the only way to give
    // `context.rewrite()` its documented meaning out here.
    (context as { rewrite: unknown }).rewrite = (
      payload: string | URL | Request,
    ) => {
      recordRewrite(payload);
      return Promise.resolve(sentinel);
    };

    const result = await onRequest(context, next);

    // An answer of its own — a redirect, a 403, a JSON body — wins outright, and
    // middleware-adapter translates it into an early response.
    if (result instanceof Response && result !== sentinel) {
      return withCookies(result, context);
    }

    // Otherwise the request continues to the render, carrying whatever middleware
    // asked for along the way.
    const headers = new Headers();
    headers.set(
      rewriteTarget === undefined
        ? "x-middleware-next"
        : "x-middleware-rewrite",
      rewriteTarget === undefined ? "1" : rewriteTarget,
    );

    // Response headers middleware set on the sentinel, for the router to apply to
    // the real response. `set-cookie` is APPENDED rather than skipped: middleware that
    // follows Astro's documented `const res = await next(); res.headers.append(
    // "set-cookie", …)` shape — session refresh, CSRF rotation — would otherwise lose
    // those cookies entirely in edge mode. `middleware-adapter` encodes each one as a
    // response-cookie op, and repeats are legal only for this header, so `set` would
    // collapse them.
    sentinel.headers.forEach((value, key) => {
      if (key.toLowerCase() === "set-cookie") return;
      headers.set(key, value);
    });
    for (const cookie of sentinel.headers.getSetCookie()) {
      headers.append("set-cookie", cookie);
    }

    // Every request-header override goes through one map: the header that names them
    // can only be written once, and the rewrite's headers and the locals both need it.
    const overrides =
      rewriteRequest === undefined
        ? new Map<string, string | null>()
        : rewrittenRequestHeaders(request, rewriteRequest);

    if (
      rewriteRequest !== undefined &&
      rewriteRequest.method !== request.method
    ) {
      headers.set(REWRITE_METHOD_HEADER, rewriteRequest.method);
      // The router changes the verb but forwards the body it already has, so a rewrite
      // onto a method that cannot carry one leaves the original body travelling with it.
      // Harmless to a handler that does not read it, but worth saying: in the render this
      // request is a GET with a `content-length`.
      if (
        BODILESS_METHODS.has(rewriteRequest.method.toUpperCase()) &&
        carriesBody(request)
      ) {
        console.warn(
          `[astro] a rewritten Request changed the method to ${rewriteRequest.method}, ` +
            "which carries no body, but the original request's body still travels to " +
            "the render — the protocol cannot drop it.",
        );
      }
    }

    // The locals header is ALWAYS overridden, even when there is nothing to send:
    // its name is not reserved, so a client can supply one, and a replacement Request
    // built from `context.request.headers` would carry that copy along. A removal here
    // means the render only ever sees what this compute signed on covered paths.
    let signedLocals: string | null = null;
    const locals = serializeLocals(context.locals);
    if (locals !== undefined && locals !== "{}") {
      const key = await signingKey();
      if (key === null) {
        // Unsignable locals are dropped, not sent: the render would ignore them
        // anyway, and shipping them unsigned would invite trusting them later.
        console.error(
          "[astro] middleware set Astro.locals but this bundle carries no signing " +
            "key; they will not reach the render",
        );
      } else {
        signedLocals = `${Buffer.from(locals).toString("base64url")}.${sign(locals, key)}`;
      }
    }
    overrides.set(LOCALS_HEADER, signedLocals);

    if (overrides.size > 0) {
      headers.set(
        "x-middleware-override-headers",
        [...overrides.keys()].join(","),
      );
      for (const [key, value] of overrides) {
        if (value !== null) headers.set(`x-middleware-request-${key}`, value);
      }
    }

    return withCookies(new Response(null, { status: 200, headers }), context);
  };
}

/**
 * The request-header overrides a replacement `Request` implies.
 *
 * `next(new Request(...))` and `context.rewrite(new Request(...))` replace the whole
 * request, not just its URL, and middleware uses that to inject auth, locale or tracing
 * headers. Returned as a map so the caller can merge it with anything else it forwards:
 * `x-middleware-override-headers` names every override and may only be written once.
 *
 * A name with no value means the replacement dropped that header, which is the removal
 * the extractor understands. The BODY cannot cross at all — the protocol carries none —
 * so a replacement that changes it is reported rather than half-applied.
 */
function rewrittenRequestHeaders(
  original: Request,
  replacement: Request,
): Map<string, string | null> {
  const overrides = new Map<string, string | null>();

  replacement.headers.forEach((value, key) => {
    if (original.headers.get(key) !== value) overrides.set(key, value);
  });
  original.headers.forEach((_value, key) => {
    if (!replacement.headers.has(key)) overrides.set(key, null);
  });

  if (replacement.body !== null && replacement.body !== original.body) {
    console.error(
      "[astro] a rewritten Request changed the body, which cannot cross to the " +
        "render: only the URL, method and headers are forwarded.",
    );
  }
  return overrides;
}

/**
 * The most a serialized `locals` payload may be before it is dropped.
 *
 * `locals` crosses to the render as a request header, so every header limit between here
 * and the render applies — none of which this adapter controls or can discover at build
 * time. 4 KB of JSON (about 5.5 KB once signed and encoded) sits well inside the smallest
 * of them. Dropping loudly beats being truncated by an intermediary, which arrives as a
 * malformed header or a 431 with nothing pointing at the cause.
 */
const MAX_SERIALIZED_LOCALS_BYTES = 4096;

/**
 * Serializes `locals` for the hop, dropping what cannot survive it — loudly.
 *
 * Astro's `trySerializeLocals` is all-or-nothing: one `Date`, one class instance, or
 * one `{ x: undefined }` — the idiom Astro's own error hint recommends for removing a
 * value — throws, and throwing here would answer EVERY request with a 500 for an app that
 * works fine in classic mode. So each top-level key is tested on its own: it either
 * crosses intact or is named in the log as dropped, never truncated or coerced.
 */
function serializeLocals(locals: unknown): string | undefined {
  if (typeof locals !== "object" || locals === null) return undefined;

  const kept: Record<string, unknown> = {};
  const dropped: string[] = [];
  for (const [key, value] of Object.entries(locals)) {
    try {
      trySerializeLocals({ [key]: value });
      kept[key] = value;
    } catch {
      dropped.push(key);
    }
  }
  if (dropped.length > 0) {
    console.error(
      `[astro] Astro.locals ${dropped.map((key) => `"${key}"`).join(", ")} ` +
        "cannot be serialized, so they will not reach the render. Only null, " +
        "strings, numbers, booleans, arrays and plain objects survive the hop to " +
        'the render compute; a value set to `undefined` does not. Middleware mode is "edge".',
    );
  }

  const serialized = trySerializeLocals(kept);
  if (Buffer.byteLength(serialized) > MAX_SERIALIZED_LOCALS_BYTES) {
    console.error(
      `[astro] Astro.locals serialize to ${Buffer.byteLength(serialized)} bytes, over ` +
        `the ${MAX_SERIALIZED_LOCALS_BYTES}-byte limit for the header that carries them ` +
        "to the render, so they will not reach it. Keep request context in `locals` and " +
        "fetch larger data in the page.",
    );
    return undefined;
  }
  return serialized;
}

/**
 * Appends the cookies middleware set through `context.cookies`.
 *
 * `AstroCookies` collects them internally rather than on the response, so they
 * have to be drained explicitly — `app.render`'s `addCookieHeader` does the same
 * thing on the render side.
 */
function withCookies(response: Response, context: APIContext): Response {
  const cookies = [...context.cookies.headers()];
  if (cookies.length === 0) return response;

  const headers = new Headers(response.headers);
  for (const cookie of cookies) {
    headers.append("set-cookie", cookie);
  }
  return new Response(response.body, { status: response.status, headers });
}

/**
 * What the render should do with the locals header on this request.
 *
 *   - `"use"`: verified (or absent), so hand `locals` to the render.
 *   - `"ignore"`: present but NOT verifiable as this build's middleware output, so it
 *     is dropped and the request renders without forwarded locals, exactly as if
 *     middleware had set none. A forged value is therefore never trusted.
 *
 * Ignored rather than refused with a 403, because a mismatch is routine on the platform:
 * the router runs the ACTIVE deployment's middleware but renders a skew-pinned or canary
 * deployment, and every build signs with its own key. A tab opened before a deploy keeps
 * fetching from the old render for as long as its pin lasts, carrying locals the new
 * middleware signed. Refusing those requests would fail them outright; ignoring them
 * degrades to what a page already handles when middleware sets no locals.
 */
export type ForwardedLocals =
  | { outcome: "use"; locals: Record<string, unknown> | undefined }
  | { outcome: "ignore" };

/** Each reason is logged once per process: a client can send this header at will. */
const loggedLocalsProblems = new Set<string>();

function ignoreLocals(reason: string): ForwardedLocals {
  if (!loggedLocalsProblems.has(reason)) {
    loggedLocalsProblems.add(reason);
    console.warn(
      `[astro] ignoring ${LOCALS_HEADER}: ${reason}. The request renders without ` +
        "forwarded locals. Further occurrences are not logged.",
    );
  }
  return { outcome: "ignore" };
}

/** @internal Test seam: forgets which problems were already logged. */
export function resetLocalsWarningsForTests(): void {
  loggedLocalsProblems.clear();
}

/**
 * Reads the locals the middleware compute forwarded, for the render to use.
 *
 * SIGNED, because this value arrives as a request header and a client can send
 * headers. Unauthenticated, it would be a privilege escalation: an attacker could
 * present `Astro.locals` of their choosing — `{"user":{"admin":true}}` — to a page
 * that trusts what middleware put there. The middleware compute signs the payload
 * with a key generated for this build and written into both bundles, and anything
 * that does not verify under that key is ignored (see ForwardedLocals).
 *
 * Astro defines no transport for locals across a middleware hop, so both ends are
 * ours: middleware serializes (see serializeLocals) and the render hands the result to
 * `app.render({ locals })` so `Astro.locals` reads what middleware wrote.
 */
export async function readForwardedLocals(
  request: Request,
): Promise<ForwardedLocals> {
  const raw = request.headers.get(LOCALS_HEADER);
  if (raw === null) return { outcome: "use", locals: undefined };
  if (raw === "") return { outcome: "ignore" };

  const key = await signingKey();
  if (key === null) {
    // This deployment runs middleware inside the render (classic mode) or has none,
    // so nothing here ever trusts the header.
    return ignoreLocals("this deployment has no middleware key");
  }

  const separator = raw.lastIndexOf(".");
  if (separator <= 0) return ignoreLocals("the value is malformed");
  const payload = Buffer.from(raw.slice(0, separator), "base64url").toString(
    "utf-8",
  );
  if (!signatureMatches(sign(payload, key), raw.slice(separator + 1))) {
    return ignoreLocals(
      "its signature does not verify under this build's key (a request routed " +
        "to an older or canary deployment, or a forged value)",
    );
  }

  try {
    const parsed = JSON.parse(payload);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return ignoreLocals("the value is not an object");
    }
    return { outcome: "use", locals: parsed as Record<string, unknown> };
  } catch {
    return ignoreLocals("the value is not valid JSON");
  }
}
