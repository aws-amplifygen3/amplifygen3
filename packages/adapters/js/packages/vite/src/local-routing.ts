import * as http from "http";
import type { RouteConfiguration } from "@aws-amplifygen3/deployment-manifest";
import { relayUpstreamResponse } from "./ssr-runtime.js";

/**
 * How many fallback-less rewrites a single request may follow, matching the
 * platform's own cap on rewrite chains.
 */
const MAX_REWRITE_DEPTH = 5;

export interface RequestLike {
  url?: string;
  method?: string;
  headers: http.IncomingHttpHeaders;
}

/**
 * Whether the deployed route table would hand a dev or preview request to the
 * declared server. False when Vite's own serving (static files, html
 * fallback) is the local equivalent of what would serve hosted.
 *
 * Mirrors the platform's evaluation, which the local hosting emulator also
 * implements: first match wins, a failed condition skips the whole route and
 * matching continues, headers-kind routes never terminate, and a
 * fallback-less rewrite re-enters the table at its target.
 */
export function routesToCompute(
  routes: RouteConfiguration[],
  request: RequestLike,
): boolean {
  let urlPath = (request.url ?? "/").split("?")[0];
  const method = request.method?.toUpperCase();
  let rewrites = 0;

  for (;;) {
    let matched: RouteConfiguration | undefined;
    for (const route of routes) {
      try {
        if (!new RegExp(route.source).test(urlPath)) continue;
      } catch {
        continue;
      }
      if (
        route.methods &&
        (!method || !route.methods.includes(method as never))
      ) {
        continue;
      }
      const target = route.condition
        ? evaluateCondition(route.condition, request, urlPath)
          ? (route.target ?? route.fallback)
          : undefined
        : (route.target ?? route.fallback);
      if (target === undefined) continue;
      if (target.kind === "headers") continue;
      matched = route;
      if (target.kind === "compute") return true;
      if (target.kind === "rewrite" && !route.fallback) {
        if (++rewrites > MAX_REWRITE_DEPTH) return false;
        urlPath = (target as { targetUri: string }).targetUri.split("?")[0];
        break;
      }
      return false;
    }
    if (!matched) return false;
  }
}

type Condition = NonNullable<RouteConfiguration["condition"]>;

function evaluateCondition(
  condition: Condition,
  request: RequestLike,
  urlPath: string,
): boolean {
  if ("and" in condition) {
    return condition.and.every((sub) =>
      evaluateCondition(sub, request, urlPath),
    );
  }
  if ("or" in condition) {
    return condition.or.some((sub) => evaluateCondition(sub, request, urlPath));
  }
  const leaf = condition;
  let actual: string | undefined;
  switch (leaf.operationType) {
    case "Header": {
      const value = request.headers[leaf.key.toLowerCase()];
      actual = Array.isArray(value) ? value[0] : value;
      break;
    }
    case "Path":
      actual = urlPath;
      break;
    case "Query": {
      const query = (request.url ?? "").split("?")[1] ?? "";
      // Hosted, a repeated parameter evaluates to its last occurrence.
      actual = new URLSearchParams(query).getAll(leaf.key).at(-1) ?? undefined;
      break;
    }
  }
  switch (leaf.operation) {
    case "Contains":
      return typeof actual === "string" && actual.includes(leaf.value);
    case "StartsWith":
      return typeof actual === "string" && actual.startsWith(leaf.value);
    case "EndsWith":
      return typeof actual === "string" && actual.endsWith(leaf.value);
    case "Eq":
      return actual === leaf.value;
    case "NotEq":
      return actual !== leaf.value;
    case "Missing":
      return actual == null;
    default:
      return false;
  }
}

/** Response headers that describe the connection, not the payload. */
const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "upgrade",
  "proxy-authenticate",
  "proxy-authorization",
]);

/**
 * Pipes one request to the locally spawned server and its response back,
 * preserving method, path, headers (the Host header included, because the
 * server builds absolute URLs from it, as hosted) and streamed bodies.
 */
export function forwardRequest(
  port: number,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  overrideUrl?: string,
): void {
  const headers = { ...req.headers };
  delete headers.connection;
  // The hosting edge sets and overwrites the forwarded scheme on every
  // request. Mirroring it here lets the server see the scheme the client
  // used (an HTTPS dev or preview session included).
  headers["x-forwarded-proto"] = (req.socket as { encrypted?: boolean })
    .encrypted
    ? "https"
    : "http";
  const upstream = http.request(
    {
      host: "127.0.0.1",
      port,
      method: req.method,
      path: overrideUrl ?? req.url ?? "/",
      headers,
    },
    (answer) => {
      const responseHeaders: http.OutgoingHttpHeaders = {};
      for (const [name, value] of Object.entries(answer.headers)) {
        if (!HOP_BY_HOP.has(name.toLowerCase()) && value !== undefined) {
          responseHeaders[name] = value;
        }
      }
      // One response lifecycle with the packaged server's proxy: flushed
      // headers stay flushed, and a mid-stream upstream death ends this
      // response.
      relayUpstreamResponse(
        answer,
        res,
        answer.statusCode ?? 502,
        responseHeaders,
      );
    },
  );
  upstream.on("error", (error: NodeJS.ErrnoException) => {
    if (!res.headersSent) {
      res.statusCode = 502;
      res.setHeader("content-type", "text/plain");
      res.end(
        `The declared server is not answering locally (${error.code ?? error.message}).`,
      );
    } else {
      res.destroy();
    }
  });
  // A downstream disconnect must reach the upstream server, or a long-lived
  // response (an event stream) keeps its subscription open forever. `close`
  // also fires after a normal end, where destroying a finished exchange is a
  // no-op.
  res.on("close", () => upstream.destroy());
  req.pipe(upstream);
}
