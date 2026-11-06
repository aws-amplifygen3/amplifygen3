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
 *   x-amplify-middleware-req-<n>-header-<append|remove>-<name>: <value>
 *   x-amplify-middleware-res-<n>-header-<append|remove>-<name>: <value>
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
  op: "append" | "remove";
  name: string;
  value: string;
}

const RESULT_HEADER = "x-amplify-middleware-result";
const PROTOCOL_PREFIX = "x-amplify-middleware-";
const HEADER_OP_RE =
  /^x-amplify-middleware-(req|res)-(\d+)-header-(append|remove)-(.+)$/;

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
    statement.missing.some((c) => conditionHolds(c, req, query))
  ) {
    return false;
  }
  return true;
}

/**
 * A `has`/`missing` condition holds when every listed header and query key is
 * present and, for a non-empty expected value, equal to it (an empty expected
 * value only requires presence, mirroring Next's `{ type, key }` shorthand).
 */
function conditionHolds(
  condition: MatcherCondition,
  req: IncomingMessage,
  query: URLSearchParams,
): boolean {
  for (const [name, expected] of Object.entries(condition.headers ?? {})) {
    const actual = req.headers[name.toLowerCase()];
    const value = Array.isArray(actual) ? actual[0] : actual;
    if (value === undefined) return false;
    if (expected !== "" && value !== expected) return false;
  }
  for (const [name, expected] of Object.entries(condition.query ?? {})) {
    const value = query.get(name);
    if (value === null) return false;
    if (expected !== "" && value !== expected) return false;
  }
  return true;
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
        op: m[3] as "append" | "remove",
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

/** Applies `modifiedRequest` request-side changes to the incoming request in place. */
export function applyRequestModifications(
  req: IncomingMessage,
  outcome: Extract<MiddlewareOutcome, { kind: "modifiedRequest" }>,
): void {
  if (outcome.url) req.url = outcome.url;
  if (outcome.method) req.method = outcome.method;
  for (const op of outcome.requestHeaderOps) {
    const key = op.name.toLowerCase();
    if (op.op === "remove") {
      delete req.headers[key];
    } else {
      req.headers[key] = op.value;
    }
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
