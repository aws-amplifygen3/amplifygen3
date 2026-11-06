import http from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

export type FetchHandler = (request: Request) => Promise<Response>;

export interface MiddlewareServerOptions {
  port: number;
  host: string;
  healthPath: string;
}

function toFetchRequest(req: http.IncomingMessage): Request {
  const host =
    (req.headers["x-forwarded-host"] satisfies string | undefined) ||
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
    await pipeline(Readable.fromWeb(response.body as any), res);
    return;
  }
  res.end();
}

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
