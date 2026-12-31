import * as buildHelper from "@opennextjs/aws/build/helper.js";
import logger from "@opennextjs/aws/logger.js";
import { bundleProxyEntrypoint } from "@aws-amplifygen3/nodejs-server-runtime/builder";
import fsExtra from "fs-extra";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { hasCustomerCacheHandler, readBasePath } from "./build_analyzer.js";
import { buildPagesCacheTagInstaller } from "../runtime/pages-cache-tag.js";
import { buildOnDemandPurgeInstaller } from "../runtime/pages-on-demand-purge.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Anchor for mid-file patches to the standalone server. Next.js standalone
// builds below 16.2 inline the resolved config as a literal object and hand it
// to the server via this env assignment; patches insert config overrides
// immediately before it so the server reads the overridden values.
const STANDALONE_CONFIG_ANCHOR_RE =
  /process\.env\.__NEXT_PRIVATE_STANDALONE_CONFIG\s*=\s*JSON\.stringify\((\w+)\)/;

export function copyServerFunction(
  options: buildHelper.BuildOptions,
  computeName: string,
  amplifyOutputDir: string,
): { computeDest: string; computePackagePath: string; packagePath: string } {
  const computeSource = path.join(
    options.outputDir,
    "server-functions",
    computeName,
  );
  const computeDest = path.join(amplifyOutputDir, "compute", computeName);
  if (!fs.existsSync(computeSource)) {
    throw new Error(
      `[Next.js] Compute bundling failed: server function directory not found at ${computeSource}. Ensure the upstream build produced server functions.`,
    );
  }
  fsExtra.copySync(computeSource, computeDest);
  logger.info(`Copied server function to ${computeDest}`);

  // For a monorepo (npm-workspaces) app, OpenNext nests the standalone server
  // under the app's package path (e.g. compute/default/apps/web); for a
  // single-package app this is empty and the server sits at the compute root.
  // The manifest entrypoint and the ISR /var/task paths must both account for
  // this nesting, so the relative packagePath is returned to callers.
  const packagePath = path.relative(
    options.monorepoRoot,
    options.appBuildOutputPath,
  );

  const computePackagePath = path.join(computeDest, packagePath);
  return { computeDest, computePackagePath, packagePath };
}

export function copyStandaloneServer(
  options: buildHelper.BuildOptions,
  computePackagePath: string,
): void {
  const packagePath = path.relative(
    options.monorepoRoot,
    options.appBuildOutputPath,
  );
  const standaloneServerSource = path.join(
    options.appBuildOutputPath,
    ".next",
    "standalone",
    packagePath,
    "server.js",
  );
  if (!fs.existsSync(standaloneServerSource)) {
    throw new Error(
      `[Next.js] Compute bundling failed: standalone server.js not found at ${standaloneServerSource}. Ensure output: 'standalone' is set in next.config.js.`,
    );
  }

  fs.copyFileSync(
    standaloneServerSource,
    path.join(computePackagePath, "server.js"),
  );
  logger.info("Copied standalone server.js to compute directory");
  patchViewerHost(path.join(computePackagePath, "server.js"));
}

/**
 * Next builds `request.url` from the hostname the standalone server listens
 * on, so behind the platform's proxy every route saw the compute's own
 * address. With `trustHostHeader` and no `fetchHostname` during
 * `attachRequestMeta`, Next uses the Host header instead; the compute
 * entrypoint restores Host from X-Forwarded-Host. Same patch as the native
 * adapter's generated server.cjs.
 */
export function patchViewerHost(serverJsPath: string): void {
  const original = fs.readFileSync(serverJsPath, "utf-8");
  const match = original.match(STANDALONE_CONFIG_ANCHOR_RE);
  if (!match) {
    throw new Error(
      "[Next.js] viewer host patch failed: could not locate the inlined " +
        "__NEXT_PRIVATE_STANDALONE_CONFIG assignment in standalone server.js.",
    );
  }
  const marker = "/* amplify:viewer-host */";
  if (original.includes(marker)) return;
  const configVar = match[1];
  const patch = [
    marker,
    `${configVar}.experimental = Object.assign({}, ${configVar}.experimental, { trustHostHeader: true });`,
    `{`,
    `  const NextNodeServer = require('next/dist/server/next-server').default;`,
    `  const attachRequestMeta = NextNodeServer.prototype.attachRequestMeta;`,
    `  let warnedAsync = false;`,
    `  if (typeof attachRequestMeta === 'function') {`,
    `    NextNodeServer.prototype.attachRequestMeta = function (...args) {`,
    `      // Security: force the self-referential server-action fetch back`,
    `      // through the viewer edge. When an action calls redirect() (or`,
    `      // forwards an action) to an app-relative path, Next renders that`,
    `      // target in-process by fetching process.env.__NEXT_PRIVATE_ORIGIN,`,
    `      // which startServer sets to this compute's own http://<host>:<port>;`,
    `      // on Next 15.5 the action handler falls back to the request Host when`,
    `      // that var is unset. Either way the inner fetch never leaves the`,
    `      // render compute, so it bypasses the middleware compute (the platform`,
    `      // runs middleware once, in front of routing, and the render compute`,
    `      // has no middleware). An unauthenticated caller could thus post a`,
    `      // public action with next="/protected" and read a page guarded only`,
    `      // by middleware, then harvest its action ids. Deleting`,
    `      // __NEXT_PRIVATE_ORIGIN here, on every request (attachRequestMeta runs`,
    `      // per request, after startServer's listening handler has set the var),`,
    `      // makes Next build the inner fetch from the per-request viewer origin`,
    `      // (Host, kept correct by the fetchHostname clear below), so it`,
    `      // re-enters the edge where middleware runs. The inner request is a`,
    `      // plain render (GET), not an action, so there is no forwarding loop.`,
    `      // Done per request, not on a startup timer, so a slow cold start or a`,
    `      // non-IP HOSTNAME cannot leave the var set. Same intent as the native`,
    `      // adapter's server.cjs patch.`,
    `      delete process.env.__NEXT_PRIVATE_ORIGIN;`,
    `      const fetchHostname = this.fetchHostname;`,
    `      this.fetchHostname = undefined;`,
    `      let result;`,
    `      try { result = attachRequestMeta.apply(this, args); } finally { this.fetchHostname = fetchHostname; }`,
    `      if (result && typeof result.then === 'function' && !warnedAsync) {`,
    `        warnedAsync = true;`,
    `        console.warn('[nextjs] attachRequestMeta returned a promise; request.url may carry the compute hostname instead of the viewer host.');`,
    `      }`,
    `      return result;`,
    `    };`,
    `  } else {`,
    `    console.warn('[nextjs] next-server has no attachRequestMeta; request.url will carry the compute hostname instead of the viewer host. Server-action redirects will not be re-checked by middleware.');`,
    `  }`,
    `}`,
    "",
  ].join("\n");
  fs.writeFileSync(
    serverJsPath,
    original.replace(STANDALONE_CONFIG_ANCHOR_RE, `${patch}${match[0]}`),
  );
  logger.info("Patched standalone server.js to build request URLs from Host");
}

/**
 * The compute runtime starts `index.js`. This root holds OpenNext's CommonJS
 * `server.js`, so it cannot be declared ESM; an ESM `index.js` beside it would
 * be reparsed with a MODULE_TYPELESS_PACKAGE_JSON warning on every cold start.
 * The proxy bundle is therefore `proxy-entrypoint.mjs`, and `index.js` is a
 * loader that only `import()`s it, which parses the same way as CommonJS or ESM.
 */
export const PROXY_BUNDLE_FILENAME = "proxy-entrypoint.mjs";

export async function bundleComputeProxyEntrypoint(
  computePackagePath: string,
): Promise<void> {
  await bundleProxyEntrypoint({
    callerDir: __dirname,
    outfile: path.join(computePackagePath, PROXY_BUNDLE_FILENAME),
    searchPaths: [
      "runtime",
      path.join("..", "src", "runtime"),
      path.join("..", "runtime"),
      path.join("..", "..", "..", "src", "opennext", "runtime"),
    ],
  });
  fs.writeFileSync(
    path.join(computePackagePath, "index.js"),
    `import("./${PROXY_BUNDLE_FILENAME}").catch((err) => { console.error(err); process.exit(1); });\n`,
  );
  logger.info(`Bundled runtime proxy entrypoint as ${PROXY_BUNDLE_FILENAME}`);
}

/**
 * Write `index.js` at the compute root that loads the app's nested entrypoint.
 *
 * The compute runtime starts `index.js` at the root of the compute artifact and
 * does not read the manifest's `entrypoint`. In a monorepo the server sits at
 * `<packagePath>/index.js` and nothing would exist at the root (the root
 * `index.mjs` OpenNext writes only re-exports its Lambda `handler`). The shim
 * uses only a relative dynamic `import()`, which loads the same way whether the
 * root is treated as CommonJS or as ESM.
 */
export function writeRootEntrypoint(
  computeDest: string,
  packagePath: string,
): void {
  if (packagePath.startsWith("..") || path.isAbsolute(packagePath)) {
    throw new Error(
      `[Next.js] compute generation failed: project directory is not inside the repository root (package path "${packagePath}").`,
    );
  }
  const rootEntrypoint = path.join(computeDest, "index.js");
  if (fs.existsSync(rootEntrypoint)) {
    throw new Error(
      `[Next.js] compute generation failed: ${rootEntrypoint} already exists. ` +
        `A repo-root index.js was copied into the bundle, so the compute root ` +
        `entrypoint cannot be written.`,
    );
  }
  const nestedEntrypoint = `./${packagePath.split(path.sep).join("/")}/index.js`;
  fs.writeFileSync(
    rootEntrypoint,
    `import(${JSON.stringify(nestedEntrypoint)}).catch((err) => {\n` +
      `  console.error(err);\n` +
      `  process.exit(1);\n` +
      `});\n`,
  );
  logger.info(`Wrote compute root index.js loading ${nestedEntrypoint}`);
}

export function injectIsrCacheHandler(
  computePackagePath: string,
  appBuildOutputPath: string,
  nextVersion: string,
  computeDest: string = computePackagePath,
): void {
  if (buildHelper.compareSemver(nextVersion, ">=", "16.2")) {
    return;
  }

  if (hasCustomerCacheHandler(appBuildOutputPath)) {
    return;
  }

  const handlerFilename = "isr-cache-handler.cjs";
  let handlerSource: string;
  try {
    handlerSource = resolveRuntimeFile(__dirname, handlerFilename);
  } catch {
    throw new Error("ISR cache handler source not found");
  }

  const destDir = path.join(computePackagePath, ".next");
  const destPath = path.join(destDir, handlerFilename);

  fs.mkdirSync(destDir, { recursive: true });
  fs.copyFileSync(handlerSource, destPath);
  logger.info("Copied isr-cache-handler.cjs to compute output");

  // The standalone runtime serves from the config inlined into server.js via
  // __NEXT_PRIVATE_STANDALONE_CONFIG, not from required-server-files.json.
  // Patching only the latter leaves the inlined config with no cacheHandler
  // and a non-zero cacheMaxMemorySize, so Next.js uses its in-memory cache and
  // never invokes the Amplify handler. Patch the inlined config as well.
  patchStandaloneServerConfig(computePackagePath, handlerFilename);

  // Stamp Pages Router ISR/SSG responses with the Amplify purge tag. Placed here
  // so it inherits the >= 16.2 early-return and the customer-cacheHandler guard
  // above, scoping it to the same Next range as the ISR cache handler.
  appendPagesCacheTagWrapper(
    computePackagePath,
    readBasePath(appBuildOutputPath),
  );

  // Purge the edge on Pages Router on-demand revalidate, upstream of the render
  // and its ResponseCache coalescing. Appended after the stamp wrapper so the
  // purge IIFE lands last, past the trailing startServer(...) that populates the
  // router-server registry it hooks.
  appendOnDemandPurgeWrapper(
    computePackagePath,
    readBasePath(appBuildOutputPath),
  );

  const requiredServerFilesPath = path.join(
    destDir,
    "required-server-files.json",
  );
  if (!fs.existsSync(requiredServerFilesPath)) {
    return;
  }

  let data;
  try {
    data = JSON.parse(fs.readFileSync(requiredServerFilesPath, "utf-8"));
  } catch (err: unknown) {
    throw new Error(
      `Failed to parse ${requiredServerFilesPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  // The deploy packages the compute `directory` (compute/<name>) as the Lambda
  // task root (/var/task), so the handler path must be relative to computeDest.
  // For a monorepo app the handler lives at <computeDest>/<packagePath>/.next,
  // yielding /var/task/<packagePath>/.next/isr-cache-handler.cjs.
  const runtimeHandlerPath = path.join(
    "/var/task",
    path.relative(computeDest, destPath),
  );
  data.config = data.config ?? {};
  data.config.cacheHandler = runtimeHandlerPath;
  data.config.cacheMaxMemorySize = 0;
  fs.writeFileSync(requiredServerFilesPath, JSON.stringify(data, null, 2));
  logger.info(
    "Patched required-server-files.json with ISR cache handler config",
  );
}

/**
 * Patches the inlined Next config in the standalone server.js so the Amplify ISR
 * cache handler is active at runtime.
 *
 * Next.js standalone builds below 16.2 inline the resolved config as a literal
 * object and pass it to the server via `__NEXT_PRIVATE_STANDALONE_CONFIG`. The
 * handler path is computed at runtime from `__dirname` so the same bundle works
 * both locally (hosting emulator) and on the deployment host, where the compute
 * package lives at a different absolute path.
 */
function patchStandaloneServerConfig(
  computePackagePath: string,
  handlerFilename: string,
): void {
  const serverJsPath = path.join(computePackagePath, "server.js");
  if (!fs.existsSync(serverJsPath)) {
    throw new Error(
      `[Next.js] ISR cache handler injection failed: standalone server.js not found at ${serverJsPath}`,
    );
  }

  const original = fs.readFileSync(serverJsPath, "utf-8");
  const match = original.match(STANDALONE_CONFIG_ANCHOR_RE);
  if (!match) {
    throw new Error(
      "[Next.js] ISR cache handler injection failed: could not locate the inlined " +
        "__NEXT_PRIVATE_STANDALONE_CONFIG assignment in standalone server.js. The ISR " +
        "cache handler would not be invoked at runtime.",
    );
  }

  const configVar = match[1];
  const handlerPathExpr = `require("path").join(__dirname, ".next", ${JSON.stringify(handlerFilename)})`;

  if (original.includes(`${configVar}.cacheHandler = ${handlerPathExpr}`)) {
    return;
  }

  const override =
    `${configVar}.cacheHandler = ${handlerPathExpr}; ` +
    `${configVar}.cacheMaxMemorySize = 0;\n`;
  const patched = original.replace(
    STANDALONE_CONFIG_ANCHOR_RE,
    `${override}${match[0]}`,
  );
  fs.writeFileSync(serverJsPath, patched);
  logger.info(
    "Patched inlined Next config in standalone server.js with ISR cache handler",
  );
}

/**
 * Forces `compress: false` in the inlined standalone config so Next's built-in
 * compression middleware never runs: it buffers the whole response before
 * flushing, defeating React Suspense streaming behind the hosting runtime's
 * HTTP frontend, and the CDN compresses at the edge anyway. Mirrors the native
 * adapter's `modifyConfig` (packages/nextjs adapter.ts), which covers the
 * >= 16.2 delegated path — hence the same version guard here.
 *
 * Unlike the ISR patch this is not gated on a customer cache handler:
 * compression must be off for every build served through this compute, so it
 * is invoked unconditionally from the adapter.
 */
export function disableResponseCompression(
  computePackagePath: string,
  nextVersion: string,
): void {
  if (buildHelper.compareSemver(nextVersion, ">=", "16.2")) {
    return;
  }

  const serverJsPath = path.join(computePackagePath, "server.js");
  if (!fs.existsSync(serverJsPath)) {
    throw new Error(
      `[Next.js] compress:false injection failed: standalone server.js not found at ${serverJsPath}`,
    );
  }

  const original = fs.readFileSync(serverJsPath, "utf-8");
  const match = original.match(STANDALONE_CONFIG_ANCHOR_RE);
  if (!match) {
    throw new Error(
      "[Next.js] compress:false injection failed: could not locate the inlined " +
        "__NEXT_PRIVATE_STANDALONE_CONFIG assignment in standalone server.js. " +
        "Next's compression middleware would buffer responses and break streaming.",
    );
  }

  const configVar = match[1];
  const override = `${configVar}.compress = false;\n`;

  if (original.includes(override)) {
    return;
  }

  const patched = original.replace(
    STANDALONE_CONFIG_ANCHOR_RE,
    `${override}${match[0]}`,
  );
  fs.writeFileSync(serverJsPath, patched);
  logger.info(
    "Forced compress:false in standalone server.js (preserves response streaming)",
  );
}

/**
 * Appends the Pages Router cache-tag stamper to the standalone server.js so
 * ISR/SSG responses served through the Pages Router carry the Amplify purge tag.
 *
 * The standalone `server.js` is loaded via `require()`, so an end-of-file IIFE
 * runs at module load and monkeypatches `http.ServerResponse.prototype` before
 * any request is served (see `buildPagesCacheTagInstaller`). The append targets
 * end-of-file while `patchStandaloneServerConfig` targets a mid-file anchor, so
 * a fresh read here sees the config-patched file and the two do not interfere.
 *
 * `basePath` is baked into the installer as a build-time constant so the runtime
 * page-path canonicalization strips it before deriving the tag, keeping the HTML
 * and `_next/data` tags aligned under a configured `basePath`.
 */
export function appendPagesCacheTagWrapper(
  computePackagePath: string,
  basePath: string,
): void {
  const serverJsPath = path.join(computePackagePath, "server.js");
  if (!fs.existsSync(serverJsPath)) {
    throw new Error(
      `[Next.js] Pages Router cache-tag injection failed: standalone server.js not found at ${serverJsPath}`,
    );
  }

  const original = fs.readFileSync(serverJsPath, "utf-8");
  if (original.includes("__amplifyPagesCacheTag")) {
    return;
  }

  const patched = original + "\n" + buildPagesCacheTagInstaller(basePath);
  fs.writeFileSync(serverJsPath, patched);
  logger.info(
    "Appended Pages Router cache-tag wrapper to standalone server.js",
  );
}

/**
 * Appends the Pages Router on-demand purge wrapper to the standalone server.js
 * so an on-demand `res.revalidate()` fires the edge-cache purge upstream of the
 * render (and its `ResponseCache` coalescing), rather than from the cache
 * handler's `set()`.
 *
 * Like `appendPagesCacheTagWrapper` this appends an end-of-file IIFE, so a fresh
 * read here sees the config-patched and cache-tag-wrapped file and the appends do
 * not interfere. It is invoked after `appendPagesCacheTagWrapper`, so the purge
 * IIFE is the last statement in the file: it runs after the trailing
 * `startServer(...)` has populated Next's router-server registry that the wrapper
 * hooks.
 *
 * `basePath` is baked into the installer as a build-time constant so the runtime
 * page-path canonicalization strips it before deriving the purge tag, keeping the
 * tag aligned with the serve-side stamp under a configured `basePath`.
 */
export function appendOnDemandPurgeWrapper(
  computePackagePath: string,
  basePath: string,
): void {
  const serverJsPath = path.join(computePackagePath, "server.js");
  if (!fs.existsSync(serverJsPath)) {
    throw new Error(
      `[Next.js] Pages Router on-demand purge injection failed: standalone server.js not found at ${serverJsPath}`,
    );
  }

  const original = fs.readFileSync(serverJsPath, "utf-8");
  if (original.includes("__amplifyOnDemandPurgeInstalled")) {
    return;
  }

  const patched = original + "\n" + buildOnDemandPurgeInstaller(basePath);
  fs.writeFileSync(serverJsPath, patched);
  logger.info(
    "Appended Pages Router on-demand purge wrapper to standalone server.js",
  );
}

export function clearMiddlewareManifest(computePackagePath: string): void {
  // Clear middleware-manifest.json in the compute bundle so the Next.js
  // server doesn't attempt to run middleware at the origin — middleware is
  // handled by a dedicated pre-cache compute instead.
  const middlewareManifestPath = path.join(
    computePackagePath,
    ".next",
    "server",
    "middleware-manifest.json",
  );
  if (fs.existsSync(middlewareManifestPath)) {
    fs.writeFileSync(middlewareManifestPath, "{}");
    logger.info("Cleared middleware-manifest.json in compute bundle");
  }
}

// Resolves a runtime file from runtime/ (bundle), ../src/runtime/, ../runtime/
// (source under vitest), or ../../../src/opennext/runtime/ (tsc output in
// dist/opennext/adapter/).
export function resolveRuntimeFile(
  callerDir: string,
  filename: string,
): string {
  const searchPaths = [
    "runtime",
    path.join("..", "src", "runtime"),
    path.join("..", "runtime"),
    path.join("..", "..", "..", "src", "opennext", "runtime"),
  ];
  const candidates = searchPaths.map((rel) =>
    path.join(callerDir, rel, filename),
  );
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    `Middleware bundling failed: ${filename} not found. ` +
      `Searched: ${candidates.join(", ")}`,
  );
}
