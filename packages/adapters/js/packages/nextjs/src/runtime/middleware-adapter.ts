export { withNextConfig } from "./i18n-middleware.js";

interface AmplifyMiddlewareResponse {
  status: number;
  headers: Headers;
}

/**
 * The two invocation contracts a Next.js-built middleware/proxy default export
 * can use:
 *
 * - `web`: the Web-standard contract `(request: Request) => Response`. Produced
 *   by the opennext `edgeFunctionHandler` wrapper (ESM path).
 * - `adapter`: the Next-compiled contract `({ request }) => { response,
 *   waitUntil }`. Produced by Turbopack/Next 16 `proxy` output (CJS path),
 *   where the compiled function reads `arg.request.url` and returns the
 *   response wrapped in an object alongside a `waitUntil` promise.
 */
export type MiddlewareFn =
  | ((request: Request) => Promise<Response> | Response)
  | ((arg: { request: Request; page?: string }) => Promise<ProxyResult>);

interface ProxyResult {
  response?: Response | null;
  waitUntil?: Promise<unknown>;
}

type ResponseType = "redirect" | "rewrite" | "next" | "earlyResponse";

export function detectResponseType(response: Response): ResponseType {
  const status = response.status;
  const hasLocation = response.headers.has("Location");
  if (hasLocation && status >= 300 && status < 400) {
    return "redirect";
  }

  if (response.headers.has("x-middleware-rewrite")) {
    return "rewrite";
  }

  if (response.headers.get("x-middleware-next") === "1") {
    return "next";
  }

  return "earlyResponse";
}

export function translateRedirect(
  response: Response,
  isDataRequest = false,
  basePath = "",
): AmplifyMiddlewareResponse {
  const headers = new Headers();
  headers.set("x-amplify-middleware-result", "earlyResponse");

  const location = response.headers.get("Location");
  if (location) {
    headers.set("Location", location);
  }

  response.headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    // `set-cookie` is copied separately: it is the one header that can legally
    // repeat, and `headers.set` would keep only the last value.
    if (lower === "location" || lower === "set-cookie") return;
    if (lower.startsWith("x-middleware-")) return;
    headers.set(
      key,
      isDataRequest && lower === "x-nextjs-redirect"
        ? nextDataPathToPagePath(value, basePath)
        : value,
    );
  });

  for (const cookie of getSetCookies(response)) {
    headers.append("set-cookie", cookie);
  }

  return { status: response.status, headers };
}

export function translateRewrite(
  response: Response,
  requestHeaders?: Headers,
): AmplifyMiddlewareResponse {
  const headers = new Headers();
  headers.set("x-amplify-middleware-result", "modifiedRequest");

  const rewriteUrl = response.headers.get("x-middleware-rewrite");
  if (rewriteUrl) {
    const parsed = new URL(rewriteUrl, "http://localhost");
    const uri = parsed.pathname + parsed.search;
    headers.set("x-amplify-middleware-req-uri", uri);
  }

  const reqHeaders = extractRequestHeaderOps(response, requestHeaders);
  const resHeaders = extractResponseHeaderOps(response);
  const cookieOps = extractCookieOps(response);
  const headerOps = encodeHeaderOperations(reqHeaders, resHeaders, cookieOps);
  headerOps.forEach((value, key) => headers.set(key, value));

  return { status: 200, headers };
}

type HeaderOp = {
  op: "append" | "remove" | "set" | "delete";
  value: string;
};

/** Writes one header operation as directives and returns the next sequence number. */
function encodeHeaderOperation(
  headers: Headers,
  prefix: "x-amplify-middleware-req" | "x-amplify-middleware-res",
  seq: number,
  key: string,
  { op, value }: HeaderOp,
): number {
  if (op === "delete") {
    headers.set(`${prefix}-${seq}-header-set-${key}`, "");
    headers.set(`${prefix}-${seq + 1}-header-remove-${key}`, "");
    return seq + 2;
  }
  headers.set(`${prefix}-${seq}-header-${op}-${key}`, value);
  return seq + 1;
}

export function encodeHeaderOperations(
  reqHeaders: Map<string, HeaderOp>,
  resHeaders: Map<string, HeaderOp>,
  cookieOps: Array<{ op: "append"; value: string }> = [],
): Headers {
  const headers = new Headers();
  let seq = 0;

  for (const [key, headerOp] of reqHeaders) {
    seq = encodeHeaderOperation(
      headers,
      "x-amplify-middleware-req",
      seq,
      key,
      headerOp,
    );
  }

  for (const [key, headerOp] of resHeaders) {
    seq = encodeHeaderOperation(
      headers,
      "x-amplify-middleware-res",
      seq,
      key,
      headerOp,
    );
  }

  for (const { value } of cookieOps) {
    headers.set(
      `x-amplify-middleware-res-${seq}-header-append-Set-Cookie`,
      value,
    );
    seq++;
  }

  return headers;
}

/**
 * Request headers that describe the connection and that the platform sets
 * itself. A second Host or Content-Length is a malformed request, and the
 * forwarded headers carry the viewer's origin the compute relies on, so none
 * of them is ever forwarded as an operation.
 */
const PLATFORM_REQUEST_HEADERS = new Set([
  "host",
  "content-length",
  "content-encoding",
  "transfer-encoding",
  "connection",
  "x-deployment-id",
  "x-project-id",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-forwarded-for",
  "x-forwarded-port",
]);

// `x-amplify-*` is the platform's own namespace. The router rejects any
// middleware edit to a name it reserves, so this check only saves emitting a
// directive the router would drop.
function isPlatformOwned(name: string): boolean {
  return PLATFORM_REQUEST_HEADERS.has(name) || name.startsWith("x-amplify-");
}

function extractRequestHeaderOps(
  response: Response,
  requestHeaders?: Headers,
): Map<string, HeaderOp> {
  const reqHeaders = new Map<string, HeaderOp>();

  // `response.cookies.set(...)` in middleware makes Next stamp the full cookie
  // jar onto the response as `x-middleware-set-cookie`. Next's server reads that
  // header off the *request* to merge the new values into `cookies()`, so it has
  // to be forwarded downstream — otherwise a cookie written in middleware is
  // invisible to the render it is guarding on that same request.
  const setCookie = response.headers.get("x-middleware-set-cookie");
  if (setCookie) {
    reqHeaders.set("x-middleware-set-cookie", { op: "set", value: setCookie });
  }

  // `NextResponse.next({ request: { headers } })` lists EVERY header of the new
  // request in `x-middleware-override-headers`, not just the changed ones. Only
  // a header whose value differs from the incoming request becomes an
  // operation; replaying the unchanged ones would duplicate them.
  const overrideHeadersRaw = response.headers.get(
    "x-middleware-override-headers",
  );
  if (!overrideHeadersRaw) return reqHeaders;

  const overriddenNames = overrideHeadersRaw
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter((h) => h.length > 0);

  for (const name of overriddenNames) {
    if (isPlatformOwned(name)) continue;
    const value = response.headers.get(`x-middleware-request-${name}`);
    const current = requestHeaders?.get(name) ?? null;
    if (value === current) continue;
    if (value !== null) {
      reqHeaders.set(name, { op: "set", value });
    } else if (current !== null) {
      reqHeaders.set(name, { op: "delete", value: "" });
    }
  }

  // Headers present on the incoming request but absent from the override list
  // were deleted by the middleware.
  if (requestHeaders) {
    const kept = new Set(overriddenNames);
    requestHeaders.forEach((_value, name) => {
      const lower = name.toLowerCase();
      if (isPlatformOwned(lower) || kept.has(lower)) return;
      if (lower.startsWith("x-middleware-")) return;
      reqHeaders.set(lower, { op: "delete", value: "" });
    });
  }

  return reqHeaders;
}

function extractResponseHeaderOps(response: Response): Map<string, HeaderOp> {
  const resHeaders = new Map<string, HeaderOp>();

  // A header the middleware sets replaces the one the origin sends, as it does
  // in Next.js. Only Set-Cookie may repeat; extractCookieOps appends it.
  response.headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (lower.startsWith("x-middleware-")) return;
    if (lower === "set-cookie") return;
    resHeaders.set(key, { op: "set", value });
  });

  return resHeaders;
}

/** Reads every Set-Cookie value off a response, preserving one entry per cookie. */
function getSetCookies(response: Response): string[] {
  if (typeof response.headers.getSetCookie === "function") {
    return response.headers.getSetCookie().filter((cookie) => cookie);
  }

  const raw = response.headers.get("set-cookie");
  if (!raw) return [];
  return raw.split(/,(?=\s*\w+=)/).map((cookie) => cookie.trim());
}

function extractCookieOps(
  response: Response,
): Array<{ op: "append"; value: string }> {
  return getSetCookies(response).map((value) => ({
    op: "append" as const,
    value,
  }));
}

/**
 * An early response is relayed to the client as-is, body included: a
 * `new NextResponse("blocked", { status: 401 })` must arrive with its text.
 * The body stream is passed through, not buffered.
 */
function buildEarlyResponse(
  status: number,
  responseHeaders?: Headers,
  body: ReadableStream<Uint8Array> | null = null,
): Response {
  const headers = new Headers(responseHeaders);
  headers.set("x-amplify-middleware-result", "earlyResponse");
  return new Response(body, { status, headers });
}

export function translateNext(
  response: Response,
  requestHeaders?: Headers,
): AmplifyMiddlewareResponse {
  const reqHeaders = extractRequestHeaderOps(response, requestHeaders);
  const resHeaders = extractResponseHeaderOps(response);
  const cookieOps = extractCookieOps(response);

  const hasModifications =
    reqHeaders.size > 0 || resHeaders.size > 0 || cookieOps.length > 0;

  if (!hasModifications) {
    const headers = new Headers();
    headers.set("x-amplify-middleware-result", "unmodifiedRequest");
    return { status: 200, headers };
  }

  const headers = encodeHeaderOperations(reqHeaders, resHeaders, cookieOps);
  headers.set("x-amplify-middleware-result", "modifiedRequest");

  return { status: 200, headers };
}

/** Flattens a `Headers` into the plain record shape Next's edge adapter expects. */
function toHeaderRecord(headers: Headers): Record<string, string> {
  const record: Record<string, string> = {};
  headers.forEach((value, key) => {
    record[key] = value;
  });
  return record;
}

/**
 * `Headers` members that must keep resolving to `Headers` behaviour rather than
 * to a same-named header value. Real header field names never collide with
 * these, and middleware calling `headers.get(...)` has to keep working.
 */
const HEADERS_MEMBERS = new Set([
  "append",
  "delete",
  "entries",
  "forEach",
  "get",
  "getSetCookie",
  "has",
  "keys",
  "set",
  "values",
]);

/**
 * Returns a `Headers` view that is also safe to spread or enumerate.
 *
 * Next-compiled middleware entries rebuild the request headers with
 * `Object.entries(request.headers)`, which yields nothing for a real `Headers`
 * instance. Wrapper-style middleware — anything that accepts a `Request` and
 * forwards `{ ...request }` into the Next entry, as OpenNext's
 * `edgeFunctionHandler` does — routes our request through that code, so the
 * value exposed as `request.headers` has to answer to both APIs: `Headers`
 * methods for middleware that reads headers directly, and own enumerable
 * entries for code that enumerates them. A plain `Headers` satisfies only the
 * first, and the loss is silent: no error, just an empty header set.
 */
function createEnumerableHeaders(headers: Headers): Headers {
  return new Proxy(toHeaderRecord(headers), {
    get(target, prop, receiver) {
      if (typeof prop === "string" && HEADERS_MEMBERS.has(prop)) {
        const member = Reflect.get(headers, prop) as unknown;
        return typeof member === "function" ? member.bind(headers) : member;
      }
      if (prop === Symbol.iterator) {
        return headers[Symbol.iterator].bind(headers);
      }
      return Reflect.get(target, prop, receiver);
    },
    has(target, prop) {
      if (typeof prop === "string" && HEADERS_MEMBERS.has(prop)) return true;
      return Reflect.has(target, prop);
    },
  }) as unknown as Headers;
}

/**
 * Builds the `Request` handed to web-contract middleware. It stays a real
 * `Request` (so `instanceof`, `NextRequest` construction, and `headers.get()`
 * all work) but exposes `url`, `method`, and `headers` as own enumerable,
 * writable properties so a wrapper that spreads it — or mutates `url`, as the
 * Next-compiled entry does — sees them.
 */
function createSpreadableRequest(
  url: string,
  method: string,
  headers: Headers,
  body: ReadableStream<Uint8Array> | null,
): Request {
  const hasBody = body !== null && method !== "GET" && method !== "HEAD";
  const init: RequestInit & { duplex?: "half" } = {
    method,
    headers,
    ...(hasBody ? { body, duplex: "half" } : {}),
  };
  const request = new Request(url, init);
  const own = (value: unknown): PropertyDescriptor => ({
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
  Object.defineProperties(request, {
    url: own(url),
    method: own(method),
    headers: own(createEnumerableHeaders(headers)),
  });
  return request;
}

/**
 * Identifies a `ProxyResult` (the Next-compiled adapter contract return value):
 * an object exposing a `response` and/or `waitUntil`, as opposed to a
 * Web-standard `Response`.
 */
function isProxyResult(value: unknown): value is ProxyResult {
  return (
    typeof value === "object" &&
    value !== null &&
    !(value instanceof Response) &&
    ("response" in value || "waitUntil" in value)
  );
}

/**
 * Invokes the built middleware/proxy default export, normalizing across the two
 * possible invocation contracts (see {@link MiddlewareFn}) into a single
 * `Response | null`.
 *
 * When `contract` is `"web"` or `"adapter"`, that contract is used directly.
 * When `"auto"` (the default), the Web-standard contract is attempted first and
 * the Next adapter contract is used as a fallback when the function signals it
 * expected the `{ request }` argument shape (e.g. a Next 16 `proxy` build that
 * synchronously reads `arg.request.url`).
 */
async function invokeMiddleware(
  middleware: MiddlewareFn,
  nextRequest: Request,
  contract: MiddlewareContract,
): Promise<Response | null> {
  const callWeb = async (): Promise<Response | null> => {
    const result = await (
      middleware as (request: Request) => Promise<Response> | Response
    )(nextRequest);
    return result ?? null;
  };

  const callAdapter = async (): Promise<Response | null> => {
    // The Next-compiled proxy mutates `arg.request.url` (e.g. stripping a
    // `.rsc` suffix), so the request must be a plain, mutable object rather
    // than a `Request` instance whose `url` is a getter-only property.
    //
    // It also rebuilds headers via `Object.entries(arg.request.headers)`,
    // which yields nothing for a `Headers` instance — so headers must be
    // passed as a plain object or every request header is silently dropped.
    const adapterRequest = {
      url: nextRequest.url,
      method: nextRequest.method,
      headers: toHeaderRecord(nextRequest.headers),
      body:
        nextRequest.body === null
          ? null
          : new Uint8Array(await nextRequest.arrayBuffer()),
    };
    const result = await (
      middleware as (arg: {
        request: unknown;
        page?: string;
      }) => Promise<ProxyResult>
    )({ request: adapterRequest, page: "" });
    return result?.response ?? null;
  };

  if (contract === "web") {
    return callWeb();
  }
  if (contract === "adapter") {
    return callAdapter();
  }

  // Auto-detect: the Next-compiled proxy reads `arg.request.url` as its first
  // statement, so passing a bare Request throws synchronously before any side
  // effects, making a fallback to the adapter contract safe.
  try {
    const result = await callWeb();
    if (isProxyResult(result)) {
      return result.response ?? null;
    }
    return result;
  } catch (err) {
    if (
      err instanceof TypeError &&
      /reading 'url'|Cannot read propert/.test(err.message) &&
      !nextRequest.bodyUsed &&
      nextRequest.body?.locked !== true
    ) {
      return callAdapter();
    }
    throw err;
  }
}

export type MiddlewareContract = "web" | "adapter" | "auto";

const INTERNAL_REQUEST_HEADERS = [
  "x-now-route-matches",
  "x-matched-path",
  "x-nextjs-data",
  "x-next-resume-state-length",
  "next-resume",
];

const CLIENT_PREFETCH_HEADER = "x-middleware-prefetch";

const NEXT_DATA_MARKER = "/_next/data/";
const NEXT_DATA_SUFFIX = ".json";
const MAX_NEXT_DATA_PATH_LENGTH = 4096;

function isNextDataPathAt(pathname: string, markerIndex: number): boolean {
  const buildStart = markerIndex + NEXT_DATA_MARKER.length;
  const buildEnd = pathname.indexOf("/", buildStart);
  if (buildEnd <= buildStart) {
    return false;
  }
  const pageLength = pathname.length - (buildEnd + 1);
  return (
    pageLength > NEXT_DATA_SUFFIX.length && pathname.endsWith(NEXT_DATA_SUFFIX)
  );
}

export function isNextDataUrl(url: string, basePath = ""): boolean {
  const pathname = new URL(url).pathname;
  if (
    pathname.length > MAX_NEXT_DATA_PATH_LENGTH ||
    !pathname.startsWith(`${basePath}${NEXT_DATA_MARKER}`)
  ) {
    return false;
  }
  return isNextDataPathAt(pathname, basePath.length);
}

/**
 * Next adds the build id and `.json` back onto a redirect target when the
 * request was a data URL. `next start` hands middleware the page URL instead,
 * so `x-nextjs-redirect` there is the page path the client navigates to.
 */
export function nextDataPathToPagePath(target: string, basePath = ""): string {
  if (!target.startsWith("/")) {
    return target;
  }
  const queryStart = target.search(/[?#]/);
  const pathname = queryStart === -1 ? target : target.slice(0, queryStart);
  const suffix = queryStart === -1 ? "" : target.slice(queryStart);
  for (const prefix of [basePath, ""]) {
    if (
      !pathname.startsWith(`${prefix}${NEXT_DATA_MARKER}`) ||
      !isNextDataPathAt(pathname, prefix.length)
    ) {
      continue;
    }
    const buildEnd = pathname.indexOf(
      "/",
      prefix.length + NEXT_DATA_MARKER.length,
    );
    const page = pathname.slice(
      buildEnd,
      pathname.length - NEXT_DATA_SUFFIX.length,
    );
    if (page === "/index") {
      return `${prefix === "" ? "/" : prefix}${suffix}`;
    }
    return `${prefix}${page}${suffix}`;
  }
  return target;
}

function withPageRedirectTarget(
  source: Headers,
  isDataRequest: boolean,
  basePath: string,
): Headers {
  const target = source.get("x-nextjs-redirect");
  if (!isDataRequest || target === null) {
    return source;
  }
  const headers = new Headers(source);
  headers.set("x-nextjs-redirect", nextDataPathToPagePath(target, basePath));
  return headers;
}

export function sanitizeRequestHeaders(
  url: string,
  source: Headers,
  basePath = "",
): Headers {
  const headers = new Headers(source);
  for (const name of Array.from(headers.keys())) {
    if (name.startsWith("x-middleware-") && name !== CLIENT_PREFETCH_HEADER) {
      headers.delete(name);
    }
  }
  for (const name of INTERNAL_REQUEST_HEADERS) {
    headers.delete(name);
  }
  if (isNextDataUrl(url, basePath)) {
    headers.set("x-nextjs-data", "1");
  }
  return headers;
}

export function createHandler(
  middleware: MiddlewareFn,
  options: { contract?: MiddlewareContract; basePath?: string } = {},
): (request: Request) => Promise<Response> {
  const contract = options.contract ?? "auto";
  const basePath = options.basePath ?? "";
  return async (request: Request): Promise<Response> => {
    try {
      const requestHeaders = sanitizeRequestHeaders(
        request.url,
        request.headers,
        basePath,
      );
      const nextRequest = createSpreadableRequest(
        request.url,
        request.method,
        requestHeaders,
        request.body,
      );

      const isDataRequest = isNextDataUrl(request.url, basePath);
      const response = await invokeMiddleware(
        middleware,
        nextRequest,
        contract,
      );

      if (response == null) {
        return new Response(null, {
          status: 200,
          headers: { "x-amplify-middleware-result": "unmodifiedRequest" },
        });
      }

      const responseType = detectResponseType(response);

      switch (responseType) {
        case "redirect": {
          const result = translateRedirect(response, isDataRequest, basePath);
          return new Response(null, result);
        }
        case "rewrite": {
          const result = translateRewrite(response, requestHeaders);
          return new Response(null, result);
        }
        case "next": {
          const result = translateNext(response, requestHeaders);
          return new Response(null, result);
        }
        case "earlyResponse": {
          return buildEarlyResponse(
            response.status,
            withPageRedirectTarget(response.headers, isDataRequest, basePath),
            response.body,
          );
        }
      }
    } catch (err) {
      console.error("[middleware-adapter] Middleware execution failed:", err);
      return buildEarlyResponse(500);
    }
  };
}
