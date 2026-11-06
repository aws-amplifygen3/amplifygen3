/**
 * Build-pipeline integration tests for the Amplify cache handler integration.
 *
 * Gated by TEST_INTEGRATION=true. When the variable is unset the suite is
 * skipped cleanly (mirroring how the E2E suite gates with TEST_E2E) so the
 * default `vitest run` is unaffected.
 *
 * Approach: a real `next build` is not available in this environment, so these
 * tests scaffold a genuine Next.js (>= 16.2) app directory on disk (an ISR page
 * using `export const revalidate = N`, `next.config.js`, `package.json`) and
 * drive the real adapter build pipeline end-to-end: `adapter.modifyConfig`
 * (forces standalone output, injects no cache handler) followed by
 * `adapter.onBuildComplete` (real `bundleCacheHandler` + `patchInlinedConfig` +
 * cache-handler file copy). Only `generateCompute` is mocked to emit a
 * realistic `server.cjs` containing an inlined `const nextConfig = {...}`
 * literal sourced from the resolved config, exactly mirroring what the real
 * compute generator produces. This validates the bundling + inlined-config
 * patching pipeline the cache-handler feature owns.
 *
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import adapter from "../../src/adapter.js";
import {
  CACHE_HANDLER_REQUIRE_EXPRESSION,
  CACHE_HANDLER_FILENAME,
} from "../../src/cache-handler-config.js";

const TEST_INTEGRATION = process.env.TEST_INTEGRATION === "true";
const SUPPORTED_VERSION = "16.2.0";

const SERVER_TRACE_FILE = "next-server.js.nft.json";

/**
 * Mirrors the resolution-relevant shape of a real next@16.3.0 install: `main`
 * points at `dist/server/next.js` and there is NO `exports` field, so both
 * `require('next')` and the deep `next/dist/server/lib/start-server` resolve.
 * The four modules are exactly `SERVER_TRACE_ROOT_SPECIFIERS` (src/server-trace.ts).
 *
 * Fabricating them keeps the suite hermetic (no install, no network) while still
 * satisfying the real contract the production guards enforce — neither guard is
 * weakened or bypassed.
 */
const MINIMAL_NEXT_FILES: ReadonlyArray<readonly [string, string]> = [
  [
    "package.json",
    JSON.stringify(
      { name: "next", version: "16.3.0", main: "./dist/server/next.js" },
      null,
      2,
    ) + "\n",
  ],
  ["dist/server/next.js", "module.exports = {};\n"],
  [
    "dist/server/lib/start-server.js",
    "module.exports = { startServer() {} };\n",
  ],
  ["dist/server/require-hook.js", "module.exports = {};\n"],
  ["dist/server/next-server.js", "module.exports = {};\n"],
];

/**
 * Writes the post-`next build` state this suite depends on: a resolvable `next`
 * install plus the native `next-server.js.nft.json` with distDir-relative
 * entries, so `ensureServerTrace` ACCEPTS the trace and never runs @vercel/nft.
 *
 * Acceptance is earned, not assumed: `unusableServerTraceReason` requires the
 * trace to parse, carry a non-empty `files`, and hold an entry resolving to an
 * EXISTING `next/dist/server/next.js` — which is why the files are written first.
 */
async function writeNativeServerClosure(
  appRoot: string,
  distDir: string,
): Promise<void> {
  const nextDir = path.join(appRoot, "node_modules", "next");
  const traced: string[] = [];
  for (const [relPath, contents] of MINIMAL_NEXT_FILES) {
    const dest = path.join(nextDir, relPath);
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    await fsp.writeFile(dest, contents);
    traced.push(path.relative(distDir, dest).split(path.sep).join("/"));
  }
  await fsp.writeFile(
    path.join(distDir, SERVER_TRACE_FILE),
    JSON.stringify({ version: 1, files: traced.sort() }),
  );
}

/**
 * Mirrors the real `assembleFromDistDir` trace-driven copy (compute-generator.ts):
 * resolve each trace entry against distDir, preserving the path from its first
 * `node_modules` segment on. The compute generator is mocked, so without this the
 * bundle carries no `next` and `assertServerClosurePresent` correctly throws.
 * Driving the copy off the trace (not planting the directory) keeps that
 * assertion meaningful — it still validates a closure produced by assembly.
 */
function copyTracedNodeModules(distDir: string, computeAppDir: string): void {
  const trace = JSON.parse(
    fs.readFileSync(path.join(distDir, SERVER_TRACE_FILE), "utf-8"),
  ) as { files: string[] };
  const marker = `${path.sep}node_modules${path.sep}`;
  for (const entry of trace.files) {
    const src = path.resolve(distDir, entry);
    const nmIndex = src.indexOf(marker);
    if (nmIndex === -1) continue;
    const dest = path.join(computeAppDir, src.slice(nmIndex + 1));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
}

vi.mock("@aws-amplifygen3/deployment-manifest", () => ({
  validateHostingManifest: vi.fn(),
}));

vi.mock("@aws-amplifygen3/deployment-manifest/regex", () => ({
  assertValidRegex: vi.fn(),
}));

/**
 * Mock the compute generator to emit a realistic compute app directory and
 * `server.cjs` containing an inlined `const nextConfig = {...}` literal derived
 * from the resolved build config, mirroring the real `assembleFromDistDir`
 * output that `bundleCacheHandler` patches.
 */
vi.mock("../../src/compute-generator.js", () => ({
  generateCompute: vi.fn(
    async (ctx: any, amplifyDir: string, computeName: string) => {
      const computeDir = path.join(amplifyDir, "compute", computeName);
      const packagePath = path.relative(ctx.repoRoot, ctx.projectDir);
      const computeAppDir = path.join(computeDir, packagePath);
      fs.mkdirSync(computeAppDir, { recursive: true });
      fs.writeFileSync(path.join(computeDir, "index.js"), "");
      const nextConfig = ctx.config ?? {};
      const serverCjs = [
        `const path = require('path');`,
        `process.chdir(__dirname);`,
        `const nextConfig = ${JSON.stringify(nextConfig)};`,
        `process.env.__NEXT_PRIVATE_STANDALONE_CONFIG = JSON.stringify(nextConfig);`,
        `module.exports = { nextConfig };`,
      ].join("\n");
      fs.writeFileSync(path.join(computeAppDir, "server.cjs"), serverCjs);
      fs.writeFileSync(
        path.join(computeAppDir, "package.json"),
        JSON.stringify({ type: "module" }) + "\n",
      );
      copyTracedNodeModules(ctx.distDir, computeAppDir);
    },
  ),
  generateMiddlewareCompute: vi.fn().mockResolvedValue(false),
}));

const EMPTY_ROUTING = {
  beforeMiddleware: [],
  beforeFiles: [],
  afterFiles: [],
  dynamicRoutes: [],
  onMatch: [],
  fallback: [],
  shouldNormalizeNextData: false,
  rsc: {
    header: "RSC",
    varyHeader: "RSC",
    contentTypeHeader: "text/x-component",
    prefetchHeader: "Next-Router-Prefetch",
    suffixes: {
      static: ".rsc",
      dynamic: ".rsc",
      prefetch: ".prefetch.rsc",
    },
  },
};

const EMPTY_OUTPUTS = {
  pages: [],
  appPages: [],
  pagesApi: [],
  appRoutes: [],
  prerenders: [],
  staticFiles: [],
};

/**
 * Scaffolds a genuine Next.js (>= 16.2) app directory containing an ISR page
 * that uses `export const revalidate = N`. Returns the scaffolded app root.
 */
async function scaffoldIsrApp(
  appRoot: string,
  options: { customCacheHandler?: string } = {},
): Promise<void> {
  await fsp.mkdir(path.join(appRoot, "app", "isr"), { recursive: true });

  await fsp.writeFile(
    path.join(appRoot, "package.json"),
    JSON.stringify(
      {
        name: "isr-integration-app",
        private: true,
        scripts: { build: "next build" },
        dependencies: {
          next: "^16.2.0",
          react: "^19.0.0",
          "react-dom": "^19.0.0",
        },
      },
      null,
      2,
    ),
  );

  const configLines = [
    "/** @type {import('next').NextConfig} */",
    "module.exports = {",
    '  output: "standalone",',
  ];
  if (options.customCacheHandler) {
    configLines.push(
      `  cacheHandler: ${JSON.stringify(options.customCacheHandler)},`,
    );
    configLines.push("  cacheMaxMemorySize: 52428800,");
  }
  configLines.push("};", "");
  await fsp.writeFile(
    path.join(appRoot, "next.config.js"),
    configLines.join("\n"),
  );

  await fsp.writeFile(
    path.join(appRoot, "app", "layout.tsx"),
    [
      "export default function RootLayout({",
      "  children,",
      "}: {",
      "  children: React.ReactNode;",
      "}) {",
      "  return (",
      '    <html lang="en">',
      "      <body>{children}</body>",
      "    </html>",
      "  );",
      "}",
      "",
    ].join("\n"),
  );

  await fsp.writeFile(
    path.join(appRoot, "app", "isr", "page.tsx"),
    [
      "export const revalidate = 30;",
      "",
      "export default function IsrPage() {",
      "  const renderedAt = new Date().toISOString();",
      "  return (",
      "    <section>",
      "      <h1>ISR Page</h1>",
      "      <p>Generated at: {renderedAt}</p>",
      "    </section>",
      "  );",
      "}",
      "",
    ].join("\n"),
  );

  if (options.customCacheHandler) {
    await fsp.writeFile(
      path.join(appRoot, options.customCacheHandler),
      "module.exports = class CustomerCacheHandler {};\n",
    );
  }
}

/**
 * Drives the real adapter build pipeline against a scaffolded app.
 *
 * Models the real Next.js adapter flow:
 *  - `modifyConfig(rawConfig)` produces the resolved build config (forces
 *    standalone output; the Amplify cache handler is intentionally NOT injected
 *    into the build config so `next build` never imports it before bundling).
 *  - `onBuildComplete` receives `ctx.config` set to the original customer
 *    `next.config.js` (mirroring `framework-config.ts`, which reads the raw
 *    next.config.js), so the customer-handler detection operates on the
 *    customer's own configuration.
 *  - The mocked compute generator inlines `ctx.config` into `server.cjs`;
 *    `bundleCacheHandler` then patches that inlined config to wire the Amplify
 *    handler for runtime.
 *
 * Returns the resolved runtime config and key output paths/values.
 */
async function runAdapterBuild(
  appRoot: string,
  repoRoot: string,
  rawConfig: Record<string, any>,
): Promise<{
  resolvedConfig: Record<string, any>;
  amplifyDir: string;
  computeAppDir: string;
  inlinedConfig: Record<string, any>;
  serverCjs: string;
}> {
  const resolvedConfig = await adapter.modifyConfig(rawConfig, {
    phase: "phase-production-build",
    nextVersion: SUPPORTED_VERSION,
  });

  const distDir = path.join(appRoot, ".next");
  await fsp.mkdir(distDir, { recursive: true });
  await writeNativeServerClosure(appRoot, distDir);

  const ctx = {
    routing: EMPTY_ROUTING,
    outputs: EMPTY_OUTPUTS,
    projectDir: appRoot,
    repoRoot,
    distDir,
    config: rawConfig,
    nextVersion: SUPPORTED_VERSION,
    buildId: "integration-build",
  };

  await adapter.onBuildComplete(ctx as any);

  const amplifyDir = path.join(appRoot, ".amplify");
  const packagePath = path.relative(repoRoot, appRoot);
  const computeAppDir = path.join(
    amplifyDir,
    "compute",
    "default",
    packagePath,
  );

  const serverCjs = await fsp.readFile(
    path.join(computeAppDir, "server.cjs"),
    "utf-8",
  );
  const inlinedConfig = extractInlinedConfig(serverCjs);

  return {
    resolvedConfig,
    amplifyDir,
    computeAppDir,
    inlinedConfig,
    serverCjs,
  };
}

function extractInlinedConfig(serverCjsSource: string): Record<string, any> {
  const match = serverCjsSource.match(
    /const\s+nextConfig\s*=\s*(\{[\s\S]*?\});/,
  );
  if (!match) {
    throw new Error("Could not locate inlined nextConfig in server.cjs");
  }
  return JSON.parse(match[1]);
}

describe.skipIf(!TEST_INTEGRATION)(
  "cache-handler build pipeline integration",
  () => {
    let repoRoot: string;
    let appRoot: string;

    beforeEach(async () => {
      repoRoot = await fsp.mkdtemp(
        path.join(os.tmpdir(), "cache-handler-int-"),
      );
      appRoot = path.join(repoRoot, "app-under-build");
      await fsp.mkdir(appRoot, { recursive: true });
    });

    afterEach(async () => {
      await fsp.rm(repoRoot, { recursive: true, force: true });
    });

    describe("ISR app without a customer cache handler", () => {
      it("bundles amplify-cache-handler.cjs into the Compute_Output_Directory (Req 13.1, 13.2)", async () => {
        await scaffoldIsrApp(appRoot);

        // Confirm the scaffold genuinely uses ISR (export const revalidate = N).
        const isrPage = await fsp.readFile(
          path.join(appRoot, "app", "isr", "page.tsx"),
          "utf-8",
        );
        expect(isrPage).toMatch(/export const revalidate\s*=\s*\d+/);

        const { computeAppDir } = await runAdapterBuild(appRoot, repoRoot, {
          output: "standalone",
        });

        const handlerPath = path.join(
          computeAppDir,
          ".next",
          CACHE_HANDLER_FILENAME,
        );
        expect(fs.existsSync(handlerPath)).toBe(true);
        const handlerSource = await fsp.readFile(handlerPath, "utf-8");
        expect(handlerSource).toContain("module.exports");
      });

      it("does not inject the cache handler into the build config, but wires it into the runtime config with cacheMaxMemorySize 0 (Req 13.3, 13.4)", async () => {
        await scaffoldIsrApp(appRoot);

        const { resolvedConfig, inlinedConfig, serverCjs } =
          await runAdapterBuild(appRoot, repoRoot, {
            output: "standalone",
          });

        // modifyConfig must NOT inject the handler into the build config:
        // Next.js resolves a relative cacheHandler against the project dir
        // during `next build` and would fail to import it before bundling.
        expect(resolvedConfig.cacheHandler).toBeUndefined();
        expect(resolvedConfig.cacheMaxMemorySize).toBeUndefined();
        expect(resolvedConfig.output).toBe("standalone");

        // The runtime config (patched server.cjs) carries the handler via a
        // __dirname-anchored require expression and cacheMaxMemorySize 0.
        expect(serverCjs).toContain(
          `nextConfig.cacheHandler = ${CACHE_HANDLER_REQUIRE_EXPRESSION};`,
        );
        expect(inlinedConfig.cacheMaxMemorySize).toBe(0);
        expect(inlinedConfig.output).toBe("standalone");
      });

      it("patches the inlined server.cjs config with the handler assignment and cacheMaxMemorySize 0 (Req 13.5)", async () => {
        await scaffoldIsrApp(appRoot);

        const { inlinedConfig, serverCjs } = await runAdapterBuild(
          appRoot,
          repoRoot,
          {
            output: "standalone",
          },
        );

        expect(serverCjs).toContain(
          `nextConfig.cacheHandler = ${CACHE_HANDLER_REQUIRE_EXPRESSION};`,
        );
        expect(inlinedConfig.cacheMaxMemorySize).toBe(0);
        expect(inlinedConfig.output).toBe("standalone");
      });

      it("uses a __dirname-anchored absolute handler path that resolves both locally and on host (Req 2.8)", async () => {
        await scaffoldIsrApp(appRoot);

        const { serverCjs, computeAppDir } = await runAdapterBuild(
          appRoot,
          repoRoot,
          { output: "standalone" },
        );

        // The handler path is computed from __dirname at runtime (not a
        // relative string and not a hardcoded absolute build path), so the
        // same bundle resolves locally and on the deployment host.
        expect(serverCjs).toContain(
          `require("path").join(__dirname, ".next", "${CACHE_HANDLER_FILENAME}")`,
        );
        expect(serverCjs).not.toContain(`"./${CACHE_HANDLER_FILENAME}"`);

        // server.cjs lives at computeAppDir, so __dirname/.next/<file> is where
        // the handler was bundled.
        const resolvedFromDirname = path.join(
          computeAppDir,
          ".next",
          CACHE_HANDLER_FILENAME,
        );
        expect(fs.existsSync(resolvedFromDirname)).toBe(true);
      });
    });

    describe("app with a pre-existing custom cache handler", () => {
      it("does NOT override the customer cacheHandler or bundle the Amplify handler (Req 13.6)", async () => {
        const customHandler = "./customer-cache-handler.js";
        await scaffoldIsrApp(appRoot, { customCacheHandler: customHandler });

        const { resolvedConfig, inlinedConfig, computeAppDir } =
          await runAdapterBuild(appRoot, repoRoot, {
            cacheHandler: customHandler,
            cacheMaxMemorySize: 52428800,
          });

        // modifyConfig must leave the customer's fields untouched.
        expect(resolvedConfig.cacheHandler).toBe(customHandler);
        expect(resolvedConfig.cacheMaxMemorySize).toBe(52428800);

        // onBuildComplete must not bundle the Amplify handler or patch the config.
        expect(
          fs.existsSync(
            path.join(computeAppDir, ".next", CACHE_HANDLER_FILENAME),
          ),
        ).toBe(false);
        expect(inlinedConfig.cacheHandler).toBe(customHandler);
        expect(inlinedConfig.cacheMaxMemorySize).toBe(52428800);
      });
    });
  },
);
