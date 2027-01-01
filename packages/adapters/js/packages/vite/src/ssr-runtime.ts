/**
 * The runtime for the generated `amplify({ ssr })` server. Compiled to plain
 * JavaScript and copied beside the built SSR entry as
 * `__amplify-runtime.mjs`, where the generated server imports it. The dev
 * server imports the same functions through `fetch-handler.ts`, so dev and
 * the packaged compute run one implementation. Self-contained with Node
 * built-ins only: after the copy there is no package to resolve from.
 */
import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as path from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

/**
 * The `amplify({ ssr })` server contract. The SSR entry exports a
 * fetch-style handler as `export default (request) => Response`, an object
 * with a `fetch` method (`export default { fetch }`), or a named `fetch`
 * export. Hono and similar libraries emit these shapes.
 */
export type FetchHandler = (request: Request) => Response | Promise<Response>;

export const FETCH_HANDLER_HELP =
  "export default (request) => Response, export default { fetch }, or export const fetch";

export const AMBIGUOUS_HANDLER_WARNING =
  "the SSR entry exports both a default handler and a named fetch export. The default export serves requests";

function handlerFrom(value: unknown): FetchHandler | null {
  if (typeof value === "function") return value as FetchHandler;
  const fetch = (value as { fetch?: unknown } | null | undefined)?.fetch;
  if (typeof fetch === "function") {
    return (fetch as FetchHandler).bind(value) as FetchHandler;
  }
  return null;
}

/**
 * The entry's fetch handler. The default export wins over a named `fetch`
 * export, through CommonJS interop too (with named CJS exports the
 * namespace's `default` is the whole exports object, one level above the
 * application's own default export), so ESM and CommonJS builds of the same
 * source pick the same handler. `warn` fires when both shapes are present
 * and are different functions. Through CommonJS interop it fires whenever
 * both are present.
 */
export function pickFetchHandler(
  module: unknown,
  warn?: (message: string) => void,
): FetchHandler | null {
  const exports = module as { default?: unknown; fetch?: unknown };
  const d = exports.default;
  const named =
    typeof exports.fetch === "function"
      ? (exports.fetch as FetchHandler)
      : null;
  if (typeof d === "function") {
    if (named && named !== d) warn?.(AMBIGUOUS_HANDLER_WARNING);
    return d as FetchHandler;
  }
  if (d && typeof d === "object") {
    if ("default" in d) {
      const cjs = d as { default?: unknown; fetch?: unknown };
      const inner = handlerFrom(cjs.default);
      if (inner) {
        if (typeof cjs.fetch === "function") {
          warn?.(AMBIGUOUS_HANDLER_WARNING);
        }
        return inner;
      }
    }
    const method = (d as { fetch?: unknown }).fetch;
    if (typeof method === "function") {
      if (named && named !== method) warn?.(AMBIGUOUS_HANDLER_WARNING);
      return (method as FetchHandler).bind(d) as FetchHandler;
    }
  }
  return named;
}

/**
 * Headers that describe the Node connection, not the request: a fetch
 * `Request` derives its own from the URL and body.
 */
const CONNECTION_HEADERS = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "upgrade",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "expect",
]);

/**
 * The scheme the client used: the proxy headers the hosting edge sets and
 * overwrites on every request (`x-forwarded-proto`, or CloudFront's
 * `cloudfront-forwarded-proto`), else the connection itself, because a local
 * HTTPS dev or preview server terminates TLS with no proxy in front. Values
 * outside http/https never reach a URL the handler might reflect.
 */
export function requestScheme(req: {
  headers: http.IncomingHttpHeaders;
  socket?: unknown;
}): string {
  const raw =
    req.headers["x-forwarded-proto"] ??
    req.headers["cloudfront-forwarded-proto"];
  const first = (Array.isArray(raw) ? raw[0] : raw)?.split(",")[0].trim();
  if (first === "https" || first === "http") return first;
  const socket = req.socket as { encrypted?: boolean } | undefined;
  return socket?.encrypted ? "https" : "http";
}

/**
 * A fetch `Request` for an incoming Node request. The request's `signal`
 * aborts when the client disconnects before the response finished, so the
 * handler can release in-flight work.
 */
export function toFetchRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  overrideUrl?: string,
): Request {
  const url = `${requestScheme(req)}://${req.headers.host ?? "localhost"}${overrideUrl ?? req.url ?? "/"}`;
  const headers = new Headers();
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    if (CONNECTION_HEADERS.has(req.rawHeaders[i].toLowerCase())) continue;
    headers.append(req.rawHeaders[i], req.rawHeaders[i + 1]);
  }
  const method = req.method ?? "GET";
  const body =
    method === "GET" || method === "HEAD"
      ? undefined
      : (Readable.toWeb(req) as unknown as RequestInit["body"]);
  const controller = new AbortController();
  res.once("close", () => {
    if (!res.writableEnded) controller.abort();
  });
  return new Request(url, {
    method,
    headers,
    body,
    signal: controller.signal,
    ...(body ? { duplex: "half" } : {}),
  } as RequestInit);
}

/**
 * Streams a fetch `Response` onto a Node response. `bodyOverride` replaces
 * the response's own body (the dev HTML transform wraps it), so the declared
 * content-length does not apply and is dropped.
 */
export async function writeFetchResponse(
  res: http.ServerResponse,
  response: Response,
  bodyOverride?: ReadableStream<Uint8Array>,
): Promise<void> {
  const cookies = response.headers.getSetCookie();
  if (cookies.length > 0) res.setHeader("set-cookie", cookies);
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    if (key === "set-cookie") return;
    if (bodyOverride !== undefined && key === "content-length") return;
    headers[key] = value;
  });
  res.writeHead(response.status, headers);
  const source = bodyOverride ?? response.body;
  if (!source) {
    res.end();
    return;
  }
  await new Promise<void>((resolve) => {
    const body = Readable.fromWeb(
      source as unknown as import("stream/web").ReadableStream,
    );
    body.once("error", () => {
      res.destroy();
      resolve();
    });
    res.once("close", () => body.destroy());
    body.pipe(res);
    res.once("finish", resolve);
  });
}

/**
 * A declared API server multiplexed into the same compute: it runs in its
 * own child process on an internal loopback port, and the server proxies its
 * declared prefixes there. This replicates the dispatch the manifest's route
 * table describes, since the platform runs one compute per deployment.
 */
export interface MultiplexedApi {
  /** POSIX path of the API entrypoint, URL-encoded, relative to this file. */
  entrypoint: string;
  /** Declared prefixes, trailing slashes trimmed (`/api`). */
  prefixes: string[];
  /**
   * Plain (not URL-encoded) POSIX path of the API's working directory,
   * relative to this file's own directory. The API's compiled entry has its
   * own producing build, and its relative reads resolve where that build ran,
   * not where the page renderer starts. Resolved with path operations, never
   * URL math, so a directory named `Summer%20Sale` stays literal. Absent: the
   * API inherits this process's working directory.
   */
  workingDirectory?: string;
}

export interface StartServerOptions {
  api?: MultiplexedApi;
}

const API_READY_TIMEOUT_MS = 15_000;
const API_RESPAWN_DELAY_MS = 1_000;

function allocatePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const port = (probe.address() as net.AddressInfo).port;
      probe.close(() => resolve(port));
    });
  });
}

async function waitForPort(port: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const connected = await new Promise<boolean>((resolve) => {
      const socket = net.connect({ port, host: "127.0.0.1" });
      socket.once("connect", () => {
        socket.destroy();
        resolve(true);
      });
      socket.once("error", () => resolve(false));
    });
    if (connected) return true;
    if (Date.now() > deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/**
 * Runs the declared API in its own process. Its module cache, PORT and HOST
 * are fully isolated from the page entry: a settings module both halves
 * import evaluates once per process with the values that process runs
 * under, and a listener that binds after any amount of initialization still
 * reads the internal address. A crashed API restarts with a short delay.
 * The pages keep serving either way.
 */
function startApiProcess(entryPath: string, port: number, cwd?: string): void {
  let child: ChildProcess;
  let stopped = false;
  const spawnChild = () => {
    // One respawn per child, whichever of `error` and `exit` fires (a failed
    // spawn can emit both).
    let respawned = false;
    const respawn = (reason: string) => {
      if (stopped || respawned) return;
      respawned = true;
      console.error(
        `[amplify] the multiplexed API server ${reason}, retrying. Its prefixes answer 502 until it listens`,
      );
      setTimeout(spawnChild, API_RESPAWN_DELAY_MS).unref();
    };
    child = spawn(process.execPath, [entryPath], {
      stdio: "inherit",
      env: { ...process.env, PORT: String(port), HOST: "127.0.0.1" },
      ...(cwd === undefined ? {} : { cwd }),
    });
    // A spawn that cannot start at all (a missing working directory, an
    // unspawnable binary) emits `error`, and without this listener the
    // unhandled event would take the page renderer down with it.
    child.on("error", (error) => respawn(`failed to start (${error.message})`));
    child.on("exit", (code, signal) => respawn(`exited (${signal ?? code})`));
  };
  spawnChild();
  const stop = () => {
    stopped = true;
    child.kill("SIGTERM");
  };
  process.once("exit", stop);
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => {
      stop();
      // Keep the process's default termination when nothing else handles the
      // signal (a bare `node server.mjs` run). The hosted launcher has its
      // own handler and owns the exit there.
      if (process.listenerCount(signal) === 0) {
        process.kill(process.pid, signal);
      }
    });
  }
}

function apiOwns(prefixes: string[], url: string): boolean {
  const pathname = url.split("?")[0];
  return prefixes.some(
    (prefix) => pathname === prefix || pathname.startsWith(prefix + "/"),
  );
}

/**
 * Relays an upstream HTTP response onto a downstream one, transparently for
 * long-lived streams. Headers go out the moment the upstream sends its own,
 * because an event-stream subscriber's open event must not wait for the
 * first body byte. An upstream that dies mid-response tears the downstream
 * connection down with it, so a client reading an event stream reconnects at
 * its retry interval instead of waiting out a silent socket. The packaged
 * server's API proxy and the dev/preview forwarder share this function, so
 * every local surface runs one response lifecycle.
 */
export function relayUpstreamResponse(
  answer: http.IncomingMessage,
  res: http.ServerResponse,
  status: number,
  headers: http.OutgoingHttpHeaders,
): void {
  res.writeHead(status, headers);
  res.flushHeaders();
  answer.once("error", () => res.destroy());
  answer.once("close", () => {
    if (!answer.complete) res.destroy();
  });
  answer.pipe(res);
}

function proxyToApi(
  port: number,
  req: http.IncomingMessage,
  res: http.ServerResponse,
): void {
  const headers = { ...req.headers };
  delete headers.connection;
  const upstream = http.request(
    { host: "127.0.0.1", port, method: req.method, path: req.url, headers },
    (answer) => {
      const outgoing: http.OutgoingHttpHeaders = {};
      for (const [name, value] of Object.entries(answer.headers)) {
        if (
          !CONNECTION_HEADERS.has(name.toLowerCase()) &&
          value !== undefined
        ) {
          outgoing[name] = value;
        }
      }
      relayUpstreamResponse(answer, res, answer.statusCode ?? 502, outgoing);
    },
  );
  upstream.on("error", (error: NodeJS.ErrnoException) => {
    if (!res.headersSent) {
      res.statusCode = 502;
      res.setHeader("content-type", "text/plain");
      res.end(
        `The API server is not answering (${error.code ?? error.message}).`,
      );
    } else {
      res.destroy();
    }
  });
  res.on("close", () => upstream.destroy());
  req.pipe(upstream);
}

/**
 * The packaged compute's HTTP server: serves the entry's fetch handler on
 * HOST and PORT, with the declared API (when multiplexed) proxied from its
 * own process. Listening starts immediately. An API that takes longer than
 * the readiness window to bind answers 502 on its prefixes until it is up,
 * while pages serve from the first moment.
 */
export async function startServer(
  entryModule: unknown,
  options: StartServerOptions = {},
): Promise<http.Server> {
  const handler = pickFetchHandler(entryModule, (message) =>
    console.error(`[amplify] ${message}`),
  );
  if (!handler) {
    throw new Error(
      `the SSR entry must export a fetch handler: ${FETCH_HANDLER_HELP}`,
    );
  }
  let apiPort: number | null = null;
  let prefixes: string[] = [];
  let apiStarted = false;
  let apiStartup: Promise<void> | null = null;
  if (options.api) {
    prefixes = options.api.prefixes;
    apiPort = await allocatePort();
    let apiCwd =
      options.api.workingDirectory === undefined
        ? undefined
        : path.resolve(
            path.dirname(fileURLToPath(import.meta.url)),
            ...options.api.workingDirectory.split("/"),
          );
    if (apiCwd !== undefined && !fs.existsSync(apiCwd)) {
      // When the API's working directory is missing, the API inherits this
      // process's working directory instead of failing to spawn.
      console.error(
        `[amplify] the multiplexed API's working directory ${options.api.workingDirectory} is not in this artifact, so the API starts in the compute directory instead`,
      );
      apiCwd = undefined;
    }
    startApiProcess(
      fileURLToPath(new URL(options.api.entrypoint, import.meta.url)),
      apiPort,
      apiCwd,
    );
    // Requests that arrive during startup wait for the listener instead of
    // bouncing off it. After the window, they are proxied immediately and
    // answer 502 while nothing listens.
    apiStartup = waitForPort(apiPort, API_READY_TIMEOUT_MS).then((ready) => {
      apiStarted = true;
      if (!ready) {
        console.error(
          `[amplify] the multiplexed API server did not start listening within ${API_READY_TIMEOUT_MS / 1000}s. Its prefixes answer 502 until it does`,
        );
      }
    });
  }

  const server = http.createServer((req, res) => {
    if (apiPort !== null && apiOwns(prefixes, req.url ?? "/")) {
      const port = apiPort;
      if (!apiStarted && apiStartup) {
        void apiStartup.then(() => proxyToApi(port, req, res));
        return;
      }
      proxyToApi(port, req, res);
      return;
    }
    void (async () => {
      try {
        const response = await handler(toFetchRequest(req, res));
        await writeFetchResponse(res, response);
      } catch (error) {
        // A closed connection aborted the request. The handler bailing out
        // on its signal is the intended outcome, not a failure.
        if (res.destroyed) return;
        console.error("[amplify] the pages handler threw:", error);
        if (!res.headersSent) {
          res.statusCode = 500;
          res.end("Internal Server Error");
        } else {
          res.destroy();
        }
      }
    })();
  });
  server.listen(Number(process.env.PORT), process.env.HOST);
  return server;
}
