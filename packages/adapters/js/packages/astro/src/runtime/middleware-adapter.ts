/**
 * Middleware adapter for Astro.
 *
 * Translates between the Astro middleware Fetch API contract
 * (Request → Response) and the Amplify middleware protocol headers.
 *
 * Ported from the OpenNext middleware-adapter.ts — Astro middleware
 * uses the same Fetch API contract so the translation logic is identical.
 */

import { copyClientAddress } from "./client-address.js";

interface AmplifyMiddlewareResponse {
  status: number;
  headers: Headers;
}

export type MiddlewareFn = (request: Request) => Promise<Response> | Response;

type ResponseType = "redirect" | "rewrite" | "next" | "earlyResponse";

/**
 * How the runner reports the method of a replacement `Request`.
 *
 * Deliberately NOT under `x-middleware-request-`: that prefix is the request-header
 * namespace, and a rewritten Request carrying a header called `method` would write the
 * same name twice — one silently winning over the other, with a header value able to
 * reach the router as the request's method.
 *
 * Shared rather than spelled out at both ends, because a directive only one side knows
 * about is dropped without a word. That is exactly how the method used to be lost.
 */
export const REWRITE_METHOD_HEADER = "x-middleware-rewrite-method";

/** The `x-middleware-*` directives this translator acts on. See warnUnhandledDirectives. */
const HANDLED_DIRECTIVES = new Set([
  "x-middleware-next",
  "x-middleware-rewrite",
  "x-middleware-override-headers",
  REWRITE_METHOD_HEADER,
]);

const DIRECTIVE_PREFIX = "x-middleware-";
const REQUEST_HEADER_PREFIX = "x-middleware-request-";

/**
 * An RFC 9110 method token.
 *
 * The router answers 500 for the whole request when it cannot parse this value, so a
 * malformed one is dropped here: a rewrite that loses its method is a smaller failure
 * than a page that will not load.
 */
const HTTP_METHOD_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/**
 * Detect the type of middleware response based on headers and status code.
 *
 * - redirect: Location header + 3xx status
 * - rewrite: x-middleware-rewrite header present
 * - next: x-middleware-next: 1
 * - earlyResponse: anything else
 */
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

/**
 * Translate a redirect response into Amplify protocol headers.
 * Produces earlyResponse with the Location header preserved.
 */
export function translateRedirect(
  response: Response,
): AmplifyMiddlewareResponse {
  const headers = new Headers();
  headers.set("x-amplify-middleware-result", "earlyResponse");

  const location = response.headers.get("Location");
  if (location) {
    headers.set("Location", location);
  }

  // Copy non-middleware, non-location headers. `set-cookie` is handled
  // separately: it is the one header that can legally repeat, and `headers.set`
  // would keep only the last value.
  response.headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (lower === "location" || lower === "set-cookie") return;
    if (lower.startsWith("x-middleware-")) return;
    headers.set(key, value);
  });

  for (const { value } of extractCookieOps(response)) {
    headers.append("set-cookie", value);
  }

  return { status: response.status, headers };
}

/**
 * Translate a rewrite response into Amplify protocol headers.
 * Produces modifiedRequest with x-amplify-middleware-req-uri set to the rewritten path.
 */
export function translateRewrite(
  response: Response,
): AmplifyMiddlewareResponse {
  const headers = new Headers();
  headers.set("x-amplify-middleware-result", "modifiedRequest");

  const rewriteUrl = response.headers.get("x-middleware-rewrite");
  if (rewriteUrl) {
    const parsed = new URL(rewriteUrl, "http://localhost");
    const uri = parsed.pathname + parsed.search;
    headers.set("x-amplify-middleware-req-uri", uri);
  }

  // A replacement `Request` carries its own method, and classic Astro honours it — it
  // adopts the whole object (`this.request = payload` in render-context). Without this
  // the render was reached with the ORIGINAL verb, so a rewrite onto a POST-only
  // endpoint answered as though the route did not exist.
  const method = response.headers.get(REWRITE_METHOD_HEADER);
  if (method) {
    if (HTTP_METHOD_TOKEN.test(method)) {
      headers.set("x-amplify-middleware-req-method", method);
    } else {
      console.error(
        `[middleware-adapter] ignoring rewritten request method "${method}": not a ` +
          "valid HTTP method token, and the router answers 500 for one it cannot parse.",
      );
    }
  }

  const reqHeaders = extractRequestHeaderOps(response);
  const resHeaders = extractResponseHeaderOps(response);
  const cookieOps = extractCookieOps(response);
  const headerOps = encodeHeaderOperations(reqHeaders, resHeaders, cookieOps);
  headerOps.forEach((value, key) => headers.set(key, value));

  return { status: 200, headers };
}

type HeaderOp = { op: "append" | "set" | "delete"; value: string };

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

/**
 * Encode request/response header operations and cookie operations
 * into Amplify protocol headers with monotonically increasing sequence numbers.
 */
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
 * Request headers middleware cannot edit: the connection and framing headers
 * and the forwarded-origin headers. A replacement `Request` that carries none
 * of them is not asking for them to be removed, so none is ever forwarded as an
 * operation.
 */
const NON_EDITABLE_REQUEST_HEADERS = new Set([
  "host",
  "content-length",
  "content-encoding",
  "transfer-encoding",
  "connection",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-forwarded-for",
  "x-forwarded-port",
]);

/**
 * Extract request header operations from the middleware response.
 * Uses x-middleware-override-headers to determine which headers were modified,
 * and x-middleware-request-{name} for the new values.
 */
export function extractRequestHeaderOps(
  response: Response,
): Map<string, HeaderOp> {
  const reqHeaders = new Map<string, HeaderOp>();

  const overrideHeadersRaw = response.headers.get(
    "x-middleware-override-headers",
  );
  if (!overrideHeadersRaw) return reqHeaders;

  const overriddenNames = overrideHeadersRaw
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter((h) => h.length > 0);

  for (const name of overriddenNames) {
    if (NON_EDITABLE_REQUEST_HEADERS.has(name)) {
      continue;
    }
    const value = response.headers.get(`x-middleware-request-${name}`);
    if (value !== null) {
      reqHeaders.set(name, { op: "set", value });
    } else if (!name.startsWith("x-amplify-")) {
      reqHeaders.set(name, { op: "delete", value: "" });
    }
  }

  return reqHeaders;
}

/**
 * Extract response header operations from the middleware response.
 * Each non-middleware, non-cookie header replaces the value the origin sends;
 * Set-Cookie may repeat and is appended by extractCookieOps.
 */
export function extractResponseHeaderOps(
  response: Response,
): Map<string, HeaderOp> {
  const resHeaders = new Map<string, HeaderOp>();

  response.headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (lower.startsWith("x-middleware-")) return;
    if (lower === "set-cookie") return;
    resHeaders.set(key, { op: "set", value });
  });

  return resHeaders;
}

/**
 * Extract Set-Cookie operations from the middleware response.
 * Uses getSetCookie() when available (Node 20+), with a best-effort
 * fallback for older environments.
 */
export function extractCookieOps(
  response: Response,
): Array<{ op: "append"; value: string }> {
  const cookies: Array<{ op: "append"; value: string }> = [];

  if (typeof response.headers.getSetCookie === "function") {
    for (const cookie of response.headers.getSetCookie()) {
      if (cookie) {
        cookies.push({ op: "append", value: cookie });
      }
    }
  } else {
    // Best-effort fallback for environments without getSetCookie (pre-Node 20).
    // The regex may mis-split on edge-case cookie values containing commas
    // followed by key=value-like patterns, but this path is unlikely on Node 20+.
    const raw = response.headers.get("set-cookie");
    if (raw) {
      for (const cookie of raw.split(/,(?=\s*\w+=)/)) {
        cookies.push({ op: "append", value: cookie.trim() });
      }
    }
  }

  return cookies;
}

/**
 * Build an early response with the given status, headers and body.
 * Sets x-amplify-middleware-result to "earlyResponse".
 *
 * The BODY is carried, not dropped: middleware that answers a request itself owns the
 * whole response, and the router passes the body through. Dropping it delivered an empty
 * 403 for `return new Response("Forbidden", { status: 403 })`.
 */
function buildEarlyResponse(
  status: number,
  responseHeaders?: Headers,
  body?: ArrayBuffer | string | null,
): Response {
  const headers = new Headers(responseHeaders);
  headers.set("x-amplify-middleware-result", "earlyResponse");
  return new Response(body ?? null, { status, headers });
}

/**
 * Translate a "next" (passthrough) response into Amplify protocol headers.
 * If no modifications were made, produces unmodifiedRequest.
 * If header modifications are present, produces modifiedRequest with encoded ops.
 */
export function translateNext(response: Response): AmplifyMiddlewareResponse {
  const reqHeaders = extractRequestHeaderOps(response);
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

/**
 * Complains about a directive nothing here acts on.
 *
 * The runner and this translator are two halves of one private protocol, and a directive
 * only one half knows about has no effect and no symptom — the rewritten method was
 * emitted, dropped here, and looked like working code from both sides. A request-header
 * directive counts as handled only when `x-middleware-override-headers` names it, which
 * is the condition the extractor actually applies.
 */
function warnUnhandledDirectives(response: Response): void {
  const overridden = new Set(
    (response.headers.get("x-middleware-override-headers") ?? "")
      .split(",")
      .map((name) => name.trim().toLowerCase())
      .filter((name) => name.length > 0),
  );

  const unhandled: string[] = [];
  response.headers.forEach((_value, key) => {
    const lower = key.toLowerCase();
    if (!lower.startsWith(DIRECTIVE_PREFIX)) return;
    if (HANDLED_DIRECTIVES.has(lower)) return;
    if (
      lower.startsWith(REQUEST_HEADER_PREFIX) &&
      overridden.has(lower.slice(REQUEST_HEADER_PREFIX.length))
    ) {
      return;
    }
    unhandled.push(lower);
  });

  if (unhandled.length > 0) {
    console.warn(
      `[middleware-adapter] no translation for ${unhandled.join(", ")}; ` +
        "the directive reaches neither the router nor the render.",
    );
  }
}

/**
 * Create a handler that wraps an Astro middleware function and translates
 * its Fetch API responses into Amplify middleware protocol responses.
 *
 * - null responses → unmodifiedRequest
 * - handler errors → 500 earlyResponse
 */
export function createHandler(
  middleware: MiddlewareFn,
): (request: Request) => Promise<Response> {
  return async (request: Request): Promise<Response> => {
    try {
      // The body comes along: middleware may read `context.request.json()`, and
      // rebuilding the request without it left that empty in edge mode while the same
      // middleware worked inside the render. Buffered, because a Request cannot take a
      // stream without duplex support.
      const hasBody = request.method !== "GET" && request.method !== "HEAD";
      const nextRequest = new Request(request.url, {
        method: request.method,
        headers: request.headers,
        body: hasBody ? await request.arrayBuffer() : undefined,
      });

      copyClientAddress(request, nextRequest);
      const response = await middleware(nextRequest);

      if (response == null) {
        return new Response(null, {
          status: 200,
          headers: { "x-amplify-middleware-result": "unmodifiedRequest" },
        });
      }

      const responseType = detectResponseType(response);

      // Only the continuing paths: an early response carries its own headers to the
      // client untouched, so nothing there is being dropped.
      if (responseType === "next" || responseType === "rewrite") {
        warnUnhandledDirectives(response);
      }

      switch (responseType) {
        case "redirect": {
          const result = translateRedirect(response);
          return new Response(null, result);
        }
        case "rewrite": {
          const result = translateRewrite(response);
          return new Response(null, result);
        }
        case "next": {
          const result = translateNext(response);
          return new Response(null, result);
        }
        case "earlyResponse": {
          // 204 and 304 must stay bodiless; anything else keeps what middleware wrote.
          const bodiless = response.status === 204 || response.status === 304;
          return buildEarlyResponse(
            response.status,
            response.headers,
            bodiless ? null : await response.arrayBuffer(),
          );
        }
      }
    } catch (err) {
      console.error("[middleware-adapter] Middleware execution failed:", err);
      return buildEarlyResponse(500);
    }
  };
}
