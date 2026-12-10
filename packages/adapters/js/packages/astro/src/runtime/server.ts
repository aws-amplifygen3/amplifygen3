import type { SSRManifest } from "astro";
import { App } from "astro/app";
import { once } from "node:events";

/** What the runtime needs from an Astro App; satisfied by `App` and by `createApp()`. */
export type AstroApp = Pick<App, "match" | "render">;
import { createServer, type IncomingMessage } from "node:http";
import { LOCALS_HEADER, readForwardedLocals } from "./astro-middleware.js";
import { readBundleFile } from "./bundle-files.js";

/**
 * Server runtime for the Amplify Astro adapter.
 *
 * Two entry modules build on this file:
 * - `entry.ts` (Astro >= 6, `entrypointResolution: "auto"`): obtains the
 *   App from `astro/app/entrypoint` and starts the server itself.
 * - this module (Astro 5, legacy resolution): Astro's generated entry calls
 *   `createExports(manifest)` and `start(manifest)`.
 *
 * `startServer()` binds HOST/PORT (set by the compute proxy) so the health
 * check can confirm the server is ready.
 */

/**
 * The app's prerendered 404 page, read once and cached. `null` means the app ships
 * none, or the file is not where it was expected.
 */
let notFoundPage: string | null | undefined;

/** The app's prerendered 500 page, read once and cached. */
let serverErrorPage: string | null | undefined;

/**
 * True for the one Astro failure that means "there is no page to render here": a
 * prerendered `404.astro` whose page function was stripped from the SSR bundle.
 *
 * Every OTHER exception propagates — a middleware failure on a missing path is a
 * server error and must surface as one, logged.
 */
function isMissingPageFunction(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    error.name === "FailedToFindPageMapSSR" ||
    /does not have a valid page function/i.test(error.message)
  );
}

/**
 * Handles a request that matched no route.
 *
 * Astro renders it unconditionally, because the answer to a miss belongs to the
 * framework: middleware runs for unmatched paths, so interception and rewrite
 * patterns depend on this call happening. Measured — `app.match("/blocked")` returns
 * NONE while `app.render` returns the middleware's own 403.
 *
 * Exceptions are NOT swallowed. A blanket catch here reported 404 for middleware
 * auth failures, rewrite errors and Astro bugs alike, and hid them from the logs,
 * which live on the 500 path.
 */
/** @internal Exported for testing only */
export async function renderUnmatched(
  app: AstroApp,
  request: Request,
): Promise<Response> {
  let astroResponse: Response;
  try {
    astroResponse = await app.render(request, renderOptions(request));
  } catch (error) {
    if (isMissingPageFunction(error)) return renderNotFound(request);
    throw error;
  }
  if (astroResponse.status !== 404) return astroResponse;
  return withAppNotFoundPage(request, astroResponse);
}

/**
 * Keeps Astro's 404 body, except in the two cases where it cannot serve the client:
 *
 *   - an EMPTY body, which is what Astro answers when it cannot reach the page at
 *     all, leaving the emitted `404.html` as the only artifact;
 *   - an HTML body for a client that named a concrete non-HTML type, since Astro has
 *     no way to know `/api/missing` wanted JSON.
 *
 * Only the 404 body is buffered — never a real page's — so streaming is unaffected.
 */
async function withAppNotFoundPage(
  request: Request,
  astroResponse: Response,
): Promise<Response> {
  const body = await astroResponse.text();
  if (body.trim() !== "") {
    const isHtml = (astroResponse.headers.get("content-type") ?? "").includes(
      "text/html",
    );
    if (isHtml && !wantsHtmlErrorPage(request)) {
      // Everything middleware put on the response is kept; only the body and its
      // content type change.
      const headers = new Headers(astroResponse.headers);
      headers.delete("content-length");
      headers.set("content-type", "text/plain;charset=UTF-8");
      return new Response("Not Found", {
        status: astroResponse.status,
        headers,
      });
    }
    return new Response(body, {
      status: astroResponse.status,
      headers: astroResponse.headers,
    });
  }

  // Substituting the BODY must not discard the response Astro built around it:
  // middleware runs for unmatched paths too, and anything it set — cookies,
  // security headers, cache directives — belongs on this response.
  const fallback = await renderNotFound(request);
  const headers = new Headers(astroResponse.headers);
  headers.delete("content-length");
  fallback.headers.forEach((value, key) => headers.set(key, value));
  return new Response(fallback.body, { status: fallback.status, headers });
}

/**
 * Answers Astro's own request for a prerendered error page from the bundle.
 *
 * Astro does not render a prerendered `404.astro`/`500.astro` — it FETCHES the
 * emitted HTML (`<base>/500.html`) and offers this hook so an adapter can serve it
 * from its own storage. Without the hook that fetch reached our own server, which
 * has no route for `/500.html`, so every server error answered with Astro's generic
 * "404: Not Found" page under a 500 status while the app's real `500.html` sat in
 * the bundle. Reading it from disk also keeps the error path off the network.
 *
 * Anything unrecognised falls through to Astro's default `fetch`.
 */
/** @internal Exported for testing only */
export async function fetchPrerenderedErrorPage(
  url: string,
): Promise<Response> {
  let filename: string | undefined;
  try {
    filename = new URL(url).pathname.split("/").pop();
  } catch {
    filename = undefined;
  }
  if (filename === "404.html" || filename === "500.html") {
    const page = await cachedErrorPage(filename);
    if (page !== null) {
      return new Response(page, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }
  }
  return fetch(url);
}

/**
 * Options every `app.render` call shares.
 *
 * `locals` is per-request: middleware runs in its own compute now, so anything it
 * put on `Astro.locals` arrives as a header and has to be handed back to the render
 * (see astro-middleware.ts). Astro defines no transport for this, so both ends are
 * ours.
 */
function renderOptions(request: Request) {
  return {
    addCookieHeader: true,
    prerenderedErrorPageFetch: fetchPrerenderedErrorPage,
    locals: localsOf(request),
  };
}

/** Astro's own channel for request-scoped locals, and where the gate leaves them. */
const LOCALS_SYMBOL = Symbol.for("astro.locals");

/**
 * Locals attached to this request, or undefined so Astro's default applies.
 */
function localsOf(request: Request): Record<string, unknown> | undefined {
  const attached = Reflect.get(request, LOCALS_SYMBOL) as unknown;
  return typeof attached === "object" &&
    attached !== null &&
    !Array.isArray(attached)
    ? (attached as Record<string, unknown>)
    : undefined;
}

/**
 * Admits or refuses a request based on the locals it presents, exactly once.
 *
 * Runs before anything is matched or rendered, and is the ONLY place the forwarded
 * header is verified — verifying again downstream would repeat the HMAC work and log
 * the same complaint twice per request.
 *
 * A forged header is refused with 403 rather than served without locals: it targets
 * exactly the trust a page places in middleware. A verified one is attached to the
 * request through Astro's own `astro.locals` symbol, MERGED over anything already
 * there, so an integration or a host that set locals keeps them.
 *
 * The header is then STRIPPED. It is signed, not encrypted, so leaving it on the
 * request would hand the serialized locals — session and user context — to any page,
 * endpoint or logger that reads incoming headers, and to anything the app forwards
 * them to. It is transport between two computes and has no business past this point.
 */
async function admitLocals(
  request: Request,
): Promise<{ refuse: Response } | { request: Request }> {
  const forwarded = await readForwardedLocals(request);
  if (forwarded.outcome === "refuse") {
    return { refuse: new Response("Forbidden", { status: 403 }) };
  }
  if (forwarded.locals === undefined) {
    // No header at all, which is every request on a classic-mode deployment: nothing
    // to attach and nothing to strip.
    return { request };
  }

  const existing = localsOf(request);
  const merged =
    existing === undefined
      ? forwarded.locals
      : { ...existing, ...forwarded.locals };

  const headers = new Headers(request.headers);
  headers.delete(LOCALS_HEADER);
  // `new Request(request, …)` keeps the method, body and the rest; only the headers
  // are replaced.
  const sanitized = new Request(request, { headers });
  Reflect.set(sanitized, LOCALS_SYMBOL, merged);
  return { request: sanitized };
}

/** Reads an error page once per process and remembers the answer, misses included. */
async function cachedErrorPage(
  filename: "404.html" | "500.html",
): Promise<string | null> {
  if (filename === "404.html") {
    if (notFoundPage === undefined)
      notFoundPage = await readErrorPage(filename);
    return notFoundPage;
  }
  if (serverErrorPage === undefined) {
    serverErrorPage = await readErrorPage(filename);
  }
  return serverErrorPage;
}

/**
 * Serves the app's own `404.html` for an unmatched request, or a bare 404 when the
 * app ships none.
 *
 * Reading the emitted file is the only option: Astro strips the page function for
 * prerendered routes, so asking the App to render `/404` cannot work. The build
 * copies the file next to the handler (see ComputeGenerator.copyErrorPages).
 *
 * Status is forced to 404 — the page's HTML carries none, and a soft-404 tells
 * crawlers a missing page exists.
 */
/** @internal Exported for testing only */
export async function renderNotFound(request?: Request): Promise<Response> {
  // An unmatched path names no route, so `Accept` is the only signal for whether an
  // HTML body can serve this client.
  if (!wantsHtmlErrorPage(request)) {
    return new Response("Not Found", { status: 404 });
  }

  const page = await cachedErrorPage("404.html");
  if (page === null) {
    return new Response("Not Found", { status: 404 });
  }
  return new Response(page, {
    status: 404,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

/** A parsed `Accept` entry: `application/json;q=0.8` -> type, subtype, q. */
interface MediaRange {
  type: string;
  subtype: string;
  q: number;
}

/**
 * How specifically a range names a type, which is the tie-break between two types
 * the client wants equally: `text/html` 2, `text/*` 1, `*\/*` 0.
 *
 * Plain constants rather than a `const enum`: this module is bundled into Astro's
 * server output by esbuild, which does not inline them.
 */
const SPECIFICITY_WILDCARD = 0;
const SPECIFICITY_SUBTYPE = 1;
const SPECIFICITY_EXACT = 2;

/** The types the branded error page is: an HTML document. */
const HTML_TYPES: ReadonlyArray<readonly [string, string]> = [
  ["text", "html"],
  ["application", "xhtml+xml"],
];

/**
 * Parses `Accept` into media ranges, keeping only entries that name a type.
 *
 * Unparseable `q` values fall back to 1, the RFC default, so a malformed parameter
 * cannot silently demote a type the client actually asked for.
 */
function parseAccept(header: string): MediaRange[] {
  const ranges: MediaRange[] = [];
  for (const entry of header.split(",")) {
    const [rawType, ...params] = entry.trim().split(";");
    const [type, subtype] = rawType.trim().toLowerCase().split("/");
    if (!type || !subtype) continue;
    let q = 1;
    for (const param of params) {
      const [name, value] = param.split("=");
      if (name?.trim().toLowerCase() !== "q") continue;
      const parsed = Number.parseFloat(value ?? "");
      if (Number.isFinite(parsed)) q = parsed;
    }
    ranges.push({ type, subtype, q });
  }
  return ranges;
}

/**
 * The client's preference for one media type: its quality and how specifically the
 * winning range named it.
 *
 * Per RFC 9110 the MOST SPECIFIC matching range decides the quality, which is what
 * makes `text/html;q=0, *\/*` mean "anything but HTML" rather than "HTML is fine".
 */
function preferenceFor(
  ranges: readonly MediaRange[],
  type: string,
  subtype: string,
): { q: number; specificity: number } {
  let best = { q: 0, specificity: -1 as number };
  for (const range of ranges) {
    const specificity =
      range.type === type && range.subtype === subtype
        ? SPECIFICITY_EXACT
        : range.type === type && range.subtype === "*"
          ? SPECIFICITY_SUBTYPE
          : range.type === "*" && range.subtype === "*"
            ? SPECIFICITY_WILDCARD
            : -1;
    if (specificity < 0) continue;
    if (
      specificity > best.specificity ||
      (specificity === best.specificity && range.q > best.q)
    ) {
      best = { q: range.q, specificity };
    }
  }
  // `specificity: -1` means no range named this type at all.
  return best;
}

/**
 * True unless the client asked for something more specific than HTML.
 *
 * Ordinary content negotiation, because both shortcuts have been wrong in
 * production. Requiring an affirmative `text/html` withheld the page from every real
 * page load: measured, the request our runtime answers for a miss is not always the
 * browser's — an intermediary re-fetches with a bare `Accept: *\/*`. Accepting the
 * mere PRESENCE of `*\/*` then handed a 4 KB HTML document to API clients, since
 * `application/json, text/plain, *\/*` is the axios default.
 *
 * So: compare the client's preference for HTML against its best preference for a
 * CONCRETE non-HTML type, by quality first and specificity second. A named type
 * beats a wildcard, a tie goes to HTML, and no concrete alternative at all is HTML.
 */
function wantsHtmlErrorPage(request?: Request): boolean {
  const accept = request?.headers.get("accept");
  if (accept === null || accept === undefined || accept.trim() === "") {
    return true;
  }

  const ranges = parseAccept(accept);
  if (ranges.length === 0) return true;

  // Specificity FIRST, then quality: `text/html;q=0, *\/*` rejects HTML, and letting
  // the wildcard's q=1 reach it through `application/xhtml+xml` would undo that.
  let html = { q: 0, specificity: -1 };
  for (const [type, subtype] of HTML_TYPES) {
    const preference = preferenceFor(ranges, type, subtype);
    if (
      preference.specificity > html.specificity ||
      (preference.specificity === html.specificity && preference.q > html.q)
    ) {
      html = preference;
    }
  }
  // HTML unacceptable — no matching range, or one that explicitly rejected it.
  if (html.q <= 0) return false;

  for (const range of ranges) {
    if (range.q <= 0) continue;
    if (range.type === "*" || range.subtype === "*") continue;
    if (
      HTML_TYPES.some(([type, subtype]) => {
        return range.type === type && range.subtype === subtype;
      })
    ) {
      continue;
    }
    // A concrete non-HTML type the client named: it wins on quality, or on
    // specificity when the qualities tie.
    if (range.q > html.q) return false;
    if (range.q === html.q && SPECIFICITY_EXACT > html.specificity) {
      return false;
    }
  }
  return true;
}

/**
 * Last-resort response for an error that escaped Astro's own handling.
 *
 * A backstop, not the primary path: Astro renders `500.astro` itself when an
 * on-demand route throws, so this covers a throw that reaches the adapter, where the
 * alternative is the platform's generic 500. The error is logged first, so a 500 is
 * never silent.
 */
/** @internal Exported for testing only */
export async function renderServerError(
  error: unknown,
  routeType?: string,
  request?: Request,
): Promise<Response> {
  console.error("[astro] unhandled error while rendering request:", error);

  if (!serveHtmlServerError(routeType, request)) {
    return new Response("Internal Server Error", { status: 500 });
  }

  const page = await cachedErrorPage("500.html");
  if (page === null) {
    return new Response("Internal Server Error", { status: 500 });
  }
  return new Response(page, {
    status: 500,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

/**
 * Whether a 500 carries the app's branded HTML page.
 *
 * A MATCHED route states its own contract and that wins: an endpoint gets a plain
 * body, a page gets the page. An UNMATCHED request names no route, so it falls back
 * to `Accept` — the same signal `renderNotFound` uses, so a miss that throws answers
 * in the same shape as a miss that does not.
 */
function serveHtmlServerError(routeType?: string, request?: Request): boolean {
  if (routeType === "endpoint") return false;
  if (routeType !== undefined) return true;
  return wantsHtmlErrorPage(request);
}

/**
 * Reads an error page from the compute bundle. A miss is not an error — an app
 * without the page simply gets the bare response.
 */
async function readErrorPage(filename: string): Promise<string | null> {
  return readBundleFile(filename);
}

/** Routes already warned about, bounded so a stream of unique paths cannot grow it. */
const WARNED_COOKIE_ROUTES_CAP = 100;
const warnedCookieRoutes = new Set<string>();

/**
 * Whether the edge cache would store this response if it set no cookie: a positive
 * `s-maxage` (what `Astro.cache.set()` emits) not overridden by `private`/`no-store`.
 */
function isEdgeCacheable(response: Response): boolean {
  const cacheControl = response.headers.get("cache-control");
  if (!cacheControl) return false;
  const directives = cacheControl
    .toLowerCase()
    .split(",")
    .map((d) => d.trim());
  if (directives.includes("private") || directives.includes("no-store")) {
    return false;
  }
  const sMaxAge = directives.find((d) => d.startsWith("s-maxage="));
  return sMaxAge !== undefined && Number(sMaxAge.slice("s-maxage=".length)) > 0;
}

/**
 * Says so, once per route, when a response asks to be cached but sets a cookie.
 *
 * The edge cache refuses to store a response carrying `Set-Cookie` — rightly, since
 * a cached cookie would be handed to every visitor — so such a route renders on
 * every request while looking configured for caching. Nothing else surfaces that:
 * the only symptom is `x-amplify-cache: Miss`, every time.
 *
 * @internal Exported for testing only
 */
export function warnIfCachedResponseSetsCookie(
  response: Response,
  route: string,
): void {
  if (response.headers.getSetCookie().length === 0) return;
  if (!isEdgeCacheable(response)) return;
  if (warnedCookieRoutes.has(route)) return;
  if (warnedCookieRoutes.size >= WARNED_COOKIE_ROUTES_CAP) return;
  warnedCookieRoutes.add(route);
  console.warn(
    `[astro] ${route} sets a cookie on a response marked cacheable ` +
      `(${response.headers.get("cache-control")}). The edge cache does not store ` +
      "responses that set cookies, so this route renders on every request. Set the " +
      "cookie on a route that is not cached, or stop caching this one.",
  );
}

/** @internal Exported for testing only */
export function resetCookieWarningsForTests(): void {
  warnedCookieRoutes.clear();
}

/** Fetch-style request handler over an Astro App. */
export function createHandler(app: AstroApp) {
  async function handler(incoming: Request): Promise<Response> {
    const admission = await admitLocals(incoming);
    if ("refuse" in admission) return admission.refuse;
    const request = admission.request;

    const routeData = app.match(request);
    const response = await respond(request, routeData);
    warnIfCachedResponseSetsCookie(
      response,
      routeData?.route ?? new URL(request.url).pathname,
    );
    return response;
  }

  async function respond(
    request: Request,
    routeData: ReturnType<AstroApp["match"]>,
  ): Promise<Response> {
    if (routeData) {
      try {
        // A matched route owns its own response, 404s included: an endpoint that
        // answers 404 with a JSON body must keep it.
        return await app.render(request, {
          routeData,
          ...renderOptions(request),
        });
      } catch (error) {
        return renderServerError(error, routeData.type);
      }
    }

    try {
      return await renderUnmatched(app, request);
    } catch (error) {
      // A failure while handling a miss is still a server failure: 500, logged.
      // The request is passed because there is no route type on a miss — it is
      // the only thing that says whether an HTML body is wanted.
      return renderServerError(error, undefined, request);
    }
  }

  return handler;
}

/** Legacy (Astro 5) adapter API. */
export function createExports(manifest: SSRManifest) {
  const handler = createHandler(new App(manifest));
  return { handler, default: handler };
}

/** Legacy (Astro 5) adapter API; Astro's generated entry calls this. */
export function start(manifest: SSRManifest) {
  startServer(new App(manifest));
}

/** HTTP server on HOST/PORT that serves requests through {@link createHandler}. */
export function startServer(app: AstroApp) {
  const handler = createHandler(app);
  const host = process.env.HOST || "localhost";
  const port = parseInt(process.env.PORT || "3000", 10);

  const server = createServer(async (req: IncomingMessage, res) => {
    const disconnected = new AbortController();
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const onDisconnect = () => {
      if (res.writableEnded) return;
      disconnected.abort();
      // A producer's cleanup can reject; it must not escape the request.
      void reader?.cancel().catch(() => {});
    };
    res.on("close", onDisconnect);
    res.on("error", onDisconnect);
    try {
      const protocol =
        (req.headers["x-forwarded-proto"] as string | undefined) ?? "http";
      const authority =
        (req.headers["x-forwarded-host"] as string | undefined) ||
        `${host}:${port}`;
      const url = new URL(req.url ?? "/", `${protocol}://${authority}`);

      const headers: Record<string, string> = {};
      for (const [key, value] of Object.entries(req.headers)) {
        if (value) {
          headers[key] = Array.isArray(value) ? value.join(", ") : value;
        }
      }

      let body: Buffer | null = null;
      if (req.method !== "GET" && req.method !== "HEAD") {
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
        }
        body = Buffer.concat(chunks);
      }

      const response = await handler(
        new Request(url.toString(), {
          method: req.method ?? "GET",
          headers,
          body,
        }),
      );

      // The client may have left while Astro was preparing its response.
      if (res.destroyed) {
        await response.body?.cancel().catch(() => {});
        return;
      }

      // Preserve multiple Set-Cookie values.
      const responseHeaders: Record<string, string | string[]> = {};
      response.headers.forEach((value, key) => {
        if (key.toLowerCase() === "set-cookie") return;
        responseHeaders[key] = value;
      });
      const cookies = response.headers.getSetCookie();
      if (cookies.length) {
        responseHeaders["set-cookie"] = cookies;
      }
      res.writeHead(response.status, responseHeaders);

      if (response.body) {
        reader = response.body.getReader();
        try {
          while (!disconnected.signal.aborted) {
            const { done, value } = await reader.read();
            if (done || disconnected.signal.aborted) break;
            if (!res.write(value)) {
              await once(res, "drain", { signal: disconnected.signal });
            }
          }
        } finally {
          reader.releaseLock();
          reader = undefined;
        }
      }
      if (!res.destroyed) res.end();
    } catch (err) {
      if (disconnected.signal.aborted) return;
      console.error("Request error:", err);
      if (res.destroyed) return;
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "text/plain" });
        res.end("Internal Server Error");
      } else {
        res.end();
      }
    } finally {
      res.off("close", onDisconnect);
      res.off("error", onDisconnect);
    }
  });

  server.listen(port, host);
}
