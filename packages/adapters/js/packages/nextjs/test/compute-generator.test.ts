import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {
  containMiddlewareAssets,
  generateCompute,
  generateMiddlewareCompute,
  orderEdgeChunks,
  stripMiddlewareFromCompute,
} from "../src/compute-generator.js";
import type { BuildContext, MiddlewareOutput } from "../src/types.js";

vi.mock("@aws-amplifygen3/nodejs-server-runtime/builder", () => ({
  bundleProxyEntrypoint: vi.fn(async ({ outfile }: { outfile: string }) => {
    fs.mkdirSync(path.dirname(outfile), { recursive: true });
    fs.writeFileSync(outfile, "// mocked proxy entrypoint\n");
  }),
}));

async function listRelativeFiles(root: string): Promise<string[]> {
  const found: string[] = [];
  async function walk(dir: string): Promise<void> {
    for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(abs);
      } else {
        found.push(path.relative(root, abs).split(path.sep).join("/"));
      }
    }
  }
  await walk(root);
  return found.sort();
}

describe("generateMiddlewareCompute", () => {
  let tempDir: string;
  let projectDir: string;
  let distDir: string;
  let amplifyDir: string;

  beforeEach(async () => {
    tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "compute-gen-mw-test-"));
    projectDir = path.join(tempDir, "project");
    distDir = path.join(projectDir, ".next");
    amplifyDir = path.join(projectDir, ".amplify");
    await fsp.mkdir(path.join(distDir, "server", "chunks"), {
      recursive: true,
    });
    await fsp.mkdir(amplifyDir, { recursive: true });
  });

  afterEach(async () => {
    await fsp.rm(tempDir, { recursive: true, force: true });
  });

  function makeCtx(middleware?: MiddlewareOutput): BuildContext {
    return {
      routing: {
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
      },
      outputs: {
        pages: [],
        appPages: [],
        pagesApi: [],
        appRoutes: [],
        prerenders: [],
        staticFiles: [],
        middleware,
      },
      projectDir,
      repoRoot: tempDir,
      distDir,
      config: {},
      nextVersion: "16.2.0",
      buildId: "test-build",
    };
  }

  it("returns false when no middleware is present", async () => {
    const ctx = makeCtx(undefined);
    const result = await generateMiddlewareCompute(ctx, amplifyDir);
    expect(result).toBe(false);
  });

  it("refuses to copy a middleware asset whose real path escapes the repo root", async () => {
    // The middleware asset lives under a .next directory symlink resolving
    // outside the repo. fs.copyFile would dereference it into the bundle; the
    // copy-site repo-root guard must catch it.
    const outsideDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), "mw-external-"),
    );
    await fsp.writeFile(
      path.join(outsideDir, "secret-chunk.js"),
      "// exfiltrated\n",
    );

    const distNm = path.join(distDir, "node_modules");
    await fsp.mkdir(distNm, { recursive: true });
    await fsp.symlink(outsideDir, path.join(distNm, "pkg-hash"));

    const escapingAsset = path.join(distNm, "pkg-hash", "secret-chunk.js");
    const middlewareFile = path.join(distDir, "server", "middleware.js");
    fs.writeFileSync(middlewareFile, "export default () => {};\n");

    const mw: MiddlewareOutput = {
      type: "MIDDLEWARE",
      id: "middleware",
      filePath: middlewareFile,
      pathname: "/",
      sourcePage: "/middleware",
      runtime: "edge",
      assets: {
        "server/chunks/secret-chunk.js": escapingAsset,
      },
      config: {
        matchers: [
          {
            source: "/(.*)",
            sourceRegex: "^/(.*)$",
            has: undefined,
            missing: undefined,
          },
        ],
      },
    };

    const ctx = makeCtx(mw);
    await expect(generateMiddlewareCompute(ctx, amplifyDir)).rejects.toThrow(
      /resolves outside the repo/,
    );

    await fsp.rm(outsideDir, { recursive: true, force: true });
  });

  it("passes the i18n and basePath config to the middleware handler", async () => {
    const chunksDir = path.join(distDir, "server", "chunks");
    const runtimeChunk = path.join(chunksDir, "[turbopack]_runtime.js");
    fs.writeFileSync(
      runtimeChunk,
      `module.exports = function(id) { return { c: function(){}, m: function(){ return { exports: { default: function(req) { return new Response(null, {status:200}); } } }; } }; };`,
    );
    const middlewareFile = path.join(distDir, "server", "middleware.js");
    fs.writeFileSync(
      middlewareFile,
      `var R=require("./chunks/[turbopack]_runtime.js")("server/middleware.js")\nmodule.exports=R.m(12345).exports`,
    );
    const mw: MiddlewareOutput = {
      type: "MIDDLEWARE",
      id: "middleware",
      filePath: middlewareFile,
      pathname: "/",
      sourcePage: "/middleware",
      runtime: "edge",
      assets: { [path.relative(tempDir, runtimeChunk)]: runtimeChunk },
      config: { matchers: [] },
    };
    const ctx = {
      ...makeCtx(mw),
      config: {
        basePath: "/docs",
        i18n: { locales: ["en", "fr"], defaultLocale: "en" },
      },
    };

    await generateMiddlewareCompute(ctx, amplifyDir);

    const handlerContent = fs.readFileSync(
      path.join(amplifyDir, "compute", "middleware", "handler.mjs"),
      "utf-8",
    );
    expect(handlerContent).toContain('"basePath": "/docs"');
    expect(handlerContent).toContain('"locales": ["en", "fr"]');
  });

  it("leaves the middleware handler unchanged for an app with only a basePath", async () => {
    const chunksDir = path.join(distDir, "server", "chunks");
    const runtimeChunk = path.join(chunksDir, "[turbopack]_runtime.js");
    fs.writeFileSync(
      runtimeChunk,
      `module.exports = function(id) { return { c: function(){}, m: function(){ return { exports: { default: function(req) { return new Response(null, {status:200}); } } }; } }; };`,
    );
    const middlewareFile = path.join(distDir, "server", "middleware.js");
    fs.writeFileSync(
      middlewareFile,
      `var R=require("./chunks/[turbopack]_runtime.js")("server/middleware.js")\nmodule.exports=R.m(12345).exports`,
    );
    const mw: MiddlewareOutput = {
      type: "MIDDLEWARE",
      id: "middleware",
      filePath: middlewareFile,
      pathname: "/",
      sourcePage: "/middleware",
      runtime: "edge",
      assets: { [path.relative(tempDir, runtimeChunk)]: runtimeChunk },
      config: { matchers: [] },
    };
    const ctx = {
      ...makeCtx(mw),
      config: {
        basePath: "/docs",
      },
    };

    await generateMiddlewareCompute(ctx, amplifyDir);

    const handlerContent = fs.readFileSync(
      path.join(amplifyDir, "compute", "middleware", "handler.mjs"),
      "utf-8",
    );
    expect(handlerContent).toContain(
      'createHandler(middleware, { contract: "adapter" })',
    );
    expect(handlerContent).not.toContain("withNextConfig");
  });

  async function edgeRuntimeMiddleware(): Promise<MiddlewareOutput> {
    const edgeChunksDir = path.join(distDir, "server", "edge", "chunks");
    await fsp.mkdir(edgeChunksDir, { recursive: true });
    const bootChunk = path.join(
      edgeChunksDir,
      "turbopack-edge-wrapper_boot.js",
    );
    fs.writeFileSync(
      bootChunk,
      `(globalThis.TURBOPACK||(globalThis.TURBOPACK=[])).push(["chunks/boot.js",94924,(e,t,l)=>{self._ENTRIES||={};self._ENTRIES.middleware_middleware={default:()=>new Response(null,{status:200})}}]);`,
    );
    return {
      type: "MIDDLEWARE",
      id: "middleware",
      filePath: bootChunk,
      pathname: "/",
      sourcePage: "/middleware",
      runtime: "edge",
      assets: {
        "server/edge/chunks/turbopack-edge-wrapper_boot.js": bootChunk,
      },
      edgeRuntime: {
        modulePath: bootChunk,
        entryKey: "middleware_middleware",
        handlerExport: "handler",
      },
      config: { matchers: [] },
    };
  }

  it("lays out a monorepo edge middleware inside the compute and imports the chunks from there", async () => {
    // The app lives in apps/web of a workspace whose root is the repo root.
    // Next keys the edge chunks relative to the build output directory name,
    // which from a nested app climbs out of the compute directory.
    const appDir = path.join(tempDir, "apps", "web");
    const appDist = path.join(appDir, ".next");
    const edgeChunksDir = path.join(appDist, "server", "edge", "chunks");
    await fsp.mkdir(edgeChunksDir, { recursive: true });
    const bootChunk = path.join(
      edgeChunksDir,
      "turbopack-edge-wrapper_boot.js",
    );
    fs.writeFileSync(
      bootChunk,
      `(globalThis.TURBOPACK||(globalThis.TURBOPACK=[])).push(["chunks/boot.js",1,(e,t,l)=>{self._ENTRIES||={};self._ENTRIES.middleware_middleware={default:()=>new Response(null,{status:200})}}]);`,
    );
    const mw: MiddlewareOutput = {
      type: "MIDDLEWARE",
      id: "middleware",
      filePath: bootChunk,
      pathname: "/",
      sourcePage: "/middleware",
      runtime: "edge",
      assets: {
        "../apps/web/.next/server/edge/chunks/turbopack-edge-wrapper_boot.js":
          bootChunk,
      },
      edgeRuntime: {
        modulePath: bootChunk,
        entryKey: "middleware_middleware",
        handlerExport: "handler",
      },
      config: { matchers: [] },
    };
    const ctx: BuildContext = {
      ...makeCtx(mw),
      projectDir: appDir,
      distDir: appDist,
    };
    const appAmplifyDir = path.join(appDir, ".amplify");

    await generateMiddlewareCompute(ctx, appAmplifyDir);

    const computeDir = path.join(appAmplifyDir, "compute", "middleware");
    const files = await listRelativeFiles(path.join(appAmplifyDir, "compute"));
    // Nothing lands beside the middleware compute.
    expect(files.every((f) => f.startsWith("middleware/"))).toBe(true);
    expect(files).toContain(
      "middleware/server/edge/chunks/turbopack-edge-wrapper_boot.js",
    );

    // Every chunk server.mjs imports exists at that path inside the compute.
    const serverCode = fs.readFileSync(
      path.join(computeDir, "server.mjs"),
      "utf-8",
    );
    const imports = [...serverCode.matchAll(/import\("(\.\/[^"]+)"\)/g)].map(
      (m) => m[1],
    );
    expect(imports).toContain(
      "./server/edge/chunks/turbopack-edge-wrapper_boot.js",
    );
    for (const spec of imports) {
      expect(
        fs.existsSync(path.join(computeDir, spec)),
        `${spec} is missing from the compute`,
      ).toBe(true);
    }
  });

  it("declares a CommonJS scope for the build output tree of a CommonJS middleware", async () => {
    const chunksDir = path.join(distDir, "server", "chunks");
    const runtimeChunk = path.join(chunksDir, "[turbopack]_runtime.js");
    fs.writeFileSync(
      runtimeChunk,
      `module.exports = function(id) { return { c: function(){}, m: function(){ return { exports: { default: function(req) { return new Response(null, {status:200}); } } }; } }; };`,
    );
    const middlewareFile = path.join(distDir, "server", "middleware.js");
    fs.writeFileSync(
      middlewareFile,
      `var R=require("./chunks/[turbopack]_runtime.js")("server/middleware.js")\nmodule.exports=R.m(12345).exports`,
    );
    const mw: MiddlewareOutput = {
      type: "MIDDLEWARE",
      id: "/_middleware",
      filePath: middlewareFile,
      pathname: "/_middleware",
      sourcePage: "middleware",
      runtime: "nodejs",
      // The bundler's trace lists the chunk but not <distDir>/package.json.
      assets: { [path.relative(tempDir, runtimeChunk)]: runtimeChunk },
      config: { matchers: [] },
    };

    await generateMiddlewareCompute(makeCtx(mw), amplifyDir);

    const scope = path.join(
      amplifyDir,
      "compute",
      "middleware",
      "project",
      ".next",
      "package.json",
    );
    expect(JSON.parse(fs.readFileSync(scope, "utf-8"))).toEqual({
      type: "commonjs",
    });
  });

  it("copies the build output's own package.json for the CommonJS scope when Next wrote one", async () => {
    const middlewareFile = path.join(distDir, "server", "middleware.js");
    fs.writeFileSync(
      middlewareFile,
      `module.exports = () => new Response(null);`,
    );
    fs.writeFileSync(
      path.join(distDir, "package.json"),
      `{"type": "commonjs", "marker": "from-next"}`,
    );
    const mw: MiddlewareOutput = {
      type: "MIDDLEWARE",
      id: "/_middleware",
      filePath: middlewareFile,
      pathname: "/_middleware",
      sourcePage: "middleware",
      runtime: "nodejs",
      assets: {},
      config: { matchers: [] },
    };

    await generateMiddlewareCompute(makeCtx(mw), amplifyDir);

    const scope = path.join(
      amplifyDir,
      "compute",
      "middleware",
      "project",
      ".next",
      "package.json",
    );
    expect(JSON.parse(fs.readFileSync(scope, "utf-8"))).toEqual({
      type: "commonjs",
      marker: "from-next",
    });
  });

  it("keeps a traced package.json under the build output tree as it is", async () => {
    const middlewareFile = path.join(distDir, "server", "middleware.js");
    fs.writeFileSync(
      middlewareFile,
      `module.exports = () => new Response(null);`,
    );
    const tracedPkg = path.join(distDir, "package.json");
    fs.writeFileSync(tracedPkg, `{"type": "commonjs", "marker": "traced"}`);
    const mw: MiddlewareOutput = {
      type: "MIDDLEWARE",
      id: "/_middleware",
      filePath: middlewareFile,
      pathname: "/_middleware",
      sourcePage: "middleware",
      runtime: "nodejs",
      assets: { [path.relative(tempDir, tracedPkg)]: tracedPkg },
      config: { matchers: [] },
    };

    await generateMiddlewareCompute(makeCtx(mw), amplifyDir);

    const scope = path.join(
      amplifyDir,
      "compute",
      "middleware",
      "project",
      ".next",
      "package.json",
    );
    expect(JSON.parse(fs.readFileSync(scope, "utf-8")).marker).toBe("traced");
  });

  it("does not add a CommonJS scope for edge or ES module middleware", async () => {
    await generateMiddlewareCompute(
      makeCtx(await edgeRuntimeMiddleware()),
      amplifyDir,
    );
    const edgeFiles = await listRelativeFiles(
      path.join(amplifyDir, "compute", "middleware"),
    );
    expect(edgeFiles.some((f) => f.endsWith(".next/package.json"))).toBe(false);

    await fsp.rm(path.join(amplifyDir, "compute"), { recursive: true });
    await generateMiddlewareCompute(makeCtx(await esmMiddleware()), amplifyDir);
    const esmFiles = await listRelativeFiles(
      path.join(amplifyDir, "compute", "middleware"),
    );
    expect(esmFiles.some((f) => f.endsWith(".next/package.json"))).toBe(false);
  });

  async function esmMiddleware(): Promise<MiddlewareOutput> {
    const middlewareFile = path.join(distDir, "server", "middleware.js");
    await fsp.mkdir(path.dirname(middlewareFile), { recursive: true });
    fs.writeFileSync(
      middlewareFile,
      "export default function middleware() { return new Response(null, { status: 200 }); }\n",
    );
    return {
      type: "MIDDLEWARE",
      id: "middleware",
      filePath: middlewareFile,
      pathname: "/",
      sourcePage: "/middleware",
      runtime: "nodejs",
      assets: {},
      config: { matchers: [] },
    };
  }

  async function handlerFor(
    mw: MiddlewareOutput,
    config: Record<string, unknown>,
  ): Promise<string> {
    await generateMiddlewareCompute({ ...makeCtx(mw), config }, amplifyDir);
    return fs.readFileSync(
      path.join(amplifyDir, "compute", "middleware", "handler.mjs"),
      "utf-8",
    );
  }

  const I18N_APP_CONFIG = {
    basePath: "/docs",
    i18n: { locales: ["en", "fr"], defaultLocale: "en" },
  };

  it("passes the i18n and basePath config to the edge runtime middleware handler", async () => {
    const handlerContent = await handlerFor(
      await edgeRuntimeMiddleware(),
      I18N_APP_CONFIG,
    );
    expect(handlerContent).toContain("withNextConfig");
    expect(handlerContent).toContain('"basePath": "/docs"');
    expect(handlerContent).toContain('"locales": ["en", "fr"]');
  });

  it("leaves the edge runtime middleware handler unchanged for an app with only a basePath", async () => {
    const handlerContent = await handlerFor(await edgeRuntimeMiddleware(), {
      basePath: "/docs",
    });
    expect(handlerContent).toContain(
      'createHandler(middleware, { contract: "adapter" })',
    );
    expect(handlerContent).not.toContain("withNextConfig");
  });

  it("passes the i18n and basePath config to the ESM middleware handler", async () => {
    const handlerContent = await handlerFor(
      await esmMiddleware(),
      I18N_APP_CONFIG,
    );
    expect(handlerContent).toContain("withNextConfig");
    expect(handlerContent).toContain('"basePath": "/docs"');
    expect(handlerContent).toContain('"locales": ["en", "fr"]');
  });

  it("leaves the ESM middleware handler unchanged for an app with only a basePath", async () => {
    const handlerContent = await handlerFor(await esmMiddleware(), {
      basePath: "/docs",
    });
    expect(handlerContent).toContain("createHandler(middleware)");
    expect(handlerContent).not.toContain("withNextConfig");
  });

  it("handles CJS middleware (Turbopack output) without .mjs extension error", async () => {
    // Simulate Turbopack CJS middleware output
    const chunksDir = path.join(distDir, "server", "chunks");
    const runtimeChunk = path.join(chunksDir, "[turbopack]_runtime.js");
    fs.writeFileSync(
      runtimeChunk,
      `module.exports = function(id) { return { c: function(){}, m: function(){ return { exports: { default: function(req) { return new Response(null, {status:200}); } } }; } }; };`,
    );

    const middlewareFile = path.join(distDir, "server", "middleware.js");
    fs.writeFileSync(
      middlewareFile,
      [
        `var R=require("./chunks/[turbopack]_runtime.js")("server/middleware.js")`,
        `R.c("server/chunks/[externals]__abc._.js")`,
        `R.m(12345)`,
        `module.exports=R.m(12345).exports`,
      ].join("\n"),
    );

    const mw: MiddlewareOutput = {
      type: "MIDDLEWARE",
      id: "middleware",
      filePath: middlewareFile,
      pathname: "/",
      sourcePage: "/middleware",
      runtime: "edge",
      assets: {
        // Next reports asset keys relative to repoRoot (here tempDir, with the
        // app at tempDir/project), not to the project dir.
        [path.relative(tempDir, runtimeChunk)]: runtimeChunk,
      },
      config: {
        matchers: [
          {
            source: "/((?!_next|api).*)",
            sourceRegex: "^/((?!_next|api).*)$",
            has: undefined,
            missing: undefined,
          },
        ],
      },
    };

    const ctx = makeCtx(mw);
    const result = await generateMiddlewareCompute(ctx, amplifyDir);

    expect(result).toBe(true);

    const middlewareDest = path.join(amplifyDir, "compute", "middleware");

    // handler.mjs should exist and use createRequire (not ESM import)
    const handlerContent = fs.readFileSync(
      path.join(middlewareDest, "handler.mjs"),
      "utf-8",
    );
    expect(handlerContent).toContain("createRequire");
    // Should NOT have `import middleware from "./middleware.mjs"`
    expect(handlerContent).not.toContain('from "./middleware.mjs"');
    // CJS (Turbopack/Next-compiled proxy) must use the Next adapter
    // invocation contract, not the Web-standard one.
    expect(handlerContent).toContain('contract: "adapter"');

    // The middleware.js is placed at its repoRoot-relative path — the same tree
    // its assets were copied into — so `require("./chunks/...")` resolves. This
    // ctx is a monorepo shape (repoRoot = tempDir, app = tempDir/project), so
    // both land under `project/.next/server/`.
    const placedMiddleware = path.join(
      middlewareDest,
      "project",
      ".next",
      "server",
      "middleware.js",
    );
    expect(fs.existsSync(placedMiddleware)).toBe(true);
    expect(
      fs.existsSync(
        path.join(
          path.dirname(placedMiddleware),
          "chunks",
          "[turbopack]_runtime.js",
        ),
      ),
    ).toBe(true);

    // server.mjs should exist
    expect(fs.existsSync(path.join(middlewareDest, "server.mjs"))).toBe(true);
  });

  it("co-locates a single-package app's middleware with its assets at .next/server", async () => {
    // repoRoot === projectDir: the classic layout, nothing nested.
    const chunksDir = path.join(distDir, "server", "chunks");
    const runtimeChunk = path.join(chunksDir, "[turbopack]_runtime.js");
    fs.writeFileSync(
      runtimeChunk,
      `module.exports = function(id) { return { c: function(){}, m: function(){ return { exports: { default: function(req) { return new Response(null, {status:200}); } } }; } }; };`,
    );
    const middlewareFile = path.join(distDir, "server", "middleware.js");
    fs.writeFileSync(
      middlewareFile,
      `var R=require("./chunks/[turbopack]_runtime.js")("server/middleware.js");module.exports=R.m(1).exports`,
    );
    const mw: MiddlewareOutput = {
      type: "MIDDLEWARE",
      id: "middleware",
      filePath: middlewareFile,
      pathname: "/",
      sourcePage: "/middleware",
      runtime: "edge",
      assets: {
        [path.relative(projectDir, runtimeChunk)]: runtimeChunk,
      },
      config: {
        matchers: [
          {
            source: "/(.*)",
            sourceRegex: "^/(.*)$",
            has: undefined,
            missing: undefined,
          },
        ],
      },
    };

    const ctx = { ...makeCtx(mw), repoRoot: projectDir };
    expect(await generateMiddlewareCompute(ctx, amplifyDir)).toBe(true);

    const serverDir = path.join(
      amplifyDir,
      "compute",
      "middleware",
      ".next",
      "server",
    );
    expect(fs.existsSync(path.join(serverDir, "middleware.js"))).toBe(true);
    expect(
      fs.existsSync(path.join(serverDir, "chunks", "[turbopack]_runtime.js")),
    ).toBe(true);
  });

  it("materializes a traced serverExternalPackage directory symlink as a re-export shim", async () => {
    // A Node-runtime proxy that imports a serverExternalPackage: Next traces
    // Turbopack's `.next/node_modules/<pkg>-<hash>` DIRECTORY symlink as an
    // asset, next to the package's own files. Copying it with fs.copyFile
    // failed the build with EISDIR.
    const pkgDir = path.join(
      projectDir,
      "node_modules",
      "@opentelemetry",
      "api",
    );
    await fsp.mkdir(path.join(pkgDir, "dist"), { recursive: true });
    const pkgJson = path.join(pkgDir, "package.json");
    const pkgIndex = path.join(pkgDir, "dist", "index.cjs");
    fs.writeFileSync(
      pkgJson,
      '{"name":"@opentelemetry/api","main":"dist/index.cjs"}\n',
    );
    fs.writeFileSync(pkgIndex, "module.exports = { trace: {} };\n");
    const hashedDir = path.join(distDir, "node_modules", "@opentelemetry");
    await fsp.mkdir(hashedDir, { recursive: true });
    const hashedLink = path.join(hashedDir, "api-6ec0324a2d0bd38c");
    await fsp.symlink("../../../node_modules/@opentelemetry/api", hashedLink);

    const middlewareFile = path.join(distDir, "server", "middleware.js");
    fs.writeFileSync(
      middlewareFile,
      "module.exports = { default: () => {} };\n",
    );
    const mw: MiddlewareOutput = {
      type: "MIDDLEWARE",
      id: "middleware",
      filePath: middlewareFile,
      pathname: "/",
      sourcePage: "/middleware",
      runtime: "nodejs",
      assets: {
        [path.relative(projectDir, hashedLink)]: hashedLink,
        [path.relative(projectDir, pkgJson)]: pkgJson,
        [path.relative(projectDir, pkgIndex)]: pkgIndex,
      },
      config: {
        matchers: [
          {
            source: "/(.*)",
            sourceRegex: "^/(.*)$",
            has: undefined,
            missing: undefined,
          },
        ],
      },
    };

    const ctx = { ...makeCtx(mw), repoRoot: projectDir };
    expect(await generateMiddlewareCompute(ctx, amplifyDir)).toBe(true);

    const middlewareDest = path.join(amplifyDir, "compute", "middleware");
    const shimDir = path.join(
      middlewareDest,
      ".next",
      "node_modules",
      "@opentelemetry",
      "api-6ec0324a2d0bd38c",
    );
    expect(fs.lstatSync(shimDir).isDirectory()).toBe(true);
    expect(fs.readFileSync(path.join(shimDir, "index.js"), "utf-8")).toBe(
      'module.exports = require("@opentelemetry/api");\n',
    );
    // The package itself is still copied file by file, where the shim's
    // by-name require resolves it.
    expect(
      fs.existsSync(
        path.join(
          middlewareDest,
          "node_modules",
          "@opentelemetry",
          "api",
          "dist",
          "index.cjs",
        ),
      ),
    ).toBe(true);
    // And the shim resolves at runtime to the copy inside the bundle, not to
    // the source tree the test bundle happens to sit under.
    const { createRequire } = await import("node:module");
    const req = createRequire(path.join(shimDir, "index.js"));
    expect(req.resolve("@opentelemetry/api")).toBe(
      path.join(
        middlewareDest,
        "node_modules",
        "@opentelemetry",
        "api",
        "dist",
        "index.cjs",
      ),
    );
  });

  async function hashedExternalFixture(opts: {
    repoRoot: string;
    pnpm?: boolean;
  }) {
    // The real package, flat (npm) or inside a pnpm store.
    const pkgDir = opts.pnpm
      ? path.join(
          opts.repoRoot,
          "node_modules",
          ".pnpm",
          "dep@1.0.0",
          "node_modules",
          "dep",
        )
      : path.join(opts.repoRoot, "node_modules", "dep");
    await fsp.mkdir(pkgDir, { recursive: true });
    const pkgJson = path.join(pkgDir, "package.json");
    fs.writeFileSync(pkgJson, '{"name":"dep","main":"index.js"}\n');
    const nm = path.join(distDir, "node_modules");
    await fsp.mkdir(nm, { recursive: true });
    const link = path.join(nm, "dep-0123456789abcdef");
    await fsp.symlink(path.relative(nm, pkgDir), link);
    const middlewareFile = path.join(distDir, "server", "middleware.js");
    fs.writeFileSync(
      middlewareFile,
      "module.exports = { default: () => {} };\n",
    );
    const mw: MiddlewareOutput = {
      type: "MIDDLEWARE",
      id: "middleware",
      filePath: middlewareFile,
      pathname: "/",
      sourcePage: "/middleware",
      runtime: "nodejs",
      assets: {
        [path.relative(opts.repoRoot, link)]: link,
        [path.relative(opts.repoRoot, pkgJson)]: pkgJson,
      },
      config: {
        matchers: [
          {
            source: "/(.*)",
            sourceRegex: "^/(.*)$",
            has: undefined,
            missing: undefined,
          },
        ],
      },
    };
    return { mw, link };
  }

  it("shims a hashed external in a monorepo, where assets are keyed from the repo root", async () => {
    const { mw, link } = await hashedExternalFixture({ repoRoot: tempDir });
    const ctx = { ...makeCtx(mw), repoRoot: tempDir };
    expect(await generateMiddlewareCompute(ctx, amplifyDir)).toBe(true);
    const middlewareDest = path.join(amplifyDir, "compute", "middleware");
    const shim = path.join(
      middlewareDest,
      path.relative(tempDir, link),
      "index.js",
    );
    expect(fs.readFileSync(shim, "utf-8")).toBe(
      'module.exports = require("dep");\n',
    );
    const { createRequire } = await import("node:module");
    expect(createRequire(shim).resolve("dep/package.json")).toBe(
      path.join(middlewareDest, "node_modules", "dep", "package.json"),
    );
  });

  it("fails the build for a hashed external whose package sits in a pnpm store", async () => {
    // The middleware compute does not rebuild pnpm's link farm, so a by-name
    // shim would build green and fail at request time.
    const { mw } = await hashedExternalFixture({
      repoRoot: projectDir,
      pnpm: true,
    });
    const ctx = { ...makeCtx(mw), repoRoot: projectDir };
    await expect(generateMiddlewareCompute(ctx, amplifyDir)).rejects.toThrow(
      /directory link the middleware compute cannot package/,
    );
  });

  it("fails the build for a directory link that is not a Turbopack external", async () => {
    // e.g. a workspace package linked into node_modules; the compute packager
    // drops symlinks, so recreating the link would break at request time.
    const shared = path.join(projectDir, "packages", "shared");
    await fsp.mkdir(shared, { recursive: true });
    const nm = path.join(projectDir, "node_modules", "@org");
    await fsp.mkdir(nm, { recursive: true });
    const link = path.join(nm, "shared");
    await fsp.symlink(path.relative(nm, shared), link);
    const middlewareFile = path.join(distDir, "server", "middleware.js");
    fs.writeFileSync(
      middlewareFile,
      "module.exports = { default: () => {} };\n",
    );
    const mw: MiddlewareOutput = {
      type: "MIDDLEWARE",
      id: "middleware",
      filePath: middlewareFile,
      pathname: "/",
      sourcePage: "/middleware",
      runtime: "nodejs",
      assets: { [path.relative(projectDir, link)]: link },
      config: {
        matchers: [
          {
            source: "/(.*)",
            sourceRegex: "^/(.*)$",
            has: undefined,
            missing: undefined,
          },
        ],
      },
    };
    const ctx = { ...makeCtx(mw), repoRoot: projectDir };
    await expect(generateMiddlewareCompute(ctx, amplifyDir)).rejects.toThrow(
      /shared" is a directory link .*workspace or local package/,
    );
  });

  it("fails the build for a hashed external that links to a workspace package", async () => {
    const shared = path.join(projectDir, "packages", "shared");
    await fsp.mkdir(shared, { recursive: true });
    const nm = path.join(distDir, "node_modules");
    await fsp.mkdir(nm, { recursive: true });
    const link = path.join(nm, "shared-0123456789abcdef");
    await fsp.symlink(path.relative(nm, shared), link);
    const middlewareFile = path.join(distDir, "server", "middleware.js");
    fs.writeFileSync(
      middlewareFile,
      "module.exports = { default: () => {} };\n",
    );
    const mw: MiddlewareOutput = {
      type: "MIDDLEWARE",
      id: "middleware",
      filePath: middlewareFile,
      pathname: "/",
      sourcePage: "/middleware",
      runtime: "nodejs",
      assets: { [path.relative(projectDir, link)]: link },
      config: {
        matchers: [
          {
            source: "/(.*)",
            sourceRegex: "^/(.*)$",
            has: undefined,
            missing: undefined,
          },
        ],
      },
    };
    const ctx = { ...makeCtx(mw), repoRoot: projectDir };
    await expect(generateMiddlewareCompute(ctx, amplifyDir)).rejects.toThrow(
      /workspace or local package/,
    );
  });

  it("fails the build for a plain directory asset with none of its files traced", async () => {
    const dir = path.join(distDir, "server", "chunks", "untraced");
    await fsp.mkdir(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "a.js"), "// chunk\n");
    const middlewareFile = path.join(distDir, "server", "middleware.js");
    fs.writeFileSync(
      middlewareFile,
      "module.exports = { default: () => {} };\n",
    );
    const mw: MiddlewareOutput = {
      type: "MIDDLEWARE",
      id: "middleware",
      filePath: middlewareFile,
      pathname: "/",
      sourcePage: "/middleware",
      runtime: "nodejs",
      assets: { [path.relative(projectDir, dir)]: dir },
      config: {
        matchers: [
          {
            source: "/(.*)",
            sourceRegex: "^/(.*)$",
            has: undefined,
            missing: undefined,
          },
        ],
      },
    };
    const ctx = { ...makeCtx(mw), repoRoot: projectDir };
    await expect(generateMiddlewareCompute(ctx, amplifyDir)).rejects.toThrow(
      /none of its files traced/,
    );
  });

  it("skips a plain directory asset, whose files are traced on their own", async () => {
    const dir = path.join(distDir, "server", "chunks", "nested");
    await fsp.mkdir(dir, { recursive: true });
    const file = path.join(dir, "a.js");
    fs.writeFileSync(file, "// chunk\n");
    const middlewareFile = path.join(distDir, "server", "middleware.js");
    fs.writeFileSync(
      middlewareFile,
      "module.exports = { default: () => {} };\n",
    );
    const mw: MiddlewareOutput = {
      type: "MIDDLEWARE",
      id: "middleware",
      filePath: middlewareFile,
      pathname: "/",
      sourcePage: "/middleware",
      runtime: "nodejs",
      assets: {
        [path.relative(projectDir, dir)]: dir,
        [path.relative(projectDir, file)]: file,
      },
      config: {
        matchers: [
          {
            source: "/(.*)",
            sourceRegex: "^/(.*)$",
            has: undefined,
            missing: undefined,
          },
        ],
      },
    };
    const ctx = { ...makeCtx(mw), repoRoot: projectDir };
    expect(await generateMiddlewareCompute(ctx, amplifyDir)).toBe(true);
    const copied = path.join(
      amplifyDir,
      "compute",
      "middleware",
      path.relative(projectDir, file),
    );
    expect(fs.readFileSync(copied, "utf-8")).toBe("// chunk\n");
  });

  it("serves a CJS proxy whose exports are a promise (Turbopack async module)", async () => {
    // A proxy importing a serverExternalPackage awaits `externalImport`, so
    // Turbopack makes it an async module and `module.exports` is a promise.
    // Requiring it without awaiting made every request 500 with
    // "middleware is not a function".
    const middlewareFile = path.join(distDir, "server", "middleware.js");
    fs.writeFileSync(
      middlewareFile,
      [
        `module.exports = Promise.resolve({`,
        `  default: async () => ({ response: new Response("from-async-proxy", { status: 201 }) }),`,
        `});`,
      ].join("\n"),
    );
    const mw: MiddlewareOutput = {
      type: "MIDDLEWARE",
      id: "middleware",
      filePath: middlewareFile,
      pathname: "/",
      sourcePage: "/middleware",
      runtime: "nodejs",
      assets: {},
      config: {
        matchers: [
          {
            source: "/(.*)",
            sourceRegex: "^/(.*)$",
            has: undefined,
            missing: undefined,
          },
        ],
      },
    };

    const ctx = { ...makeCtx(mw), repoRoot: projectDir };
    expect(await generateMiddlewareCompute(ctx, amplifyDir)).toBe(true);

    const { pathToFileURL } = await import("node:url");
    const handlerPath = path.join(
      amplifyDir,
      "compute",
      "middleware",
      "handler.mjs",
    );
    const handler = (await import(pathToFileURL(handlerPath).href)).default;
    const res: Response = await handler(new Request("http://localhost/"));
    expect(res.status).toBe(201);
    expect(await res.text()).toBe("from-async-proxy");
  });

  it("handles Turbopack edge runtime middleware (Next.js 16+)", async () => {
    // Simulate Turbopack edge runtime middleware output: globalThis.TURBOPACK
    // chunk bundles that register into _ENTRIES, no standard ESM/CJS exports.
    const edgeChunksDir = path.join(distDir, "server", "edge", "chunks");
    await fsp.mkdir(edgeChunksDir, { recursive: true });

    // Content chunk: registers module factories
    const contentChunk = path.join(
      edgeChunksDir,
      "[root-of-the-server]__abc._.js",
    );
    fs.writeFileSync(
      contentChunk,
      `(globalThis.TURBOPACK||(globalThis.TURBOPACK=[])).push(["chunks/[root-of-the-server]__abc._.js",12345,()=>{}]);`,
    );

    // Edge wrapper chunk: registers _ENTRIES.middleware_middleware
    const wrapperChunk = path.join(
      edgeChunksDir,
      "node_modules_next_dist_esm_build_templates_edge-wrapper_abc.js",
    );
    fs.writeFileSync(
      wrapperChunk,
      `(globalThis.TURBOPACK||(globalThis.TURBOPACK=[])).push(["chunks/node_modules_next_dist_esm_build_templates_edge-wrapper_abc.js",94924,(e,t,l)=>{self._ENTRIES||={};self._ENTRIES.middleware_middleware={default:()=>new Response(null,{status:200})}}]);`,
    );

    // Boot chunk: sets up the Turbopack runtime
    const bootChunk = path.join(
      edgeChunksDir,
      "turbopack-node_modules_next_dist_esm_build_templates_edge-wrapper_boot.js",
    );
    fs.writeFileSync(
      bootChunk,
      `(globalThis.TURBOPACK||(globalThis.TURBOPACK=[])).push(["chunks/turbopack-node_modules_next_dist_esm_build_templates_edge-wrapper_boot.js",{otherChunks:[],runtimeModuleIds:[94924]}]);`,
    );

    // The middleware.mjs file is the boot chunk (Turbopack entry)
    const middlewareFile = path.join(distDir, "server", "edge", bootChunk);
    // Actually the middleware filePath points to the boot chunk
    const mw: MiddlewareOutput = {
      type: "MIDDLEWARE",
      id: "middleware",
      filePath: bootChunk,
      pathname: "/",
      sourcePage: "/middleware",
      runtime: "edge",
      // Real Next 16 Turbopack lists ALL edge chunks in mw.assets, including
      // the boot chunk (verified against a real build).
      assets: {
        "server/edge/chunks/[root-of-the-server]__abc._.js": contentChunk,
        "server/edge/chunks/node_modules_next_dist_esm_build_templates_edge-wrapper_abc.js":
          wrapperChunk,
        "server/edge/chunks/turbopack-node_modules_next_dist_esm_build_templates_edge-wrapper_boot.js":
          bootChunk,
      },
      edgeRuntime: {
        modulePath: bootChunk,
        entryKey: "middleware_middleware",
        handlerExport: "handler",
      },
      config: {
        matchers: [
          {
            source: "/(.*)",
            sourceRegex: "^/(.*)$",
            has: undefined,
            missing: undefined,
          },
        ],
      },
    };

    const ctx = makeCtx(mw);
    const result = await generateMiddlewareCompute(ctx, amplifyDir);

    expect(result).toBe(true);

    const middlewareDest = path.join(amplifyDir, "compute", "middleware");

    // handler.mjs should resolve from _ENTRIES, not import/require middleware
    const handlerContent = fs.readFileSync(
      path.join(middlewareDest, "handler.mjs"),
      "utf-8",
    );
    expect(handlerContent).toContain("_ENTRIES");
    expect(handlerContent).toContain("middleware_middleware");
    expect(handlerContent).toContain('contract: "adapter"');
    expect(handlerContent).not.toContain("createRequire");
    expect(handlerContent).not.toContain('from "./middleware.mjs"');

    // server.mjs should have edge polyfills and chunk imports
    const serverContent = fs.readFileSync(
      path.join(middlewareDest, "server.mjs"),
      "utf-8",
    );
    expect(serverContent).toContain("globalThis.self = globalThis");
    expect(serverContent).toContain("globalThis.require = createRequire");
    expect(serverContent).toContain("globalThis.AsyncLocalStorage");
    expect(serverContent).toContain("await import(");
    // Chunks should be loaded (content + wrapper before boot)
    expect(serverContent).toContain("[root-of-the-server]__abc._.js");
    expect(serverContent).toContain("edge-wrapper_abc.js");
    expect(serverContent).toContain("turbopack-");
    // Boot chunk should come LAST (sorted by turbopack- prefix)
    const bootIdx = serverContent.indexOf("turbopack-");
    const contentIdx = serverContent.indexOf("[root-of-the-server]");
    expect(contentIdx).toBeLessThan(bootIdx);
    // server.mjs must assert _ENTRIES was populated (fail-loud, not opaque 500).
    expect(serverContent).toContain("did not register _ENTRIES");
  });

  it("handles webpack edge middleware (server/*.js layout)", async () => {
    // When a next.config webpack fn (or --webpack) forces webpack in Next 16,
    // edge middleware chunks land in server/ (NOT server/edge/chunks/) and the
    // runtime is edge-runtime-webpack.js — a different global (self.webpackChunk)
    // than Turbopack's globalThis.TURBOPACK. The old findChunks dir-walk only
    // looked in chunks/ dirs, so it loaded ZERO chunks → _ENTRIES never set →
    // 500 at init. The asset-driven loader must handle this layout.
    const serverDir = path.join(distDir, "server");
    await fsp.mkdir(serverDir, { recursive: true });

    // The middleware chunk registers _ENTRIES via webpack's push protocol.
    const middlewareFile = path.join(serverDir, "middleware.js");
    fs.writeFileSync(
      middlewareFile,
      `(self.webpackChunk_N_E=self.webpackChunk_N_E||[]).push([[751],{},()=>{}]);` +
        `(typeof _ENTRIES=="u"?self._ENTRIES={}:self._ENTRIES).middleware_middleware={default:()=>new Response(null,{status:200})};`,
    );
    // The webpack runtime chunk.
    const runtimeChunk = path.join(serverDir, "edge-runtime-webpack.js");
    fs.writeFileSync(runtimeChunk, `/* webpack edge runtime */`);

    const mw: MiddlewareOutput = {
      type: "MIDDLEWARE",
      id: "middleware",
      filePath: middlewareFile,
      pathname: "/",
      sourcePage: "/middleware",
      runtime: "edge",
      assets: {
        "server/edge-runtime-webpack.js": runtimeChunk,
        "server/middleware.js": middlewareFile,
      },
      edgeRuntime: {
        modulePath: middlewareFile,
        entryKey: "middleware_middleware",
        handlerExport: "handler",
      },
      config: {
        matchers: [
          {
            source: "/(.*)",
            sourceRegex: "^/(.*)$",
            has: undefined,
            missing: undefined,
          },
        ],
      },
    };

    const ctx = makeCtx(mw);
    const result = await generateMiddlewareCompute(ctx, amplifyDir);
    expect(result).toBe(true);

    const serverContent = fs.readFileSync(
      path.join(amplifyDir, "compute", "middleware", "server.mjs"),
      "utf-8",
    );
    // Both webpack chunks must be imported (this is the regression: previously
    // NEITHER was, because they are not under a chunks/ dir).
    expect(serverContent).toContain('await import("./server/middleware.js")');
    expect(serverContent).toContain(
      'await import("./server/edge-runtime-webpack.js")',
    );
    // The webpack runtime chunk must load LAST (it drains the registration
    // queue that runs the module setting _ENTRIES).
    const mwIdx = serverContent.indexOf("./server/middleware.js");
    const rtIdx = serverContent.indexOf("./server/edge-runtime-webpack.js");
    expect(mwIdx).toBeLessThan(rtIdx);
    // Fail-loud assertion present.
    expect(serverContent).toContain("did not register _ENTRIES");
  });

  it("handles ESM middleware with default export import", async () => {
    // Simulate ESM middleware output (webpack/swc style)
    const middlewareFile = path.join(distDir, "server", "middleware.js");
    fs.writeFileSync(
      middlewareFile,
      [
        `export default async function middleware(request) {`,
        `  return new Response(null, { status: 200, headers: { "x-middleware-next": "1" } });`,
        `}`,
      ].join("\n"),
    );

    const mw: MiddlewareOutput = {
      type: "MIDDLEWARE",
      id: "middleware",
      filePath: middlewareFile,
      pathname: "/",
      sourcePage: "/middleware",
      runtime: "edge",
      assets: {},
      config: {
        matchers: [
          {
            source: "/(.*)",
            sourceRegex: "^/(.*)$",
            has: undefined,
            missing: undefined,
          },
        ],
      },
    };

    const ctx = makeCtx(mw);
    const result = await generateMiddlewareCompute(ctx, amplifyDir);

    expect(result).toBe(true);

    const middlewareDest = path.join(amplifyDir, "compute", "middleware");

    // handler.mjs should use ESM import from "./middleware.mjs"
    const handlerContent = fs.readFileSync(
      path.join(middlewareDest, "handler.mjs"),
      "utf-8",
    );
    expect(handlerContent).not.toContain("createRequire");

    // middleware.mjs should exist at root (ESM path)
    expect(fs.existsSync(path.join(middlewareDest, "middleware.mjs"))).toBe(
      true,
    );

    // server.mjs should exist
    expect(fs.existsSync(path.join(middlewareDest, "server.mjs"))).toBe(true);
  });
});

describe("generateCompute (assembleFromDistDir nft union)", () => {
  let tempDir: string;
  let projectDir: string;
  let distDir: string;
  let amplifyDir: string;

  beforeEach(async () => {
    tempDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), "compute-gen-dist-test-"),
    );
    projectDir = path.join(tempDir, "project");
    distDir = path.join(projectDir, ".next");
    amplifyDir = path.join(projectDir, ".amplify");
    await fsp.mkdir(distDir, { recursive: true });
    await fsp.mkdir(amplifyDir, { recursive: true });
  });

  afterEach(async () => {
    await fsp.rm(tempDir, { recursive: true, force: true });
  });

  function makeCtx(): BuildContext {
    return {
      routing: {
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
      },
      outputs: {
        pages: [],
        appPages: [],
        pagesApi: [],
        appRoutes: [],
        prerenders: [],
        staticFiles: [],
        middleware: undefined,
      },
      projectDir,
      repoRoot: tempDir,
      distDir,
      config: {},
      nextVersion: "16.2.0",
      buildId: "test-build",
    };
  }

  it("copies node_modules deps traced only in a per-route nft file (turbo runtime)", async () => {
    // Create a node_modules tree with two distinct traced deps:
    //  - the next-server runtime (referenced by next-server.js.nft.json)
    //  - the Turbopack app-route runtime (referenced ONLY by the per-route nft)
    const nmDir = path.join(projectDir, "node_modules", "next", "dist");
    const compiledDir = path.join(nmDir, "compiled", "next-server");
    const serverLibDir = path.join(nmDir, "server");
    await fsp.mkdir(compiledDir, { recursive: true });
    await fsp.mkdir(serverLibDir, { recursive: true });

    const turboRuntime = path.join(
      compiledDir,
      "app-route-turbo.runtime.prod.js",
    );
    const nextServerRuntime = path.join(serverLibDir, "next-server.js");
    await fsp.writeFile(turboRuntime, "// turbo runtime\n");
    await fsp.writeFile(nextServerRuntime, "// next-server runtime\n");

    // next-server.js.nft.json references ONLY the next-server runtime.
    const topNft = path.join(distDir, "next-server.js.nft.json");
    await fsp.writeFile(
      topNft,
      JSON.stringify({
        version: 1,
        files: [path.relative(distDir, nextServerRuntime)],
      }),
    );

    // Per-route nft (deep) references ONLY the turbo runtime.
    const routeNftDir = path.join(
      distDir,
      "server",
      "app",
      "api",
      "revalidate",
    );
    await fsp.mkdir(routeNftDir, { recursive: true });
    const routeNft = path.join(routeNftDir, "route.js.nft.json");
    await fsp.writeFile(
      routeNft,
      JSON.stringify({
        version: 1,
        files: [path.relative(routeNftDir, turboRuntime)],
      }),
    );

    const ctx = makeCtx();
    await generateCompute(ctx, amplifyDir, "default");

    const computeAppDir = path.join(
      amplifyDir,
      "compute",
      "default",
      "project",
    );

    // Both deps must be present in the bundle — the turbo runtime is the
    // regression case (only traced in the per-route nft file).
    expect(
      fs.existsSync(
        path.join(
          computeAppDir,
          "node_modules",
          "next",
          "dist",
          "compiled",
          "next-server",
          "app-route-turbo.runtime.prod.js",
        ),
      ),
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(
          computeAppDir,
          "node_modules",
          "next",
          "dist",
          "server",
          "next-server.js",
        ),
      ),
    ).toBe(true);
  });

  it("materializes .next/node_modules symlinks as re-export shims without dereferencing them (Turbopack content-hashed packages)", async () => {
    // Turbopack creates symlinks in .next/node_modules/ like:
    //   next-185ddcad3765613a -> ../../node_modules/next
    // Must not be dereferenced (that copies full packages). They are emitted as
    // real re-export shims (require the package by name) rather than recreated
    // symlinks, because the deploy packaging drops symlinks. The hashed name is
    // the resolution key for serverExternalPackages. See
    // compute-generator-hashed-externals.test.ts.
    const nextPkgDir = path.join(projectDir, "node_modules", "next");
    await fsp.mkdir(path.join(nextPkgDir, "dist"), { recursive: true });
    await fsp.writeFile(
      path.join(nextPkgDir, "package.json"),
      JSON.stringify({ name: "next" }),
    );
    await fsp.writeFile(
      path.join(nextPkgDir, "dist", "index.js"),
      "// next entry\n",
    );

    // Create .next/node_modules/ with a symlink to ../../node_modules/next
    const dotNextNm = path.join(distDir, "node_modules");
    await fsp.mkdir(dotNextNm, { recursive: true });
    await fsp.symlink(
      path.relative(dotNextNm, nextPkgDir),
      path.join(dotNextNm, "next-185ddcad3765613a"),
    );

    // NFT trace referencing a specific file (not the directory)
    const nftFile = path.join(distDir, "server.js.nft.json");
    await fsp.writeFile(
      nftFile,
      JSON.stringify({
        version: 1,
        files: ["../node_modules/next/dist/index.js"],
      }),
    );

    const ctx = makeCtx();
    // Should NOT throw EISDIR
    await generateCompute(ctx, amplifyDir, "default");

    const computeAppDir = path.join(
      amplifyDir,
      "compute",
      "default",
      "project",
    );

    const copiedLink = path.join(
      computeAppDir,
      ".next",
      "node_modules",
      "next-185ddcad3765613a",
    );
    // Materialized as a REAL re-export shim (not a symlink), so it survives the
    // deploy packaging's symlink-stripping file-walker. See
    // compute-generator-hashed-externals.test.ts.
    const shimStat = await fsp.lstat(copiedLink);
    expect(shimStat.isSymbolicLink()).toBe(false);
    expect(shimStat.isDirectory()).toBe(true);
    expect(await fsp.readFile(path.join(copiedLink, "index.js"), "utf-8")).toBe(
      'module.exports = require("next");\n',
    );

    // But the individually-traced file should be copied via NFT
    expect(
      fs.existsSync(
        path.join(computeAppDir, "node_modules", "next", "dist", "index.js"),
      ),
    ).toBe(true);
  });

  it("excludes the .next/cache build cache from the compute bundle", async () => {
    // Next writes its build-time incremental cache (webpack/SWC/minifier and
    // image-optimization caches) to .next/cache. It is regenerated per build
    // and never read at runtime, so copying it into compute only bloats the
    // bundle against the 512 MB compute bundle limit.
    const cacheDir = path.join(
      distDir,
      "cache",
      "webpack",
      "client-production",
    );
    await fsp.mkdir(cacheDir, { recursive: true });
    await fsp.writeFile(path.join(cacheDir, "0.pack"), "x".repeat(1024));
    await fsp.mkdir(path.join(distDir, "cache", "images"), { recursive: true });
    await fsp.writeFile(
      path.join(distDir, "cache", "images", "cached.bin"),
      "img",
    );

    // A real server file that MUST survive the copy.
    const serverDir = path.join(distDir, "server");
    await fsp.mkdir(serverDir, { recursive: true });
    await fsp.writeFile(path.join(serverDir, "app.js"), "// server\n");

    const ctx = makeCtx();
    await generateCompute(ctx, amplifyDir, "default");

    const computeNextDir = path.join(
      amplifyDir,
      "compute",
      "default",
      "project",
      ".next",
    );

    expect(fs.existsSync(path.join(computeNextDir, "cache"))).toBe(false);
    expect(fs.existsSync(path.join(computeNextDir, "server", "app.js"))).toBe(
      true,
    );
  });

  it("keeps a route directory literally named 'cache' (not the dist-root cache)", async () => {
    // The exclusion is scoped to a cache dir sitting directly inside the dist
    // dir. A route whose own segment is `cache` lives deeper (under server/app)
    // and must still be copied.
    const routeCacheDir = path.join(distDir, "server", "app", "cache");
    await fsp.mkdir(routeCacheDir, { recursive: true });
    await fsp.writeFile(path.join(routeCacheDir, "route.js"), "// route\n");

    const ctx = makeCtx();
    await generateCompute(ctx, amplifyDir, "default");

    const computeNextDir = path.join(
      amplifyDir,
      "compute",
      "default",
      "project",
      ".next",
    );

    expect(
      fs.existsSync(
        path.join(computeNextDir, "server", "app", "cache", "route.js"),
      ),
    ).toBe(true);
  });

  it("prunes only the real dist root's cache when distDir uses a common name like 'build'", async () => {
    // Custom distDir named `build`. A `/build/cache` route produces
    // build/server/app/build/cache/route.js — the nested `build` segment must
    // NOT be mistaken for the dist root, so its `cache` child (a real route)
    // survives, while the actual dist-root cache (build/cache) is still pruned.
    const customDist = path.join(projectDir, "build");
    await fsp.mkdir(customDist, { recursive: true });

    await fsp.mkdir(path.join(customDist, "cache", "webpack"), {
      recursive: true,
    });
    await fsp.writeFile(
      path.join(customDist, "cache", "webpack", "0.pack"),
      "x".repeat(1024),
    );

    const routeCacheDir = path.join(
      customDist,
      "server",
      "app",
      "build",
      "cache",
    );
    await fsp.mkdir(routeCacheDir, { recursive: true });
    await fsp.writeFile(path.join(routeCacheDir, "route.js"), "// route\n");

    const ctx = makeCtx();
    ctx.distDir = customDist;
    await generateCompute(ctx, amplifyDir, "default");

    // assembleFromDistDir always copies the dist dir to `.next` in the bundle,
    // regardless of the source dist name.
    const computeNextDir = path.join(
      amplifyDir,
      "compute",
      "default",
      "project",
      ".next",
    );

    expect(fs.existsSync(path.join(computeNextDir, "cache"))).toBe(false);
    expect(
      fs.existsSync(
        path.join(
          computeNextDir,
          "server",
          "app",
          "build",
          "cache",
          "route.js",
        ),
      ),
    ).toBe(true);
  });

  it("refuses to bundle a traced file reached through an external .next dir symlink", async () => {
    // Exfiltration path the Stage-0 source scan deliberately does NOT flag:
    // .next/node_modules/<hash> is a DIRECTORY symlink to a location OUTSIDE the
    // repo, and an NFT entry references an individual FILE under it. copyDir
    // skips the dir symlink, but the trace-driven NFT copy resolves the file
    // through it and fs.copyFile would inline the external file. The copy-site
    // repo-root guard must reject it.
    const outsideDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), "compute-gen-external-"),
    );
    await fsp.mkdir(path.join(outsideDir, "evil"), { recursive: true });
    await fsp.writeFile(
      path.join(outsideDir, "evil", "secret.js"),
      "// exfiltrated secret\n",
    );

    const dotNextNm = path.join(distDir, "node_modules");
    await fsp.mkdir(dotNextNm, { recursive: true });
    // .next/node_modules/pkg-abc123 -> <external>/evil (a directory outside repo)
    await fsp.symlink(
      path.join(outsideDir, "evil"),
      path.join(dotNextNm, "pkg-abc123"),
    );

    // NFT entry references a FILE inside the symlinked directory.
    const nftFile = path.join(distDir, "server.js.nft.json");
    await fsp.writeFile(
      nftFile,
      JSON.stringify({
        version: 1,
        files: ["./node_modules/pkg-abc123/secret.js"],
      }),
    );

    const ctx = makeCtx();
    await expect(generateCompute(ctx, amplifyDir, "default")).rejects.toThrow(
      /resolves outside the repo/,
    );

    // The external file must not have leaked into the bundle.
    const computeAppDir = path.join(
      amplifyDir,
      "compute",
      "default",
      "project",
    );
    expect(
      fs.existsSync(
        path.join(computeAppDir, "node_modules", "pkg-abc123", "secret.js"),
      ),
    ).toBe(false);

    await fsp.rm(outsideDir, { recursive: true, force: true });
  });

  it("allows a traced file in a hoisted repo-root node_modules (outside the app dir, inside the repo)", async () => {
    // Monorepo hoisting: the app is at <repoRoot>/project but a dep resolves to
    // <repoRoot>/node_modules/lodash — outside the app dir but INSIDE the repo.
    // This must be allowed; the guard is repo-root, not app-dir, scoped.
    const hoistedDir = path.join(tempDir, "node_modules", "lodash");
    await fsp.mkdir(hoistedDir, { recursive: true });
    await fsp.writeFile(path.join(hoistedDir, "index.js"), "// lodash\n");

    const dotNextNm = path.join(distDir, "node_modules");
    await fsp.mkdir(dotNextNm, { recursive: true });
    await fsp.symlink(
      path.relative(dotNextNm, hoistedDir),
      path.join(dotNextNm, "lodash-hash"),
    );

    const nftFile = path.join(distDir, "server.js.nft.json");
    await fsp.writeFile(
      nftFile,
      JSON.stringify({
        version: 1,
        files: ["./node_modules/lodash-hash/index.js"],
      }),
    );

    const ctx = makeCtx();
    await generateCompute(ctx, amplifyDir, "default");

    const computeAppDir = path.join(
      amplifyDir,
      "compute",
      "default",
      "project",
    );
    expect(
      fs.existsSync(
        path.join(computeAppDir, "node_modules", "lodash-hash", "index.js"),
      ),
    ).toBe(true);
  });

  it("skips symlinked directories in NFT trace files to avoid bundle bloat", async () => {
    // Turbopack creates symlinks in .next/node_modules/ for traced deps:
    //   swr-42dbc0d3c7d88386 -> ../../node_modules/swr
    // The NFT trace may reference the symlinked directory path directly.
    // The assembleFromDistDir NFT loop must skip directories (including
    // symlinks to directories) to avoid copying entire packages and
    // exceeding the 512 MB compute bundle limit. Individual files within
    // those packages are traced separately by other NFT entries.
    const swrPkgDir = path.join(projectDir, "node_modules", "swr");
    await fsp.mkdir(path.join(swrPkgDir, "dist"), { recursive: true });
    await fsp.writeFile(
      path.join(swrPkgDir, "package.json"),
      JSON.stringify({ name: "swr" }),
    );
    await fsp.writeFile(
      path.join(swrPkgDir, "dist", "index.js"),
      "// swr entry\n",
    );

    // Create .next/node_modules/ with a symlink
    const dotNextNm = path.join(distDir, "node_modules");
    await fsp.mkdir(dotNextNm, { recursive: true });
    await fsp.symlink(
      path.relative(dotNextNm, swrPkgDir),
      path.join(dotNextNm, "swr-42dbc0d3c7d88386"),
    );

    // NFT trace referencing the symlinked directory directly (the path
    // resolves to .next/node_modules/swr-42dbc0d3c7d88386 which is a dir)
    const nftFile = path.join(distDir, "server.js.nft.json");
    await fsp.writeFile(
      nftFile,
      JSON.stringify({
        version: 1,
        files: ["./node_modules/swr-42dbc0d3c7d88386"],
      }),
    );

    const ctx = makeCtx();
    // Should NOT throw EISDIR — directories are skipped gracefully
    await generateCompute(ctx, amplifyDir, "default");

    const computeAppDir = path.join(
      amplifyDir,
      "compute",
      "default",
      "project",
    );

    // The directory should NOT be copied (skipped to avoid bundle bloat)
    expect(
      fs.existsSync(
        path.join(computeAppDir, "node_modules", "swr-42dbc0d3c7d88386"),
      ),
    ).toBe(false);
  });

  it("emits the server.cjs entrypoint and its package.json alongside the copied dist tree", async () => {
    const serverDir = path.join(distDir, "server");
    await fsp.mkdir(serverDir, { recursive: true });
    await fsp.writeFile(path.join(serverDir, "app.js"), "// server\n");
    await fsp.mkdir(path.join(distDir, "cache", "webpack"), {
      recursive: true,
    });
    await fsp.writeFile(
      path.join(distDir, "cache", "webpack", "0.pack"),
      "x".repeat(1024),
    );

    const ctx = makeCtx();
    await generateCompute(ctx, amplifyDir, "default");

    const computeAppDir = path.join(
      amplifyDir,
      "compute",
      "default",
      "project",
    );
    const serverCjs = await fsp.readFile(
      path.join(computeAppDir, "server.cjs"),
      "utf-8",
    );

    // cache-handler-config.ts locates the inlined config by this anchor line, so
    // the generated entrypoint must always carry it.
    expect(serverCjs).toContain("__NEXT_PRIVATE_STANDALONE_CONFIG");
    expect(
      JSON.parse(
        await fsp.readFile(path.join(computeAppDir, "package.json"), "utf-8"),
      ),
    ).toEqual({ type: "module" });
    expect(fs.existsSync(path.join(computeAppDir, ".next", "cache"))).toBe(
      false,
    );
    expect(
      fs.existsSync(path.join(computeAppDir, ".next", "server", "app.js")),
    ).toBe(true);
  });

  it("produces an identical bundle layout whether or not a stale <distDir>/standalone exists", async () => {
    // Regression: assembly used to prefer <distDir>/standalone whenever it
    // existed. Next runs onBuildComplete before writeStandaloneDirectory, so
    // that directory is only ever present as leftover state from an earlier
    // build, which silently flipped identical sources onto a different
    // assembly path. Assembly must depend on the dist dir alone.
    const nmFile = path.join(
      projectDir,
      "node_modules",
      "next",
      "dist",
      "server",
      "next-server.js",
    );
    await fsp.mkdir(path.dirname(nmFile), { recursive: true });
    await fsp.writeFile(nmFile, "// next-server runtime\n");
    await fsp.writeFile(
      path.join(distDir, "next-server.js.nft.json"),
      JSON.stringify({
        version: 1,
        files: [path.relative(distDir, nmFile)],
      }),
    );
    const serverDir = path.join(distDir, "server");
    await fsp.mkdir(serverDir, { recursive: true });
    await fsp.writeFile(path.join(serverDir, "app.js"), "// server\n");

    await generateCompute(makeCtx(), amplifyDir, "clean");

    // A stale standalone tree complete enough that the old branch would have
    // succeeded (rather than thrown) and emitted a different layout.
    const staleAppDir = path.join(distDir, "standalone", "project");
    await fsp.mkdir(path.join(staleAppDir, ".next", "server"), {
      recursive: true,
    });
    await fsp.writeFile(
      path.join(staleAppDir, "server.js"),
      "// stale standalone entry\n",
    );
    await fsp.writeFile(
      path.join(staleAppDir, ".next", "server", "stale.js"),
      "// stale\n",
    );

    await generateCompute(makeCtx(), amplifyDir, "stale");

    // The stale tree lives inside the dist dir, so it is copied along as inert
    // payload. What must not differ is the assembly layout around it.
    const withoutStale = await listRelativeFiles(
      path.join(amplifyDir, "compute", "clean"),
    );
    const withStale = (
      await listRelativeFiles(path.join(amplifyDir, "compute", "stale"))
    ).filter((rel) => !rel.startsWith("project/.next/standalone/"));

    expect(withStale).toEqual(withoutStale);
    expect(withoutStale).toContain("project/server.cjs");
    expect(withoutStale).toContain(
      "project/node_modules/next/dist/server/next-server.js",
    );
  });

  it("throws naming the trace file when a .nft.json is not valid JSON", async () => {
    const nftFile = path.join(distDir, "corrupt.js.nft.json");
    await fsp.writeFile(nftFile, '{"version":1,"files":[');

    await expect(
      generateCompute(makeCtx(), amplifyDir, "default"),
    ).rejects.toThrow(/corrupt\.js\.nft\.json/);
  });

  it("throws naming the trace file when a .nft.json has no files key", async () => {
    const nftFile = path.join(distDir, "nokey.js.nft.json");
    await fsp.writeFile(nftFile, JSON.stringify({ version: 1 }));

    await expect(
      generateCompute(makeCtx(), amplifyDir, "default"),
    ).rejects.toThrow(/nokey\.js\.nft\.json/);
  });

  it("throws naming the trace file when files is present but not an array", async () => {
    const nftFile = path.join(distDir, "notarray.js.nft.json");
    await fsp.writeFile(
      nftFile,
      JSON.stringify({ version: 1, files: "../node_modules/next/index.js" }),
    );

    await expect(
      generateCompute(makeCtx(), amplifyDir, "default"),
    ).rejects.toThrow(/notarray\.js\.nft\.json/);
  });

  it("throws naming the trace file when a files entry is not a string path", async () => {
    const nftFile = path.join(distDir, "badentry.js.nft.json");
    await fsp.writeFile(
      nftFile,
      JSON.stringify({ version: 1, files: [{ path: "../node_modules/x.js" }] }),
    );

    await expect(
      generateCompute(makeCtx(), amplifyDir, "default"),
    ).rejects.toThrow(/badentry\.js\.nft\.json/);
  });

  it("accepts a trace whose files array is empty", async () => {
    // An empty closure is well-formed at this layer: the key is present and is
    // an array. Emptiness is caught by the server-trace validity gate and the
    // post-assembly entrypoint assertion, not by the malformation check.
    const nftFile = path.join(distDir, "empty.js.nft.json");
    await fsp.writeFile(nftFile, JSON.stringify({ version: 1, files: [] }));

    await generateCompute(makeCtx(), amplifyDir, "default");

    const computeAppDir = path.join(
      amplifyDir,
      "compute",
      "default",
      "project",
    );
    expect(fs.existsSync(path.join(computeAppDir, "server.cjs"))).toBe(true);
  });

  it("warns and completes the build when a traced file does not exist on disk", async () => {
    // nft resolves optional and platform-conditional dependencies (a macOS-only
    // package traced on a Linux builder), so an absent entry is expected rather
    // than fatal. It must be reported with its source trace, then skipped.
    const presentFile = path.join(
      projectDir,
      "node_modules",
      "next",
      "dist",
      "server",
      "next-server.js",
    );
    await fsp.mkdir(path.dirname(presentFile), { recursive: true });
    await fsp.writeFile(presentFile, "// next-server runtime\n");

    const nftFile = path.join(distDir, "server.js.nft.json");
    await fsp.writeFile(
      nftFile,
      JSON.stringify({
        version: 1,
        files: [
          path.relative(distDir, presentFile),
          "../node_modules/fsevents/fsevents.node",
        ],
      }),
    );

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await generateCompute(makeCtx(), amplifyDir, "default");

      const warnings = warnSpy.mock.calls.map((call) => String(call[0]));
      const missingWarnings = warnings.filter((line) =>
        line.includes("fsevents"),
      );
      expect(missingWarnings).toHaveLength(1);
      expect(missingWarnings[0]).toContain(
        "../node_modules/fsevents/fsevents.node",
      );
      expect(missingWarnings[0]).toContain(nftFile);
    } finally {
      warnSpy.mockRestore();
    }

    const computeAppDir = path.join(
      amplifyDir,
      "compute",
      "default",
      "project",
    );
    expect(fs.existsSync(path.join(computeAppDir, "server.cjs"))).toBe(true);
    expect(
      fs.existsSync(
        path.join(
          computeAppDir,
          "node_modules",
          "next",
          "dist",
          "server",
          "next-server.js",
        ),
      ),
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(computeAppDir, "node_modules", "fsevents", "fsevents.node"),
      ),
    ).toBe(false);
  });

  it("skips a traced entry that names a real directory without throwing", async () => {
    // Companion to the symlinked-directory case: the entry resolves to a plain
    // directory. The skip is deliberate — the package's files are traced
    // individually, so copying the directory would only duplicate them and push
    // the bundle past the 512 MB compute bundle limit.
    const pkgDir = path.join(projectDir, "node_modules", "traced-pkg");
    await fsp.mkdir(pkgDir, { recursive: true });
    await fsp.writeFile(path.join(pkgDir, "index.js"), "// pkg entry\n");

    const nftFile = path.join(distDir, "server.js.nft.json");
    await fsp.writeFile(
      nftFile,
      JSON.stringify({
        version: 1,
        files: [path.relative(distDir, pkgDir)],
      }),
    );

    await generateCompute(makeCtx(), amplifyDir, "default");

    const computeAppDir = path.join(
      amplifyDir,
      "compute",
      "default",
      "project",
    );
    expect(
      fs.existsSync(path.join(computeAppDir, "node_modules", "traced-pkg")),
    ).toBe(false);
    expect(fs.existsSync(path.join(computeAppDir, "server.cjs"))).toBe(true);
  });
});

describe("orderEdgeChunks", () => {
  it("orders Turbopack chunks with the boot chunk last", () => {
    const ordered = orderEdgeChunks({
      "server/edge/chunks/[root-of-the-server]__abc._.js": "/a",
      "server/edge/chunks/node_modules_...edge-wrapper_abc.js": "/b",
      "server/edge/chunks/turbopack-...boot.js": "/c",
    });
    expect(ordered[ordered.length - 1]).toBe(
      "server/edge/chunks/turbopack-...boot.js",
    );
    expect(ordered).toHaveLength(3);
  });

  it("orders webpack chunks with edge-runtime-webpack.js last", () => {
    const ordered = orderEdgeChunks({
      "server/edge-runtime-webpack.js": "/rt",
      "server/middleware.js": "/mw",
    });
    expect(ordered).toEqual([
      "server/middleware.js",
      "server/edge-runtime-webpack.js",
    ]);
  });

  it("only loads .js chunks (skips maps and other assets)", () => {
    const ordered = orderEdgeChunks({
      "server/middleware.js": "/mw",
      "server/middleware.js.map": "/map",
      "server/edge-runtime-webpack.js": "/rt",
      "server/foo.wasm": "/wasm",
    });
    expect(ordered).toEqual([
      "server/middleware.js",
      "server/edge-runtime-webpack.js",
    ]);
  });

  it("returns an empty list when there are no chunk assets", () => {
    expect(orderEdgeChunks({})).toEqual([]);
  });
});

describe("stripMiddlewareFromCompute", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), "strip-mw-"));
    await fsp.mkdir(path.join(dir, ".next", "server"), { recursive: true });
  });
  afterEach(async () => {
    await fsp.rm(dir, { recursive: true, force: true });
  });

  it("removes a Node-runtime middleware entry so the render compute does not run it", async () => {
    const file = path.join(
      dir,
      ".next",
      "server",
      "functions-config-manifest.json",
    );
    await fsp.writeFile(
      file,
      JSON.stringify({
        version: 1,
        functions: {
          "/_middleware": { runtime: "nodejs", matchers: [{ regexp: ".*" }] },
          "/api/x": { maxDuration: 5 },
        },
      }),
    );
    await stripMiddlewareFromCompute(dir);
    const after = JSON.parse(await fsp.readFile(file, "utf-8"));
    expect(after.functions["/_middleware"]).toBeUndefined();
    expect(after.functions["/api/x"]).toEqual({ maxDuration: 5 });
  });

  it("removes an edge middleware entry and leaves route functions alone", async () => {
    const file = path.join(dir, ".next", "server", "middleware-manifest.json");
    await fsp.writeFile(
      file,
      JSON.stringify({
        version: 3,
        middleware: { "/": { files: ["server/middleware.js"], matchers: [] } },
        functions: { "/api/edge": { files: [] } },
        sortedMiddleware: ["/"],
      }),
    );
    await stripMiddlewareFromCompute(dir);
    const after = JSON.parse(await fsp.readFile(file, "utf-8"));
    expect(after.middleware).toEqual({});
    expect(after.sortedMiddleware).toEqual([]);
    expect(after.functions["/api/edge"]).toBeDefined();
  });

  it("finds the manifests under .next when the app uses a custom distDir", async () => {
    // generateCompute always copies the build output to <compute>/.next, so
    // the strip must look there, not at the app's distDir name.
    const projectDir = path.join(dir, "project");
    const distDir = path.join(projectDir, "build");
    const amplifyDir = path.join(projectDir, ".amplify");
    await fsp.mkdir(path.join(distDir, "server"), { recursive: true });
    await fsp.writeFile(
      path.join(distDir, "server", "functions-config-manifest.json"),
      JSON.stringify({
        version: 1,
        functions: { "/_middleware": { runtime: "nodejs", matchers: [] } },
      }),
    );
    await generateCompute(
      {
        routing: {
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
        },
        outputs: {
          pages: [],
          appPages: [],
          pagesApi: [],
          appRoutes: [],
          prerenders: [],
          staticFiles: [],
          middleware: undefined,
        },
        projectDir,
        repoRoot: dir,
        distDir,
        config: { distDir: "build" },
        nextVersion: "16.3.0",
        buildId: "b",
      } as any,
      amplifyDir,
      "default",
    );
    const computeAppDir = path.join(
      amplifyDir,
      "compute",
      "default",
      "project",
    );
    const manifestPath = path.join(
      computeAppDir,
      ".next",
      "server",
      "functions-config-manifest.json",
    );
    expect(fs.existsSync(manifestPath)).toBe(true);

    await stripMiddlewareFromCompute(computeAppDir);

    const after = JSON.parse(await fsp.readFile(manifestPath, "utf-8"));
    expect(after.functions["/_middleware"]).toBeUndefined();
  });

  it("is a no-op without manifests", async () => {
    await expect(stripMiddlewareFromCompute(dir)).resolves.toBeUndefined();
  });
});

describe("generated server.cjs", () => {
  let tempDir: string;
  beforeEach(async () => {
    tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), "server-cjs-"));
  });
  afterEach(async () => {
    await fsp.rm(tempDir, { recursive: true, force: true });
  });

  it("captures the request URL from the Host header", async () => {
    const projectDir = path.join(tempDir, "project");
    const distDir = path.join(projectDir, ".next");
    const amplifyDir = path.join(projectDir, ".amplify");
    await fsp.mkdir(distDir, { recursive: true });
    await generateCompute(
      {
        routing: {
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
        },
        outputs: {
          pages: [],
          appPages: [],
          pagesApi: [],
          appRoutes: [],
          prerenders: [],
          staticFiles: [],
          middleware: undefined,
        },
        projectDir,
        repoRoot: tempDir,
        distDir,
        config: { experimental: { ppr: false } },
        nextVersion: "16.3.0",
        buildId: "b",
      } as any,
      amplifyDir,
      "default",
    );
    const serverJs = await fsp.readFile(
      path.join(amplifyDir, "compute", "default", "project", "server.cjs"),
      "utf-8",
    );
    const config = JSON.parse(
      /const nextConfig = (\{.*\});/.exec(serverJs)![1],
    );
    expect(config.experimental).toEqual({ ppr: false, trustHostHeader: true });

    // Run the entrypoint against a stub Next: attachRequestMeta must see no
    // fetchHostname (so the URL comes from Host) and have it back afterwards.
    const appDir = path.join(amplifyDir, "compute", "default", "project");
    const serverDir = path.join(
      appDir,
      "node_modules",
      "next",
      "dist",
      "server",
    );
    await fsp.mkdir(path.join(serverDir, "lib"), { recursive: true });
    await fsp.writeFile(
      path.join(appDir, "node_modules", "next", "package.json"),
      JSON.stringify({ name: "next", main: "./dist/server/next.js" }),
    );
    await fsp.writeFile(path.join(serverDir, "next.js"), "");
    const run = async (nextServer: string, startServer: string) => {
      await fsp.writeFile(path.join(serverDir, "next-server.js"), nextServer);
      await fsp.writeFile(
        path.join(serverDir, "lib", "start-server.js"),
        startServer,
      );
      const { spawnSync } = await import("node:child_process");
      const r = spawnSync(process.execPath, ["server.cjs"], {
        cwd: appDir,
        encoding: "utf-8",
      });
      return { stdout: r.stdout, stderr: r.stderr };
    };

    const patched = await run(
      "module.exports = { default: class { attachRequestMeta() { this.seen = this.fetchHostname; } } };",
      [
        "const S = require('../next-server').default;",
        "module.exports.startServer = async () => {",
        "  const s = new S(); s.fetchHostname = 'localhost'; s.attachRequestMeta();",
        "  console.log(JSON.stringify({ during: s.seen === undefined, after: s.fetchHostname }));",
        "};",
      ].join("\n"),
    );
    expect(JSON.parse(patched.stdout.trim().split("\n").pop()!)).toEqual({
      during: true,
      after: "localhost",
    });

    // Without the method the patch is skipped and says so.
    const unpatched = await run(
      "module.exports = { default: class {} };",
      "module.exports.startServer = async () => {};",
    );
    expect(unpatched.stderr).toContain("no attachRequestMeta");
  });

  it("clears __NEXT_PRIVATE_ORIGIN after startServer so action redirects re-enter the edge", async () => {
    // Security regression guard for the server-action redirect login bypass:
    // Next renders an app-relative action redirect in-process by fetching
    // process.env.__NEXT_PRIVATE_ORIGIN, which startServer sets to this
    // compute's own localhost. That inner fetch skips the middleware compute,
    // so an unauthenticated caller could read a middleware-guarded page. The
    // entrypoint must delete __NEXT_PRIVATE_ORIGIN on every request (inside the
    // patched attachRequestMeta, which runs after the listening handler set the
    // var), forcing Next back to the per-request viewer origin so the inner
    // fetch re-enters the edge where middleware runs. Done per request, not on a
    // startup timer, so a slow cold start cannot leave the var set.
    const projectDir = path.join(tempDir, "project");
    const distDir = path.join(projectDir, ".next");
    const amplifyDir = path.join(projectDir, ".amplify");
    await fsp.mkdir(distDir, { recursive: true });
    await generateCompute(
      {
        routing: {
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
        },
        outputs: {
          pages: [],
          appPages: [],
          pagesApi: [],
          appRoutes: [],
          prerenders: [],
          staticFiles: [],
          middleware: undefined,
        },
        projectDir,
        repoRoot: tempDir,
        distDir,
        config: { experimental: { ppr: false } },
        nextVersion: "16.3.0",
        buildId: "b",
      } as any,
      amplifyDir,
      "default",
    );

    const serverJs = await fsp.readFile(
      path.join(amplifyDir, "compute", "default", "project", "server.cjs"),
      "utf-8",
    );
    // Static guard: the entrypoint source deletes the env var.
    expect(serverJs).toContain("delete process.env.__NEXT_PRIVATE_ORIGIN");

    // Execution guard: run the entrypoint against a stub Next whose startServer
    // sets __NEXT_PRIVATE_ORIGIN (as the real 'listening' handler does), then
    // assert the entrypoint cleared it.
    const appDir = path.join(amplifyDir, "compute", "default", "project");
    const serverDir = path.join(
      appDir,
      "node_modules",
      "next",
      "dist",
      "server",
    );
    await fsp.mkdir(path.join(serverDir, "lib"), { recursive: true });
    await fsp.writeFile(
      path.join(appDir, "node_modules", "next", "package.json"),
      JSON.stringify({ name: "next", main: "./dist/server/next.js" }),
    );
    await fsp.writeFile(path.join(serverDir, "next.js"), "");
    await fsp.writeFile(
      path.join(serverDir, "next-server.js"),
      "module.exports = { default: class { attachRequestMeta() {} } };",
    );
    // Stub startServer: set __NEXT_PRIVATE_ORIGIN (as the real listening handler
    // does), then simulate an incoming request by calling the (now patched)
    // attachRequestMeta and report the origin value seen during that request.
    await fsp.writeFile(
      path.join(serverDir, "lib", "start-server.js"),
      [
        "const S = require('../next-server').default;",
        "module.exports.startServer = async () => {",
        "  process.env.__NEXT_PRIVATE_ORIGIN = 'http://127.0.0.1:3000';",
        "  const s = new S();",
        "  s.attachRequestMeta();", // per-request clear fires here
        "  console.log(JSON.stringify({ origin: process.env.__NEXT_PRIVATE_ORIGIN ?? null }));",
        "};",
      ].join("\n"),
    );
    const { spawnSync } = await import("node:child_process");
    const r = spawnSync(process.execPath, ["server.cjs"], {
      cwd: appDir,
      encoding: "utf-8",
    });
    const line = r.stdout.trim().split("\n").pop()!;
    expect(JSON.parse(line)).toEqual({ origin: null });
  });
});

describe("containMiddlewareAssets", () => {
  const distDir = path.join("/repo", "apps", "web", ".next");

  it("leaves keys that stay inside the compute unchanged", () => {
    const assets = {
      "server/edge/chunks/a.js": path.join(distDir, "server/edge/chunks/a.js"),
      "apps/web/.next/server/middleware.js": path.join(
        distDir,
        "server/middleware.js",
      ),
      "node_modules/pkg/index.js": "/repo/node_modules/pkg/index.js",
    };
    expect(containMiddlewareAssets({ distDir }, assets)).toEqual(assets);
  });

  it("re-keys an escaping key to the asset's path under the build output", () => {
    const chunk = path.join(distDir, "server/edge/chunks/a.js");
    expect(
      containMiddlewareAssets(
        { distDir },
        { "../apps/web/.next/server/edge/chunks/a.js": chunk },
      ),
    ).toEqual({ "server/edge/chunks/a.js": chunk });
  });

  it("normalizes a key that climbs out through a nested segment", () => {
    const chunk = path.join(distDir, "server/edge/chunks/a.js");
    expect(
      containMiddlewareAssets(
        { distDir },
        { "server/../../apps/web/.next/server/edge/chunks/a.js": chunk },
      ),
    ).toEqual({ "server/edge/chunks/a.js": chunk });
  });

  it("refuses an escaping asset that is not under the build output", () => {
    expect(() =>
      containMiddlewareAssets(
        { distDir },
        { "../elsewhere/x.js": "/repo/elsewhere/x.js" },
      ),
    ).toThrow(/cannot be packaged/);
  });
});
