import { incomingAddress, attachClientAddress } from "./client-address.js";
/**
 * Middleware HTTP server shim for Astro.
 *
 * Wraps a Fetch-style middleware handler in a Node.js HTTP server,
 * converting IncomingMessage → Request and Response → ServerResponse.
 * Includes a health-check endpoint that short-circuits with HTTP 200
 * without invoking user middleware.
 *
 * Ported from the OpenNext middleware-http-server.ts — Astro middleware
 * uses the same Fetch API contract so the server logic is identical.
 */

import http from "node:http";
import type { AddressInfo } from "node:net";

/** Fetch-style handler matching createHandler(middleware) from middleware-adapter.ts. */
export type FetchHandler = (request: Request) => Promise<Response>;

export interface MiddlewareServerOptions {
  port: number;
  host: string;
  /** Health-check path that short-circuits with 200 (avoids invoking user middleware). */
  healthPath: string;
}

/**
 * Converts IncomingMessage → Fetch Request, body included.
 *
 * The manifest asks the router for the body (`includeBody: true`), so middleware that
 * reads `context.request.json()` — auth on a POST, webhook signature checks — gets it.
 * The body is buffered rather than streamed: a Request cannot take a Node stream
 * without duplex support, and middleware reads it whole in any case.
 */
export async function toFetchRequest(
  req: http.IncomingMessage,
): Promise<Request> {
  const host =
    (req.headers["x-forwarded-host"] as string | undefined) ||
    req.headers.host ||
    "localhost";
  const proto =
    (req.headers["x-forwarded-proto"] as string | undefined) ?? "http";
  const url = `${proto}://${host}${req.url ?? "/"}`;

  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const v of value) headers.append(key, v);
    } else {
      headers.set(key, value);
    }
  }

  const address = incomingAddress(req);
  const method = req.method ?? "GET";
  const body =
    method === "GET" || method === "HEAD" ? undefined : await readBody(req);

  return attachClientAddress(
    new Request(url, { method, headers, body }),
    address,
  );
}

/** Collects the request body, or undefined when there is none to send. */
async function readBody(
  req: http.IncomingMessage,
): Promise<Buffer | undefined> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return chunks.length > 0 ? Buffer.concat(chunks) : undefined;
}

/** Writes a Fetch Response to a Node ServerResponse, preserving multiple Set-Cookie headers. */
export async function writeFetchResponse(
  response: Response,
  res: http.ServerResponse,
): Promise<void> {
  const headerMap: Record<string, string | string[]> = {};
  const setCookies =
    typeof response.headers.getSetCookie === "function"
      ? response.headers.getSetCookie()
      : [];

  response.headers.forEach((value, key) => {
    if (key.toLowerCase() === "set-cookie") return;
    headerMap[key] = value;
  });

  if (setCookies.length > 0) {
    headerMap["set-cookie"] = setCookies;
  }

  res.writeHead(response.status, headerMap);

  if (response.body) {
    // Use arrayBuffer() instead of async-iterating the ReadableStream.
    // Safer across environments where ReadableStream may not implement
    // Symbol.asyncIterator, and middleware responses are small (headers only).
    const buf = Buffer.from(await response.arrayBuffer());
    res.write(buf);
  }
  res.end();
}

/**
 * Creates a Node HTTP server wrapping a Fetch-style middleware handler.
 * Health-check path short-circuits with 200. Returned server is not started.
 */
export function createMiddlewareHttpServer(
  handler: FetchHandler,
  options: Pick<MiddlewareServerOptions, "healthPath">,
): http.Server {
  return http.createServer((req, res) => {
    const urlPath = (req.url ?? "/").split("?")[0];
    if (urlPath === options.healthPath) {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
      return;
    }

    void (async () => {
      try {
        const request = await toFetchRequest(req);
        const response = await handler(request);
        await writeFetchResponse(response, res);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        process.stderr.write(`[middleware] HTTP handler failed: ${message}\n`);
        if (!res.headersSent) {
          res.writeHead(500, {
            "x-amplify-middleware-result": "earlyResponse",
          });
        }
        res.end();
      }
    })();
  });
}

/** Creates, starts, and returns the server. Resolves once the port is listening. */
export function startMiddlewareHttpServer(
  handler: FetchHandler,
  options: MiddlewareServerOptions,
): Promise<http.Server> {
  return new Promise((resolve, reject) => {
    const server = createMiddlewareHttpServer(handler, {
      healthPath: options.healthPath,
    });
    server.once("error", reject);
    server.listen(options.port, options.host, () => {
      server.removeListener("error", reject);
      const address = server.address() as AddressInfo | null;
      process.stdout.write(
        `[middleware] listening on ${options.host}:${address?.port ?? options.port}\n`,
      );
      resolve(server);
    });
  });
}
