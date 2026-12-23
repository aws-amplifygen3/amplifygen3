import * as fs from "fs";
import * as path from "path";
import * as http from "http";
import { validateHostingManifest } from "../validate.js";
import type { HostingManifest, ImageSettings, RouteTarget } from "../types.js";
import { findMatchingRouteFrom, resolveTarget } from "./route-evaluator.js";
import { fetchPinned, resolvePublicAddress } from "./public-address.js";
import { startComputeFleet, type ComputeFleet } from "./compute-runtime.js";
import { serveStaticFile } from "./static-origin.js";
import {
  applyRequestModifications,
  applyResponseHeaderOps,
  invokeMiddleware,
  matchesMiddleware,
  readBody,
  type HeaderOp,
  type MiddlewareOutcome,
} from "./middleware.js";

const EMULATOR_PORT = 8085;

interface EmulatorConfig {
  outputDir: string;
  port: number;
}

function parseArgs(): EmulatorConfig {
  const args = process.argv.slice(2);
  let outputDirArg: string | undefined;
  let port: number | undefined;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--output-dir" && i + 1 < args.length) {
      outputDirArg = args[i + 1];
      i++;
    } else if (args[i] === "--port" && i + 1 < args.length) {
      port = parseInt(args[i + 1], 10);
      i++;
    }
  }

  const basePath = outputDirArg ?? path.join(process.cwd(), ".amplify");
  const outputDir = path.resolve(basePath);

  return { outputDir, port: port ?? EMULATOR_PORT };
}

function loadManifest(outputDir: string): HostingManifest {
  const manifestPath = path.join(outputDir, "deployment-manifest.json");

  if (!fs.existsSync(manifestPath)) {
    console.error(
      `Error: deployment-manifest.json not found at ${manifestPath}`,
    );
    process.exit(1);
  }

  let raw: string;
  try {
    raw = fs.readFileSync(manifestPath, "utf-8");
  } catch (err) {
    console.error(`Error reading ${manifestPath}: ${(err as Error).message}`);
    process.exit(1);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    console.error(`Error: ${manifestPath} contains invalid JSON`);
    process.exit(1);
  }

  try {
    return validateHostingManifest(parsed);
  } catch (err) {
    console.error(`Error: ${(err as Error).message}`);
    process.exit(1);
  }
}

interface TargetContext {
  readonly req: http.IncomingMessage;
  readonly res: http.ServerResponse;
  readonly staticDir: string | undefined;
  readonly fleet: ComputeFleet;
  readonly routeStatusCode: number | undefined;
  /**
   * The request body, when it was already read (to hand to middleware). The
   * stream is then drained, so a compute proxy must replay this buffer instead
   * of piping `req`.
   */
  readonly body: Buffer | undefined;
  /** `RegExp` match of the route source against the path, for `$N` in targetUri. */
  readonly routeMatch: RegExpExecArray | null;
  /** Remote-image allow-list; a remote source outside it is refused. */
  readonly imageSettings: ImageSettings | undefined;
  /** Route-config `headers`, layered over whatever the target produces. */
  readonly routeHeaders: Record<string, string> | undefined;
  /** Middleware response ops, layered last so a remove/override takes effect. */
  readonly responseHeaderOps: readonly HeaderOp[];
}

/**
 * Applies the manifest-level header layers to a response whose base headers
 * are already set: route-config `headers` first, then middleware response ops.
 * Later layers win, so a route header replaces the origin's (as the Global
 * Router does), a middleware `remove` of an origin header removes it and an
 * override replaces it. `Set-Cookie` is the exception: route cookies are
 * appended after the origin's rather than replacing them.
 */
function applyHeaderLayers(res: http.ServerResponse, ctx: TargetContext): void {
  for (const [key, value] of Object.entries(ctx.routeHeaders ?? {})) {
    if (key.toLowerCase() === "set-cookie") {
      res.setHeader(key, toHeaderValues(res.getHeader(key)).concat(value));
      continue;
    }
    res.setHeader(key, value);
  }
  applyResponseHeaderOps(res, ctx.responseHeaderOps);
}

function toHeaderValues(
  value: number | string | string[] | undefined,
): string[] {
  if (value === undefined) {
    return [];
  }
  return Array.isArray(value) ? value : [String(value)];
}

function proxyToCompute(ctx: TargetContext, computeName: string): void {
  const { req, res, routeStatusCode, body } = ctx;
  const lookup = ctx.fleet.lookup(computeName);

  if (lookup.kind !== "running") {
    const reason =
      lookup.kind === "notStarted"
        ? `compute server "${computeName}" is declared in the manifest but was not started`
        : `compute server "${computeName}" is not declared in the manifest`;
    console.error(`Bad Gateway: ${reason}`);
    res.writeHead(502);
    res.end(`Bad Gateway: ${reason}`);
    return;
  }

  const headers: http.OutgoingHttpHeaders = { ...req.headers };
  if (body !== undefined) {
    headers["content-length"] = String(body.length);
    delete headers["transfer-encoding"];
  }

  const options: http.RequestOptions = {
    hostname: "localhost",
    port: lookup.compute.port,
    path: req.url,
    method: req.method,
    headers,
    timeout: 30_000,
  };

  const proxyReq = http.request(options, (proxyRes) => {
    // The origin response is the base; route headers and middleware ops are
    // layered on top of it.
    for (const [name, value] of Object.entries(proxyRes.headers)) {
      if (value !== undefined) res.setHeader(name, value);
    }
    applyHeaderLayers(res, ctx);
    res.writeHead(routeStatusCode ?? proxyRes.statusCode ?? 502);
    proxyRes.pipe(res);
  });

  proxyReq.on("timeout", () => {
    proxyReq.destroy();
    res.writeHead(502);
    res.end("Bad Gateway: compute server did not respond within 30 seconds");
  });

  proxyReq.on("error", () => {
    if (!res.headersSent) {
      res.writeHead(502);
      res.end("Bad Gateway: compute server is not reachable");
    }
  });

  if (body !== undefined) {
    proxyReq.end(body);
  } else {
    req.pipe(proxyReq);
  }
}

/**
 * Expands `$N` capture references in a redirect/rewrite `targetUri` from the
 * route-source match. `$0`/an out-of-range `$N` is left as written.
 */
export function interpolateTargetUri(
  targetUri: string,
  match: RegExpExecArray | null,
): string {
  if (!match || !targetUri.includes("$")) return targetUri;
  return targetUri.replace(/\$(\d+)/g, (whole, digits: string) => {
    const index = Number(digits);
    if (index < 1 || index >= match.length) return whole;
    return match[index] ?? "";
  });
}

/**
 * True when `url` is permitted by the manifest's `imageSettings.domains` /
 * `remotePatterns`, matching the optimizer's own allow-list. With no
 * `imageSettings` no remote source is permitted.
 */
export function isAllowedRemoteImage(
  url: URL,
  settings: ImageSettings | undefined,
): boolean {
  if (!settings) return false;
  if (settings.domains.includes(url.hostname)) return true;
  return settings.remotePatterns.some((pattern) => {
    if (pattern.protocol && `${pattern.protocol}:` !== url.protocol) {
      return false;
    }
    if (pattern.port !== undefined && pattern.port !== url.port) return false;
    if (!hostnameMatches(pattern.hostname, url.hostname)) return false;
    return (
      !pattern.pathname || globToRegExp(pattern.pathname).test(url.pathname)
    );
  });
}

/** `**.example.com` matches any depth of subdomain; `*.example.com` one label. */
function hostnameMatches(pattern: string, hostname: string): boolean {
  return globToRegExp(pattern).test(hostname);
}

function globToRegExp(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "\u0000")
    .replace(/\*/g, "[^./]*")
    .replace(/\u0000/g, ".*");
  return new RegExp(`^${escaped}$`);
}

/**
 * Serves the original, unoptimized image for an `imageOptimization` target.
 *
 * The emulator has no optimizer; it returns the source bytes so the route and
 * asset can be verified. The source comes from the `url`/`href` query (Next,
 * Astro, Nuxt IPX) or the IPX path form `/_ipx/<mods>/<path>`. A local path is
 * read from the static root; a remote URL is fetched only when the manifest's
 * `imageSettings` allow its host. Anything else falls through to the fallback.
 */
async function serveImagePassthrough(ctx: TargetContext): Promise<boolean> {
  const { req, res, staticDir, imageSettings } = ctx;
  const parsed = new URL(req.url ?? "/", "http://localhost");
  let source =
    parsed.searchParams.get("url") ?? parsed.searchParams.get("href") ?? "";

  // IPX path form: /_ipx/w_128/sky.png or /_ipx/_/sky.png
  if (!source) {
    const ipx = /^\/(?:.*\/)?_ipx\/[^/]+(\/.+)$/.exec(parsed.pathname);
    if (ipx) source = ipx[1];
  }
  if (!source) return false;

  res.setHeader("x-amplify-emulator-image", "passthrough-unoptimized");

  if (/^https?:\/\//.test(source)) {
    let remote: URL;
    try {
      remote = new URL(source);
    } catch {
      return false;
    }
    if (!isAllowedRemoteImage(remote, imageSettings)) {
      console.error(
        `[imageOptimization] refusing remote image ${remote.hostname}: not in imageSettings.domains/remotePatterns`,
      );
      return false;
    }
    // The hosted optimizer fetches only public origins. A `remotePatterns`
    // wildcard must not turn the emulator into a proxy to the developer's own
    // machine or network: the host is resolved once, every address must be
    // public unicast, and the connection is pinned to that address so a name
    // whose answer changes between check and connect gains nothing.
    // AMPLIFY_EMULATOR_ALLOW_PRIVATE_IMAGE_HOSTS=1 lifts the public-address
    // requirement for a test that stands in a local server for the remote host.
    const allowPrivate =
      process.env.AMPLIFY_EMULATOR_ALLOW_PRIVATE_IMAGE_HOSTS === "1";
    const address = allowPrivate
      ? remote.hostname.replace(/^\[|\]$/g, "")
      : await resolvePublicAddress(remote.hostname);
    if (!address) {
      console.error(
        `[imageOptimization] refusing remote image ${remote.hostname}: resolves to a private, loopback or link-local address`,
      );
      return false;
    }
    try {
      const upstream = await fetchPinned(remote, address);
      if (upstream.status >= 300 && upstream.status < 400) {
        console.error(
          `[imageOptimization] refusing remote image ${remote.hostname}: upstream redirected (${upstream.status})`,
        );
        return false;
      }
      if (upstream.status < 200 || upstream.status >= 300) return false;
      const buf = upstream.body;
      res.setHeader(
        "content-type",
        upstream.headers["content-type"] ?? "application/octet-stream",
      );
      res.setHeader("content-length", String(buf.length));
      applyHeaderLayers(res, ctx);
      res.writeHead(200);
      res.end(buf);
      return true;
    } catch (err) {
      console.error(
        `[imageOptimization] could not fetch remote image ${source}: ${(err as Error).message}`,
      );
      return false;
    }
  }

  if (!staticDir) return false;
  const localPath = source.startsWith("/") ? source : `/${source}`;
  return serveStaticFile(
    staticDir,
    localPath.split("?")[0],
    undefined,
    res,
    (r) => applyHeaderLayers(r, ctx),
  );
}

async function handleTarget(
  target: RouteTarget,
  fallback: RouteTarget | undefined,
  ctx: TargetContext,
): Promise<void> {
  const { req, res, staticDir, routeStatusCode } = ctx;

  const layer = (target: http.ServerResponse) => applyHeaderLayers(target, ctx);

  const runFallback = () => {
    if (fallback) {
      return handleTarget(fallback, undefined, ctx);
    }
    res.writeHead(404);
    res.end("Not Found");
  };

  switch (target.kind) {
    case "static": {
      const urlPath = (req.url ?? "/").split("?")[0];
      // No static root is a miss, not a 404: `staticAssets: ""` with
      // `fallback: compute` is a valid SSR-rewrite manifest whose fallback must run.
      const served = staticDir
        ? serveStaticFile(staticDir, urlPath, target.cacheControl, res, layer)
        : false;
      if (!served) await runFallback();
      break;
    }
    case "rewrite": {
      // The URL the client sees is unchanged; the response comes from the
      // rewritten path in the static origin (e.g. `/` -> `/index.html`). If the
      // file is absent the fallback runs with the ORIGINAL url, which is what
      // a compute fallback expects.
      const targetPath = interpolateTargetUri(
        target.targetUri,
        ctx.routeMatch,
      ).split("?")[0];
      const served = staticDir
        ? serveStaticFile(
            staticDir,
            targetPath,
            target.cacheControl,
            res,
            layer,
          )
        : false;
      if (!served) await runFallback();
      break;
    }
    case "compute":
      proxyToCompute(ctx, target.computeName);
      break;
    case "redirect":
      res.setHeader(
        "Location",
        interpolateTargetUri(target.targetUri, ctx.routeMatch),
      );
      layer(res);
      res.writeHead(routeStatusCode ?? target.statusCode);
      res.end();
      break;
    case "imageOptimization": {
      const served = await serveImagePassthrough(ctx);
      if (!served) await runFallback();
      break;
    }
    default: {
      // `headers` is non-terminal and handled in the route loop; anything else
      // is a kind the emulator does not implement.
      res.writeHead(500);
      res.end(`Unsupported target kind: ${target.kind}`);
    }
  }
}

async function handleRequest(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  manifest: HostingManifest,
  staticDir: string | undefined,
  fleet: ComputeFleet,
): Promise<void> {
  let body: Buffer | undefined;
  let responseHeaderOps: HeaderOp[] = [];

  // ─── middleware.preCache: runs before routing ────────────────────────────
  const middleware = manifest.middleware?.preCache;
  if (middleware && matchesMiddleware(middleware, req)) {
    const lookup = fleet.lookup(middleware.computeName);
    if (lookup.kind !== "running") {
      console.error(
        `Bad Gateway: middleware compute "${middleware.computeName}" is not running`,
      );
      res.writeHead(502);
      res.end("Bad Gateway: middleware compute is not running");
      return;
    }
    if (middleware.includeBody) {
      body = await readBody(req);
    }
    let outcome: MiddlewareOutcome;
    try {
      outcome = await invokeMiddleware(req, body, lookup.compute.port);
    } catch (err) {
      console.error(
        `Bad Gateway: middleware failed: ${(err as Error).message}`,
      );
      res.writeHead(502);
      res.end("Bad Gateway: middleware compute failed");
      return;
    }
    if (outcome.kind === "earlyResponse") {
      res.writeHead(outcome.status, outcome.headers);
      res.end(outcome.body);
      return;
    }
    if (outcome.kind === "modifiedRequest") {
      applyRequestModifications(req, outcome);
      responseHeaderOps = outcome.responseHeaderOps;
    }
    // With includeBody the buffered body is replayed to the compute; without
    // it `req` was never read and is piped to the compute as usual.
  }

  // ─── route resolution ────────────────────────────────────────────────────
  // First match wins, except that a `headers`-kind route is non-terminal: its
  // headers accumulate and evaluation continues with the routes after it. A
  // route whose condition fails is skipped the same way, as the platform
  // does. The serving route's own headers win over accumulated ones.
  const urlPath = (req.url ?? "/").split("?")[0];
  let accumulatedHeaders: Record<string, string> = {};
  let fromIndex = 0;
  for (;;) {
    const match = findMatchingRouteFrom(
      manifest.routes,
      urlPath,
      req.method,
      fromIndex,
    );
    if (!match) {
      for (const [key, value] of Object.entries(accumulatedHeaders)) {
        res.setHeader(key, value);
      }
      res.writeHead(404);
      res.end("Not Found");
      return;
    }

    const { route, index } = match;
    fromIndex = index + 1;
    const target = resolveTarget(route, req);
    if (target === undefined) continue;

    // Route headers apply only when the route's own target was selected. (A
    // route with no target, which the platform rejects, serves its fallback
    // here without them.)
    const ownTargetSelected = target === route.target;
    const routeHeaders = ownTargetSelected
      ? { ...accumulatedHeaders, ...route.headers }
      : accumulatedHeaders;

    if (target.kind === "headers") {
      accumulatedHeaders = routeHeaders;
      continue;
    }

    let routeMatch: RegExpExecArray | null = null;
    try {
      routeMatch = new RegExp(route.source).exec(urlPath);
    } catch {
      routeMatch = null;
    }

    await handleTarget(target, ownTargetSelected ? route.fallback : undefined, {
      req,
      res,
      staticDir,
      fleet,
      routeStatusCode: route.statusCode,
      body,
      routeMatch,
      imageSettings: manifest.imageSettings,
      routeHeaders,
      responseHeaderOps,
    });
    return;
  }
}

async function main(): Promise<void> {
  const config = parseArgs();
  const manifest = loadManifest(config.outputDir);
  const staticDir = manifest.staticAssets
    ? path.join(config.outputDir, manifest.staticAssets)
    : undefined;

  const fleet = await startComputeFleet(manifest, config.outputDir);

  const server = http.createServer((req, res) => {
    handleRequest(req, res, manifest, staticDir, fleet).catch(
      (err: unknown) => {
        console.error(`Request failed: ${(err as Error).message}`);
        if (!res.headersSent) {
          res.writeHead(500);
        }
        res.end("Internal Server Error");
      },
    );
  });

  server.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EADDRINUSE") {
      console.error(`Error: port ${config.port} is already in use`);
      process.exit(1);
    }
    throw err;
  });

  server.listen(config.port, () => {
    console.log(
      `Hosting emulator listening on http://localhost:${config.port}`,
    );
  });

  const shutdown = () => {
    console.log("Shutting down...");
    fleet.shutdown();
    server.close();
    process.exit(0);
  };

  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

main().catch((err: unknown) => {
  console.error(`Error: ${(err as Error).message}`);
  process.exit(1);
});
