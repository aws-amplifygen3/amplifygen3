import * as http from "http";
import type { IncomingMessage } from "http";
import type {
  MatcherCondition,
  MatcherStatement,
  MiddlewareConfig,
} from "../types.js";

/**
 * `middleware.preCache` support for the hosting emulator.
 *
 * The platform runs the middleware compute BEFORE route resolution for every
 * request whose path (and header/query conditions) match one of the
 * `matcher` statements. The middleware compute answers with the Amplify
 * middleware protocol — plain HTTP response headers:
 *
 *   x-amplify-middleware-result: earlyResponse | modifiedRequest | unmodifiedRequest
 *   x-amplify-middleware-req-uri:    <new path?query>   (modifiedRequest: rewrite)
 *   x-amplify-middleware-req-method: <METHOD>           (modifiedRequest)
 *   x-amplify-middleware-req-<n>-header-<set|append|remove>-<name>: <value>
 *   x-amplify-middleware-res-<n>-header-<set|append|remove>-<name>: <value>
 *
 * `earlyResponse` is relayed to the client as-is (status, body and every
 * non-protocol header — this is how redirects and 403s reach the browser).
 * `modifiedRequest` rewrites the request that continues into routing and
 * records response header operations to apply to whatever routing produces.
 * `unmodifiedRequest` (or no result header) passes the request through.
 *
 * This is the contract the Next.js and Astro adapters' middleware computes
 * emit.
 */

export type MiddlewareOutcome =
  | { kind: "passthrough" }
  | {
      kind: "earlyResponse";
      status: number;
      headers: http.IncomingHttpHeaders;
      body: Buffer;
    }
  | {
      kind: "modifiedRequest";
      url?: string;
      method?: string;
      requestHeaderOps: HeaderOp[];
      responseHeaderOps: HeaderOp[];
    };

export interface HeaderOp {
  seq: number;
  op: "set" | "append" | "remove";
  name: string;
  value: string;
}

const RESULT_HEADER = "x-amplify-middleware-result";
const PROTOCOL_PREFIX = "x-amplify-middleware-";
const HEADER_OP_RE =
  /^x-amplify-middleware-(req|res)-(\d+)-header-(set|append|remove)-(.+)$/;

/** True when `req` matches any of the middleware matcher statements. */
export function matchesMiddleware(
  config: MiddlewareConfig,
  req: IncomingMessage,
): boolean {
  const rawUrl = req.url ?? "/";
  const urlPath = rawUrl.split("?")[0];
  const query = new URL(rawUrl, "http://localhost").searchParams;
  return config.matcher.some((statement) =>
    matchesStatement(statement, urlPath, req, query),
  );
}

function matchesStatement(
  statement: MatcherStatement,
  urlPath: string,
  req: IncomingMessage,
  query: URLSearchParams,
): boolean {
  let regex: RegExp;
  try {
    regex = new RegExp(statement.source);
  } catch {
    return false;
  }
  if (!regex.test(urlPath)) return false;
  if (
    statement.has &&
    !statement.has.every((c) => conditionHolds(c, req, query))
  ) {
    return false;
  }
  if (
    statement.missing &&
    statement.missing
      .flatMap(splitEntries)
      .some((c) => conditionHolds(c, req, query))
  ) {
    return false;
  }
  return true;
}

function conditionHolds(
  condition: MatcherCondition,
  req: IncomingMessage,
  query: URLSearchParams,
): boolean {
  const headerEntries: Array<[string, string]> = [];
  for (const [name, values] of Object.entries(
    req.headersDistinct ?? req.headers,
  )) {
    for (const value of Array.isArray(values) ? values : [values]) {
      if (value !== undefined) {
        headerEntries.push([name.toLowerCase(), value]);
      }
    }
  }
  return (
    entriesMatch(headerEntries, condition.headers) &&
    entriesMatch(Array.from(query), condition.query)
  );
}

function splitEntries(condition: MatcherCondition): MatcherCondition[] {
  return [
    ...Object.entries(condition.headers ?? {}).map(([key, value]) => ({
      headers: { [key]: value },
    })),
    ...Object.entries(condition.query ?? {}).map(([key, value]) => ({
      query: { [key]: value },
    })),
  ];
}

function entriesMatch(
  entries: Array<[string, string]>,
  patterns: Record<string, string> | undefined,
): boolean {
  return Object.entries(patterns ?? {}).every(([keyPattern, valuePattern]) =>
    entries.some(
      ([key, value]) =>
        regexSearch(keyPattern, key) && regexSearch(valuePattern, value),
    ),
  );
}

const CASE_INSENSITIVE_PREFIX = "(?i)";

function regexSearch(pattern: string, text: string): boolean {
  try {
    if (pattern.startsWith(CASE_INSENSITIVE_PREFIX)) {
      return new RegExp(
        pattern.slice(CASE_INSENSITIVE_PREFIX.length),
        "i",
      ).test(text);
    }
    return new RegExp(pattern).test(text);
  } catch {
    return false;
  }
}

/**
 * Sends `req` to the middleware compute on `port` and decodes its protocol
 * answer.
 *
 * `body` is the buffered request body when the manifest set `includeBody`; the
 * caller replays the same buffer to the origin. When undefined, a headers-only
 * request is sent and `req` is not read, so its stream stays intact for the
 * downstream compute proxy.
 */
export function invokeMiddleware(
  req: IncomingMessage,
  body: Buffer | undefined,
  port: number,
): Promise<MiddlewareOutcome> {
  return new Promise((resolve, reject) => {
    const headers: http.OutgoingHttpHeaders = { ...req.headers };
    // Framing headers follow the body we send, not the client's originals.
    delete headers["content-length"];
    delete headers["transfer-encoding"];
    if (body !== undefined) {
      headers["content-length"] = String(body.length);
    }
    const mwReq = http.request(
      {
        hostname: "localhost",
        port,
        path: req.url,
        method: req.method,
        headers,
        timeout: 30_000,
      },
      (mwRes) => {
        const chunks: Buffer[] = [];
        mwRes.on("data", (chunk: Buffer) => chunks.push(chunk));
        mwRes.on("end", () => {
          resolve(decodeOutcome(mwRes, Buffer.concat(chunks)));
        });
        mwRes.on("error", reject);
      },
    );
    mwReq.on("timeout", () => {
      mwReq.destroy(
        new Error("middleware compute did not respond within 30 seconds"),
      );
    });
    mwReq.on("error", reject);
    mwReq.end(body);
  });
}

export function decodeOutcome(
  mwRes: Pick<IncomingMessage, "statusCode" | "headers">,
  body: Buffer,
): MiddlewareOutcome {
  const result = firstValue(mwRes.headers[RESULT_HEADER]);

  if (result === "earlyResponse") {
    const headers: http.IncomingHttpHeaders = {};
    for (const [name, value] of Object.entries(mwRes.headers)) {
      if (name.startsWith(PROTOCOL_PREFIX)) continue;
      if (value !== undefined) headers[name] = value;
    }
    return {
      kind: "earlyResponse",
      status: mwRes.statusCode ?? 200,
      headers,
      body,
    };
  }

  if (result === "modifiedRequest") {
    const requestHeaderOps: HeaderOp[] = [];
    const responseHeaderOps: HeaderOp[] = [];
    for (const [name, value] of Object.entries(mwRes.headers)) {
      const m = HEADER_OP_RE.exec(name);
      if (!m) continue;
      const op: HeaderOp = {
        seq: Number(m[2]),
        op: m[3] as "set" | "append" | "remove",
        name: m[4],
        value: firstValue(value) ?? "",
      };
      (m[1] === "req" ? requestHeaderOps : responseHeaderOps).push(op);
    }
    requestHeaderOps.sort((a, b) => a.seq - b.seq);
    responseHeaderOps.sort((a, b) => a.seq - b.seq);
    return {
      kind: "modifiedRequest",
      url: firstValue(mwRes.headers["x-amplify-middleware-req-uri"]),
      method: firstValue(mwRes.headers["x-amplify-middleware-req-method"]),
      requestHeaderOps,
      responseHeaderOps,
    };
  }

  return { kind: "passthrough" };
}

/**
 * Request headers the hosting platform reserves, so a middleware edit may not touch
 * them: the `x-amplify-*` namespace, the deployment identity it stamps on every
 * origin request, and message framing. The platform drops such an edit with a
 * warning and forwards the request without it, so a middleware that relies on one
 * works here only if the emulator does the same.
 */
const RESERVED_REQUEST_HEADER_PREFIXES = ["x-amplify-"];
const ROUTER_OWNED_REQUEST_HEADERS = new Set([
  "x-deployment-id",
  "x-project-id",
  "content-length",
  "transfer-encoding",
  "content-encoding",
  "connection",
]);

/** Reserved names already warned about, so a middleware that always sets one does not flood the log. */
const warnedReservedRequestHeaders = new Set<string>();

/** Whether the platform router refuses a middleware edit to request header `name`. */
export function isReservedRequestHeader(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    RESERVED_REQUEST_HEADER_PREFIXES.some((prefix) =>
      lower.startsWith(prefix),
    ) || ROUTER_OWNED_REQUEST_HEADERS.has(lower)
  );
}

/**
 * Applies `modifiedRequest` request-side changes to the incoming request in place.
 *
 * `remove` deletes the first value EQUAL to the op's value, as the router does; a
 * header whose value differs is left alone. Adapters clear a header with `set ""`
 * followed by `remove ""`. Node joins a repeated request header into one
 * comma-separated value, so a `remove` of one of several client-sent copies matches
 * nothing here, where the router would remove that copy.
 */
export function applyRequestModifications(
  req: IncomingMessage,
  outcome: Extract<MiddlewareOutcome, { kind: "modifiedRequest" }>,
): void {
  if (outcome.url) req.url = outcome.url;
  if (outcome.method) req.method = outcome.method;
  for (const op of outcome.requestHeaderOps) {
    const key = op.name.toLowerCase();
    if (isReservedRequestHeader(key)) {
      if (!warnedReservedRequestHeaders.has(key)) {
        warnedReservedRequestHeaders.add(key);
        console.warn(
          `Not applying middleware request header edit to reserved header "${key}"`,
        );
      }
      continue;
    }
    if (op.op === "remove") {
      removeFirstValue(req, key, op.value);
    } else {
      req.headers[key] = op.value;
    }
  }
}

function removeFirstValue(
  req: IncomingMessage,
  key: string,
  value: string,
): void {
  const current = req.headers[key];
  if (Array.isArray(current)) {
    const at = current.indexOf(value);
    if (at === -1) return;
    const rest = current.filter((_, i) => i !== at);
    if (rest.length === 0) delete req.headers[key];
    else req.headers[key] = rest;
  } else if (current === value) {
    delete req.headers[key];
  }
}

/** Applies `modifiedRequest` response-side header operations to `res`. */
export function applyResponseHeaderOps(
  res: http.ServerResponse,
  ops: readonly HeaderOp[],
): void {
  for (const op of ops) {
    if (op.op === "remove") {
      res.removeHeader(op.name);
      continue;
    }
    const existing = res.getHeader(op.name);
    if (op.name.toLowerCase() === "set-cookie") {
      const list = Array.isArray(existing)
        ? existing
        : existing !== undefined
          ? [String(existing)]
          : [];
      res.setHeader(op.name, [...list, op.value]);
    } else {
      res.setHeader(op.name, op.value);
    }
  }
}

/** Buffers the request body so it can be sent to middleware and then replayed. */
export function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function firstValue(v: string | string[] | undefined): string | undefined {
  return Array.isArray(v) ? v[0] : v;
}
