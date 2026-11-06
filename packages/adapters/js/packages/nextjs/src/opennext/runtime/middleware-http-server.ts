import http from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";

/** Fetch-style handler matching createHandler(middleware) from middleware-adapter.ts. */
export type FetchHandler = (request: Request) => Promise<Response>;

export interface MiddlewareServerOptions {
  port: number;
  host: string;
  /** Health-check path that short-circuits with 200 (avoids invoking user middleware). */
  healthPath: string;
}

/** Converts IncomingMessage → Fetch Request, including the body when present. */
function toFetchRequest(req: http.IncomingMessage): Request {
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

  const method = req.method ?? "GET";
  const hasBody = method !== "GET" && method !== "HEAD";

  return new Request(url, {
    method,
    headers,
    ...(hasBody && {
      body: Readable.toWeb(req),
      duplex: "half",
    }),
  });
}

/** Writes a Fetch Response to a Node ServerResponse, preserving multiple Set-Cookie headers. */
async function writeFetchResponse(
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
        const request = toFetchRequest(req);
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
      // registerShutdownServer not called here — this file is bundled standalone
      // by esbuild and can't resolve @aws-amplifygen3/nodejs-server-runtime at runtime.
      // The grace-period timeout still applies (same as SSR).
      resolve(server);
    });
  });
}
