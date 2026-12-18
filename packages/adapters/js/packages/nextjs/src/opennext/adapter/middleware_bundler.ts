import * as buildHelper from "@opennextjs/aws/build/helper.js";
import logger from "@opennextjs/aws/logger.js";
import { bundleProxyEntrypoint } from "@aws-amplifygen3/nodejs-server-runtime/builder";
import { build as esbuildBuild } from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  hasNodeRuntimeMiddleware,
  readRequiredServerConfig,
} from "./build_analyzer.js";
import {
  pickBasePath,
  pickMiddlewareNextConfig,
  renderAdapterImport,
  renderCreateHandlerCall,
} from "../../runtime/i18n-middleware.js";
import { resolveRuntimeFile } from "./compute_generator.js";
import { MIDDLEWARE_COMPUTE_NAME } from "./types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Single source of truth for the middleware health-check path.
const MIDDLEWARE_HEALTH_PATH = "/__amplify_middleware_health";

export async function bundleMiddleware(
  options: buildHelper.BuildOptions,
  amplifyOutputDir: string,
): Promise<boolean> {
  // A Node-runtime middleware (`proxy.ts` on Next.js 16.0–16.1, or a
  // `middleware.ts` declaring `runtime: "nodejs"`) is not an edge function:
  // OpenNext bundles it as a loader for `.next/server/middleware.js`, which
  // this compute does not ship, and Next.js records no matchers for it in
  // middleware-manifest.json, so no manifest entry would be emitted either.
  // Before this check the build silently produced an app with NO middleware —
  // auth gates and redirects simply absent in production. Refuse instead.
  if (hasNodeRuntimeMiddleware(options.appBuildOutputPath)) {
    throw new Error(
      [
        "Node.js-runtime middleware is not supported by the OpenNext build path " +
          `(Next.js ${options.nextVersion}).`,
        "Your middleware was compiled for the Node.js runtime (a `proxy.ts` file, or " +
          '`export const config = { runtime: "nodejs" }` in middleware.ts), so it ' +
          "cannot be deployed as an edge compute and would be dropped.",
        "Fix one of:",
        "  - rename proxy.ts to middleware.ts and export `middleware` (edge runtime), or",
        "  - upgrade to Next.js >= 16.2, where the native adapter supports proxy.ts.",
      ].join("\n"),
    );
  }

  const middlewareSource = path.join(options.buildDir, "middleware.mjs");
  if (!fs.existsSync(middlewareSource)) {
    return false;
  }

  const middlewareDest = path.join(
    amplifyOutputDir,
    "compute",
    MIDDLEWARE_COMPUTE_NAME,
  );
  fs.mkdirSync(middlewareDest, { recursive: true });

  fs.copyFileSync(
    middlewareSource,
    path.join(middlewareDest, "middleware.mjs"),
  );

  // Fix OpenNext bug: Request spread loses url/method/headers (not own-enumerable).
  //
  // `headers` must be a plain object, not the `Headers` instance. Next's edge
  // adapter rebuilds the middleware request headers with
  // `Object.entries(request.headers)`, which yields no entries for a `Headers`
  // instance — every request header (notably `Cookie`) is silently dropped, so
  // `request.cookies` and `request.headers` are empty inside middleware.
  const middlewareMjsPath = path.join(middlewareDest, "middleware.mjs");
  const middlewareMjsContent = fs.readFileSync(middlewareMjsPath, "utf-8");
  const spreadRegex =
    /request:\s*\{\s*\.\.\.request,\s*page:\s*\{\s*name:\s*correspondingRoute\.name\s*\}\s*\}/;
  const spreadFix = `request: {
      ...request,
      url: request.url,
      method: request.method,
      headers: Object.fromEntries(request.headers),
      body: request.body,
      page: {
        name: correspondingRoute.name
      }
    }`;
  if (spreadRegex.test(middlewareMjsContent)) {
    fs.writeFileSync(
      middlewareMjsPath,
      middlewareMjsContent.replace(spreadRegex, spreadFix),
    );
  } else {
    logger.warn(
      "middleware.mjs spread pattern not found — patch skipped. " +
        "Verify middleware works if the upstream OpenNext version changed.",
    );
  }

  // 1. Bundle createHandler(middleware) → handler.mjs.
  const adapterSourcePath = resolveRuntimeFile(
    __dirname,
    "middleware-adapter.ts",
  );
  const serverConfig = readRequiredServerConfig(options.appBuildOutputPath);
  const middlewareNextConfig = pickMiddlewareNextConfig(serverConfig);
  const middlewareBasePath = pickBasePath(serverConfig);
  const handlerEntrypointCode = [
    `import middleware from "./middleware.mjs";`,
    renderAdapterImport(adapterSourcePath, middlewareNextConfig),
    `export default ${renderCreateHandlerCall(undefined, middlewareNextConfig, middlewareBasePath)};`,
  ].join("\n");
  const handlerEntrypointPath = path.join(middlewareDest, "_handler_entry.mjs");
  fs.writeFileSync(handlerEntrypointPath, handlerEntrypointCode);

  await esbuildBuild({
    entryPoints: [handlerEntrypointPath],
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node20",
    outfile: path.join(middlewareDest, "handler.mjs"),
    external: ["./middleware.mjs"],
  });
  fs.unlinkSync(handlerEntrypointPath);

  // 2. Bundle the HTTP shim → http-server.mjs.
  const httpServerSourcePath = resolveRuntimeFile(
    __dirname,
    "middleware-http-server.ts",
  );
  await esbuildBuild({
    entryPoints: [httpServerSourcePath],
    bundle: true,
    format: "esm",
    platform: "node",
    target: "node20",
    outfile: path.join(middlewareDest, "http-server.mjs"),
  });

  // 3. Generate server.mjs — wires handler onto the pre-bound server.
  const serverCode = [
    `const { default: handler } = await import("./handler.mjs");`,
    `const { createMiddlewareHttpServer } = await import("./http-server.mjs");`,
    ``,
    `const shimServer = createMiddlewareHttpServer(handler, {`,
    `  healthPath: ${JSON.stringify(MIDDLEWARE_HEALTH_PATH)},`,
    `});`,
    ``,
    `// Swap the early placeholder with the real middleware shim.`,
    `globalThis.__middlewareHandler = (req, res) => shimServer.emit("request", req, res);`,
    ``,
  ].join("\n");
  fs.writeFileSync(path.join(middlewareDest, "server.mjs"), serverCode);

  // 4. Bundle proxy entrypoint → index.js (host runtime handler).
  //    Port is bound synchronously in the banner (CJS) before ESM evaluation.
  const earlyBindBanner = [
    `var __amplifyHttp = require("http");`,
    `var __amplifyAsyncHooks = require("async_hooks");`,
    `if (!globalThis.__openNextAls) globalThis.__openNextAls = new __amplifyAsyncHooks.AsyncLocalStorage();`,
    `var __earlyServer = __amplifyHttp.createServer(function(req, res) {`,
    `  var p = (req.url || "/").split("?")[0];`,
    `  if (p === ${JSON.stringify(MIDDLEWARE_HEALTH_PATH)}) {`,
    `    res.writeHead(200, {"content-type":"text/plain"});`,
    `    res.end("ok");`,
    `    return;`,
    `  }`,
    `  if (globalThis.__middlewareHandler) {`,
    `    globalThis.__middlewareHandler(req, res);`,
    `  } else {`,
    `    res.writeHead(503);`,
    `    res.end("middleware not ready");`,
    `  }`,
    `});`,
    `var __ep = process.env.AWS_LAMBDA_HTTP_ENDPOINT || "localhost:3000";`,
    `var __ci = __ep.lastIndexOf(":");`,
    `var __host = __ci > 0 ? __ep.slice(0, __ci) : "localhost";`,
    `var __port = __ci > 0 ? Number(__ep.slice(__ci + 1)) : 3000;`,
    `if (!Number.isInteger(__port) || __port < 1) {`,
    `  throw new Error("[middleware] invalid port in AWS_LAMBDA_HTTP_ENDPOINT: " + __ep);`,
    `}`,
    `__earlyServer.on("error", function(e) {`,
    `  console.error("[middleware] early-bind server failed on " + __host + ":" + __port + ":", e.message);`,
    `  process.exit(1);`,
    `});`,
    `__earlyServer.listen(__port, __host);`,
    `globalThis.__middlewareServer = __earlyServer;`,
  ].join("\n");

  await bundleProxyEntrypoint({
    callerDir: __dirname,
    outfile: path.join(middlewareDest, "index.js"),
    searchPaths: [
      "runtime",
      path.join("..", "src", "runtime"),
      path.join("..", "runtime"),
      path.join("..", "..", "..", "src", "opennext", "runtime"),
    ],
    entrypointFilename: "middleware-proxy-entrypoint.ts",
    external: ["./server.mjs"],
    define: {
      __MIDDLEWARE_HEALTH_PATH__: JSON.stringify(MIDDLEWARE_HEALTH_PATH),
    },
    extraBannerJs: earlyBindBanner,
    // Every .js at this root is ESM; declare it and skip Node's CJS-first reparse.
    esmPackageJson: true,
  });

  logger.info(`Bundled middleware adapter to ${middlewareDest}`);
  return true;
}
