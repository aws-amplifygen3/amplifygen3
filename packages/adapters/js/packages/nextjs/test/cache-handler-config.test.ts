import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {
  hasCustomerCacheHandler,
  isCacheHandlerSupported,
  patchInlinedConfig,
  installPagesCacheTagWrapper,
  installOnDemandPurgeWrapper,
  installIsrFallbackWrapper,
  bundleCacheHandler,
  CACHE_HANDLER_REQUIRE_EXPRESSION,
  CACHE_HANDLER_FILENAME,
} from "../src/cache-handler-config.js";
import {
  NEXT_CACHE_HEADER,
  AMPLIFY_CACHE_TAGS_HEADER,
} from "../src/runtime/pages-cache-tag.js";
import type { BuildContext } from "../src/types.js";

const SUPPORTED_VERSION = "16.2.0";

/** Standalone (ASI, no-semicolon) server.cjs shape, mirroring the server.js that
 * Next.js's own `copyTracedFiles` still emits into standalone output. */
function makeStandaloneServerCjs(config: Record<string, any>): string {
  return (
    `const nextConfig = ${JSON.stringify(config)}\n` +
    `process.env.__NEXT_PRIVATE_STANDALONE_CONFIG = JSON.stringify(nextConfig)\n` +
    `startServer({ config: nextConfig }).catch((err) => { process.exit(1); })\n`
  );
}

/** The exact cacheHandler assignment patchInlinedConfig appends. */
const CACHE_HANDLER_ASSIGNMENT = `nextConfig.cacheHandler = ${CACHE_HANDLER_REQUIRE_EXPRESSION};`;

function makeServerCjs(config: Record<string, any>, extra = ""): string {
  return (
    `"use strict";\n` +
    `const nextConfig = ${JSON.stringify(config)};\n` +
    `module.exports = { nextConfig };\n${extra}`
  );
}

function extractInlinedConfig(serverCjsSource: string): Record<string, any> {
  const match = serverCjsSource.match(
    /const\s+nextConfig\s*=\s*(\{[\s\S]*?\});/,
  );
  if (!match) {
    throw new Error("Could not locate inlined nextConfig in patched source");
  }
  return JSON.parse(match[1]);
}

function makeBuildContext(overrides: Partial<BuildContext> = {}): BuildContext {
  return {
    config: {},
    nextVersion: SUPPORTED_VERSION,
    projectDir: "/tmp/project",
    repoRoot: "/tmp",
    distDir: "/tmp/project/.next",
    buildId: "test-build",
    routing: {} as any,
    outputs: {} as any,
    ...overrides,
  };
}

describe("cache-handler-config", () => {
  describe("hasCustomerCacheHandler", () => {
    it("detects an existing customer cacheHandler", () => {
      expect(
        hasCustomerCacheHandler({ cacheHandler: "./my-cache-handler.js" }),
      ).toBe(true);
    });

    it("returns false when cacheHandler is absent", () => {
      expect(hasCustomerCacheHandler({})).toBe(false);
    });

    it("returns false when cacheHandler is an empty string", () => {
      expect(hasCustomerCacheHandler({ cacheHandler: "" })).toBe(false);
    });

    it("returns false when cacheHandler is null or undefined", () => {
      expect(hasCustomerCacheHandler({ cacheHandler: null })).toBe(false);
      expect(hasCustomerCacheHandler({ cacheHandler: undefined })).toBe(false);
    });
  });

  describe("isCacheHandlerSupported", () => {
    it("returns true for Next.js versions >= 16.2.0", () => {
      expect(isCacheHandlerSupported("16.2.0")).toBe(true);
      expect(isCacheHandlerSupported("16.3.1")).toBe(true);
      expect(isCacheHandlerSupported("17.0.0")).toBe(true);
      expect(isCacheHandlerSupported("16.2.0-canary.3")).toBe(true);
    });

    it("returns false for Next.js versions < 16.2.0", () => {
      expect(isCacheHandlerSupported("16.1.0")).toBe(false);
      expect(isCacheHandlerSupported("15.5.0")).toBe(false);
    });

    it("returns false for unparseable versions", () => {
      expect(isCacheHandlerSupported("not-a-version")).toBe(false);
    });
  });
});

describe("patchInlinedConfig", () => {
  it("appends the __dirname-anchored cacheHandler assignment and sets cacheMaxMemorySize to 0", () => {
    const source = makeServerCjs({
      basePath: "",
      images: { domains: ["example.com"] },
    });

    const patched = patchInlinedConfig(source);
    const config = extractInlinedConfig(patched);

    expect(patched).toContain(CACHE_HANDLER_ASSIGNMENT);
    expect(config.cacheMaxMemorySize).toBe(0);
    // cacheHandler is a runtime expression, not a literal value.
    expect(config.cacheHandler).toBeUndefined();
  });

  it("removes a pre-existing cacheHandler from the literal and assigns the bundled handler", () => {
    const source = makeServerCjs({
      basePath: "/app",
      cacheHandler: "./customer-handler.js",
    });

    const patched = patchInlinedConfig(source);
    const config = extractInlinedConfig(patched);

    expect(config.cacheHandler).toBeUndefined();
    expect(patched).not.toContain("./customer-handler.js");
    expect(patched).toContain(CACHE_HANDLER_ASSIGNMENT);
    expect(config.cacheMaxMemorySize).toBe(0);
  });

  it("replaces a non-zero cacheMaxMemorySize value with 0", () => {
    const source = makeServerCjs({
      basePath: "",
      cacheMaxMemorySize: 52428800,
    });

    const patched = patchInlinedConfig(source);
    const config = extractInlinedConfig(patched);

    expect(config.cacheMaxMemorySize).toBe(0);
    expect(patched).toContain(CACHE_HANDLER_ASSIGNMENT);
  });

  it("uses a __dirname-anchored absolute path (not a relative string) for the handler", () => {
    const source = makeServerCjs({ basePath: "" });

    const patched = patchInlinedConfig(source);

    expect(patched).toContain(
      `require("path").join(__dirname, ".next", "${CACHE_HANDLER_FILENAME}")`,
    );
  });

  it("preserves all other configuration fields", () => {
    const source = makeServerCjs({
      basePath: "/app",
      images: { domains: ["example.com"], formats: ["image/webp"] },
      experimental: { ppr: true },
      reactStrictMode: true,
    });

    const patched = patchInlinedConfig(source);
    const config = extractInlinedConfig(patched);

    expect(config.basePath).toBe("/app");
    expect(config.images).toEqual({
      domains: ["example.com"],
      formats: ["image/webp"],
    });
    expect(config.experimental).toEqual({ ppr: true });
    expect(config.reactStrictMode).toBe(true);
  });

  it("preserves surrounding code outside the inlined config literal", () => {
    const source = makeServerCjs({ basePath: "" }, "// trailing marker\n");

    const patched = patchInlinedConfig(source);

    expect(patched).toContain('"use strict"');
    expect(patched).toContain("module.exports = { nextConfig };");
    expect(patched).toContain("// trailing marker");
  });

  it("detects a non-default config variable name from the __NEXT_PRIVATE_STANDALONE_CONFIG assignment", () => {
    const source =
      `"use strict";\n` +
      `const cfg = ${JSON.stringify({ basePath: "/app", cacheMaxMemorySize: 42 })};\n` +
      `process.env.__NEXT_PRIVATE_STANDALONE_CONFIG = JSON.stringify(cfg);\n` +
      `module.exports = { cfg };\n`;

    const patched = patchInlinedConfig(source);

    expect(patched).toContain(
      `cfg.cacheHandler = ${CACHE_HANDLER_REQUIRE_EXPRESSION};`,
    );

    const match = patched.match(/const\s+cfg\s*=\s*(\{[\s\S]*?\});/);
    expect(match).not.toBeNull();
    const config = JSON.parse(match![1]);
    expect(config.cacheMaxMemorySize).toBe(0);
    expect(config.cacheHandler).toBeUndefined();
    expect(config.basePath).toBe("/app");
  });

  it("inserts the assignment right after the literal even when the declaration has no semicolon (ASI standalone shape)", () => {
    // Next.js native standalone server.js relies on ASI and omits semicolons.
    const source =
      `const nextConfig = ${JSON.stringify({ basePath: "" })}\n` +
      `process.env.__NEXT_PRIVATE_STANDALONE_CONFIG = JSON.stringify(nextConfig)\n` +
      `startServer({ config: nextConfig }).catch((err) => { process.exit(1); })\n`;

    const patched = patchInlinedConfig(source);

    expect(patched).toContain(CACHE_HANDLER_ASSIGNMENT);
    // The assignment must run before the config is serialized/consumed.
    const assignIdx = patched.indexOf("nextConfig.cacheHandler = ");
    const stringifyIdx = patched.indexOf("__NEXT_PRIVATE_STANDALONE_CONFIG");
    expect(assignIdx).toBeGreaterThan(-1);
    expect(assignIdx).toBeLessThan(stringifyIdx);
  });

  it("throws a descriptive error when the inlined nextConfig declaration is missing", () => {
    const source = `"use strict";\nmodule.exports = {};\n`;

    expect(() => patchInlinedConfig(source)).toThrow(
      /locate the inlined `nextConfig` declaration/,
    );
  });

  it("throws a descriptive error when the inlined nextConfig is not an object literal", () => {
    const source = `const nextConfig = "not-an-object";\n`;

    expect(() => patchInlinedConfig(source)).toThrow(/not an object literal/);
  });

  it("throws a descriptive error including the fragment when the literal fails to parse", () => {
    const source = `const nextConfig = { basePath: '/app' };\n`;

    expect(() => patchInlinedConfig(source)).toThrow(
      /Failed to parse the inlined `nextConfig` object literal/,
    );
  });
});

describe("installPagesCacheTagWrapper", () => {
  it("appends the Pages Router cache-tag installer", () => {
    const source = makeServerCjs({ basePath: "" });

    const installed = installPagesCacheTagWrapper(source);

    expect(installed).toContain("ServerResponse");
    expect(installed).toContain(NEXT_CACHE_HEADER);
    expect(installed).toContain(AMPLIFY_CACHE_TAGS_HEADER);
  });

  it("preserves the original source ahead of the appended installer", () => {
    const source = makeServerCjs({ basePath: "" }, "// trailing marker\n");

    const installed = installPagesCacheTagWrapper(source);

    expect(installed.startsWith(source)).toBe(true);
    expect(installed).toContain("// trailing marker");
  });

  it("prefixes the appended installer with a `;` so it is safe after any statement", () => {
    const source = makeServerCjs({ basePath: "" });

    const installed = installPagesCacheTagWrapper(source);
    const appended = installed.slice(source.length);

    // The first non-whitespace character of the appended text must be `;` so a
    // preceding statement that omitted its own semicolon (the ASI standalone
    // shape) cannot fuse with the IIFE's leading `(`. This is the string-level
    // guard; the execution tests below prove the resulting merge actually runs.
    expect(appended.trimStart().startsWith(";(function ()")).toBe(true);
  });
});

describe("installOnDemandPurgeWrapper", () => {
  it("appends the on-demand purge installer", () => {
    const source = makeServerCjs({ basePath: "" });

    const installed = installOnDemandPurgeWrapper(source);

    expect(installed).toContain("__amplifyOnDemandPurgeInstalled");
    expect(installed).toContain("@next/router-server-methods");
  });

  it("preserves the original source ahead of the appended installer", () => {
    const source = makeServerCjs({ basePath: "" }, "// trailing marker\n");

    const installed = installOnDemandPurgeWrapper(source);

    expect(installed.startsWith(source)).toBe(true);
    expect(installed).toContain("// trailing marker");
  });

  it("prefixes the appended installer with a `;` so it is safe after any statement", () => {
    const source = makeServerCjs({ basePath: "" });

    const installed = installOnDemandPurgeWrapper(source);
    const appended = installed.slice(source.length);

    expect(appended.trimStart().startsWith(";(function ()")).toBe(true);
  });
});

// EXECUTION tests for the merged server.cjs. The isolation tests in
// pages-cache-tag.test.ts run the installer through `new Function(installer)`
// alone, so they cannot observe how the installer parses when concatenated
// AFTER a real server.cjs. These tests build the combined source via the REAL
// `installPagesCacheTagWrapper`, then EXECUTE it, to prove (a) the merge parses
// and runs with no SyntaxError/TypeError, (b) the pre-existing server.cjs body
// still runs, and (c) the wrapper installs and stamps additively.
describe("installIsrFallbackWrapper", () => {
  it("prepends the ISR fallback installer so it runs before startServer", () => {
    const source = makeStandaloneServerCjs({ basePath: "" });
    const installed = installIsrFallbackWrapper(source);
    expect(installed.endsWith(source)).toBe(true);
    const head = installed.slice(0, installed.length - source.length);
    expect(head).toContain("__amplifyIsrFallbackInstalled");
    expect(head.startsWith(";(function")).toBe(true);
    expect(installed.indexOf("__amplifyIsrFallbackInstalled")).toBeLessThan(
      installed.indexOf("startServer("),
    );
  });

  it("produces a server.cjs prologue that parses and installs on load", () => {
    const installed = installIsrFallbackWrapper("");
    const fakeHttp = { createServer: vi.fn(() => "server") };
    const original = fakeHttp.createServer;
    const sandboxGlobal: Record<string, any> = {};
    const run = new Function("require", "globalThis", installed);
    run((id: string) => {
      if (id === "http") return fakeHttp;
      if (id === "async_hooks") return require("async_hooks");
      throw new Error(`unexpected require ${id}`);
    }, sandboxGlobal);
    expect(sandboxGlobal.__amplifyIsrFallbackInstalled).toBe(true);
    expect(fakeHttp.createServer).not.toBe(original);
  });
});

describe("installPagesCacheTagWrapper - merged server.cjs execution", () => {
  // A minimal fake `http.ServerResponse` whose prototype carries the
  // `writeHead`/`end` the installer monkeypatches. A fresh class per harness
  // gives each test a clean prototype, so the installer's module-level
  // `__amplifyPagesCacheTag` guard never leaks across tests.
  function makeFakeHttp() {
    class FakeServerResponse {
      headersSent = false;
      req: { url: string } = { url: "/" };
      private headers: Record<string, string | undefined> = {};
      getHeader(name: string) {
        return this.headers[name.toLowerCase()];
      }
      setHeader(name: string, value: any) {
        this.headers[name.toLowerCase()] = value;
      }
      // Seed a header without routing through the monkeypatch, to simulate a
      // response that already carries headers when it reaches writeHead/end.
      seed(name: string, value: string) {
        this.headers[name.toLowerCase()] = value;
      }
      writeHead(..._args: any[]) {
        return this;
      }
      end(..._args: any[]) {
        return this;
      }
    }
    return { http: { ServerResponse: FakeServerResponse }, FakeServerResponse };
  }

  // Runs a combined server.cjs source string in a hermetic scope and returns
  // what the harness observed. `startServer` is faked so its `.catch(...)`
  // returns a NON-callable value: if the ASI bug were present (no leading `;`),
  // the merge parses as `startServer(...).catch(cb)(IIFE)()`, which calls that
  // non-callable return value and throws a TypeError. With the `;` fix the IIFE
  // is a separate statement and `.catch`'s return value is never called. The
  // fake `process.exit` throws so a stray exit cannot silently kill the runner.
  function runCombinedServerCjs(combined: string): {
    http: { ServerResponse: any };
    FakeServerResponse: any;
    warnings: unknown[][];
    exited: boolean;
  } {
    const { http, FakeServerResponse } = makeFakeHttp();
    const warnings: unknown[][] = [];
    let exited = false;

    const fakeRequire = (mod: string) => {
      if (mod === "http") return http;
      throw new Error(`unexpected require(${mod})`);
    };
    const fakeStartServer = (..._args: any[]) => ({
      // Non-callable return value: invoking it (the ASI mis-parse) throws.
      catch: (_cb: unknown) => ({ __notAFunction: true }),
    });
    const fakeProcess = {
      env: {} as Record<string, string>,
      exit: (_code?: number) => {
        exited = true;
        throw new Error("process.exit called");
      },
    };
    const fakeConsole = {
      warn: (...args: unknown[]) => {
        warnings.push(args);
      },
    };
    // The assembleFromDistDir shape ends in `module.exports = { nextConfig };`,
    // so the CommonJS `module`/`exports` bindings must exist in the run scope.
    const fakeModule: { exports: any } = { exports: {} };

    // eslint-disable-next-line no-new-func
    const fn = new Function(
      "require",
      "startServer",
      "process",
      "globalThis",
      "console",
      "module",
      "exports",
      combined,
    );
    fn(
      fakeRequire,
      fakeStartServer,
      fakeProcess,
      globalThis,
      fakeConsole,
      fakeModule,
      fakeModule.exports,
    );

    return { http, FakeServerResponse, warnings, exited };
  }

  // Build a server.cjs whose final statement has NO trailing semicolon (the
  // ASI shape Next's native standalone server.js uses) and seed a benign global
  // sentinel on an earlier line so the test can confirm the body still ran.
  function makeStandaloneWithSentinel(): string {
    return (
      `globalThis.__amplifyPreExisting = "kept"\n` +
      `const nextConfig = ${JSON.stringify({ basePath: "" })}\n` +
      `process.env.__NEXT_PRIVATE_STANDALONE_CONFIG = JSON.stringify(nextConfig)\n` +
      `startServer({ config: nextConfig }).catch((err) => { process.exit(1); })\n`
    );
  }

  afterEach(() => {
    delete (globalThis as any).__amplifyPreExisting;
  });

  it("ASI regression: merged no-semicolon standalone server.cjs parses, runs, and installs the wrapper", () => {
    const source = makeStandaloneWithSentinel();
    // Use the REAL appender, not a hand-built string, so the test covers the
    // exact concatenation the build pipeline produces.
    const combined = installPagesCacheTagWrapper(source);

    let result: ReturnType<typeof runCombinedServerCjs>;

    // No throw on execution proves the merge parsed and ran. Before the leading
    // `;` fix this throws a TypeError (calling the non-callable `.catch` return
    // value), so this assertion is the regression guard.
    expect(() => {
      result = runCombinedServerCjs(combined);
    }).not.toThrow();

    // The pre-existing server.cjs body ran (sentinel assignment took effect).
    expect((globalThis as any).__amplifyPreExisting).toBe("kept");
    // The installer ran: it stamps its module-level guard flag on the
    // ServerResponse prototype once it patches writeHead/end.
    const proto = result!.http.ServerResponse.prototype;
    expect(proto.__amplifyPagesCacheTag).toBe(true);
    // No stray process.exit and no swallowed install failure.
    expect(result!.exited).toBe(false);
    expect(result!.warnings).toEqual([]);

    // And the patched prototype actually stamps an ISR/SSG response.
    const res: any = new result!.http.ServerResponse();
    res.req = { url: "/isr" };
    res.seed(NEXT_CACHE_HEADER, "HIT");
    res.writeHead(200);
    expect(res.getHeader(AMPLIFY_CACHE_TAGS_HEADER)).toBe("_AMPLIFY_/isr");
  });

  it("semicolon-terminated server.cjs shape parses, runs, and installs the wrapper", () => {
    // makeServerCjs ends in `module.exports = { nextConfig };` (semicolon), the
    // shape that was already safe. Prove the `;`-prefixed installer is a no-op
    // regression here: it still parses, runs, and stamps.
    const source = makeServerCjs({ basePath: "" });
    const combined = installPagesCacheTagWrapper(source);

    let result: ReturnType<typeof runCombinedServerCjs>;
    expect(() => {
      result = runCombinedServerCjs(combined);
    }).not.toThrow();

    const proto = result!.http.ServerResponse.prototype;
    expect(proto.__amplifyPagesCacheTag).toBe(true);
    expect(result!.warnings).toEqual([]);

    const res: any = new result!.http.ServerResponse();
    res.req = { url: "/_next/data/BUILD_ID/isr.json" };
    res.seed(NEXT_CACHE_HEADER, "STALE");
    res.end();
    expect(res.getHeader(AMPLIFY_CACHE_TAGS_HEADER)).toBe("_AMPLIFY_/isr");
  });

  it("is additive: stamping preserves every pre-existing response header", () => {
    // Drive a response that ALREADY carries headers through the patched
    // writeHead for an ISR case, and assert the stamp ADDS x-amplify-cache-tags
    // without dropping or overwriting any header already on the response. This
    // proves at runtime that the monkeypatch does not clobber existing content.
    const source = makeStandaloneWithSentinel();
    const combined = installPagesCacheTagWrapper(source);
    const result = runCombinedServerCjs(combined);

    const res: any = new result.http.ServerResponse();
    res.req = { url: "/isr" };
    // Pre-existing response headers (set by Next before the patched writeHead).
    res.seed("content-type", "text/html; charset=utf-8");
    res.seed("x-custom-app-header", "preserve-me");
    res.seed(NEXT_CACHE_HEADER, "HIT");

    res.writeHead(200);

    // The new tag header was added.
    expect(res.getHeader(AMPLIFY_CACHE_TAGS_HEADER)).toBe("_AMPLIFY_/isr");
    // Every pre-existing header is still intact (none dropped or overwritten).
    expect(res.getHeader("content-type")).toBe("text/html; charset=utf-8");
    expect(res.getHeader("x-custom-app-header")).toBe("preserve-me");
    expect(res.getHeader(NEXT_CACHE_HEADER)).toBe("HIT");
  });

  // basePath is baked into the installer at build time and threaded into the
  // injected IIFE (it is not a runtime arg the isolation tests can pass). These
  // tests prove the configured basePath flows through `installPagesCacheTagWrapper`
  // so the stamped tag is the basePath-stripped page path, keeping the HTML and
  // `_next/data` tags aligned under a configured basePath.
  it("threads basePath through so a basePath-prefixed ISR HTML url stamps the stripped tag", () => {
    const source = makeStandaloneServerCjs({ basePath: "/app" });
    const combined = installPagesCacheTagWrapper(source, "/app");
    const result = runCombinedServerCjs(combined);

    const res: any = new result.http.ServerResponse();
    res.req = { url: "/app/isr" };
    res.seed(NEXT_CACHE_HEADER, "HIT");
    res.writeHead(200);
    expect(res.getHeader(AMPLIFY_CACHE_TAGS_HEADER)).toBe("_AMPLIFY_/isr");
  });

  it("threads basePath through so a basePath-prefixed _next/data url stamps the same stripped tag", () => {
    const source = makeStandaloneServerCjs({ basePath: "/app" });
    const combined = installPagesCacheTagWrapper(source, "/app");
    const result = runCombinedServerCjs(combined);

    const res: any = new result.http.ServerResponse();
    res.req = { url: "/app/_next/data/BUILD_ID/isr.json" };
    res.seed(NEXT_CACHE_HEADER, "STALE");
    res.end();
    expect(res.getHeader(AMPLIFY_CACHE_TAGS_HEADER)).toBe("_AMPLIFY_/isr");
  });
});

describe("bundleCacheHandler", () => {
  let tempDir: string;
  let computeAppDir: string;

  beforeEach(async () => {
    tempDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), "cache-handler-bundle-"),
    );
    computeAppDir = path.join(tempDir, "compute", "default");
    await fsp.mkdir(computeAppDir, { recursive: true });
  });

  afterEach(async () => {
    await fsp.rm(tempDir, { recursive: true, force: true });
  });

  it("copies amplify-cache-handler.cjs into the compute app's .next dist directory", async () => {
    await fsp.writeFile(
      path.join(computeAppDir, "server.cjs"),
      makeServerCjs({ basePath: "" }),
    );
    const ctx = makeBuildContext({ config: {} });

    await bundleCacheHandler(ctx, computeAppDir);

    const handlerPath = path.join(
      computeAppDir,
      ".next",
      CACHE_HANDLER_FILENAME,
    );
    expect(fs.existsSync(handlerPath)).toBe(true);
    const contents = await fsp.readFile(handlerPath, "utf-8");
    expect(contents).toContain("module.exports");
  });

  it("places the handler in .next where the __dirname-anchored expression resolves it", async () => {
    await fsp.writeFile(
      path.join(computeAppDir, "server.cjs"),
      makeServerCjs({ basePath: "" }),
    );
    const ctx = makeBuildContext({ config: {} });

    await bundleCacheHandler(ctx, computeAppDir);

    // server.cjs has __dirname = computeAppDir, so the appended expression
    // require("path").join(__dirname, ".next", filename) resolves here.
    const resolved = path.join(computeAppDir, ".next", CACHE_HANDLER_FILENAME);
    expect(fs.existsSync(resolved)).toBe(true);

    const patched = await fsp.readFile(
      path.join(computeAppDir, "server.cjs"),
      "utf-8",
    );
    expect(patched).toContain(
      `require("path").join(__dirname, ".next", "${CACHE_HANDLER_FILENAME}")`,
    );
  });

  it("patches the inlined server.cjs config with the handler assignment and cacheMaxMemorySize 0", async () => {
    const serverCjsPath = path.join(computeAppDir, "server.cjs");
    await fsp.writeFile(
      serverCjsPath,
      makeServerCjs({ basePath: "/app", cacheMaxMemorySize: 12345 }),
    );
    const ctx = makeBuildContext({ config: {} });

    await bundleCacheHandler(ctx, computeAppDir);

    const patched = await fsp.readFile(serverCjsPath, "utf-8");
    const config = extractInlinedConfig(patched);
    expect(patched).toContain(CACHE_HANDLER_ASSIGNMENT);
    expect(config.cacheMaxMemorySize).toBe(0);
    expect(config.basePath).toBe("/app");
  });

  it("installs the Pages Router cache-tag wrapper into the assembleFromDistDir server.cjs shape", async () => {
    const serverCjsPath = path.join(computeAppDir, "server.cjs");
    await fsp.writeFile(serverCjsPath, makeServerCjs({ basePath: "" }));
    const ctx = makeBuildContext({ config: {} });

    await bundleCacheHandler(ctx, computeAppDir);

    const patched = await fsp.readFile(serverCjsPath, "utf-8");
    expect(patched).toContain(CACHE_HANDLER_ASSIGNMENT);
    expect(patched).toContain(AMPLIFY_CACHE_TAGS_HEADER);
    expect(patched).toContain(NEXT_CACHE_HEADER);
    expect(patched).toContain("ServerResponse");
  });

  it("installs the Pages Router cache-tag wrapper into the native standalone (ASI) server.cjs shape", async () => {
    const serverCjsPath = path.join(computeAppDir, "server.cjs");
    await fsp.writeFile(
      serverCjsPath,
      makeStandaloneServerCjs({ basePath: "" }),
    );
    const ctx = makeBuildContext({ config: {} });

    await bundleCacheHandler(ctx, computeAppDir);

    const patched = await fsp.readFile(serverCjsPath, "utf-8");
    expect(patched).toContain(CACHE_HANDLER_ASSIGNMENT);
    expect(patched).toContain(AMPLIFY_CACHE_TAGS_HEADER);
    expect(patched).toContain(NEXT_CACHE_HEADER);
    expect(patched).toContain("ServerResponse");
  });

  it("installs the on-demand purge wrapper into the assembleFromDistDir server.cjs shape", async () => {
    const serverCjsPath = path.join(computeAppDir, "server.cjs");
    await fsp.writeFile(serverCjsPath, makeServerCjs({ basePath: "" }));
    const ctx = makeBuildContext({ config: {} });

    await bundleCacheHandler(ctx, computeAppDir);

    const patched = await fsp.readFile(serverCjsPath, "utf-8");
    expect(patched).toContain("__amplifyOnDemandPurgeInstalled");
    expect(patched).toContain("@next/router-server-methods");
  });

  it("installs the on-demand purge wrapper into the native standalone (ASI) server.cjs shape", async () => {
    const serverCjsPath = path.join(computeAppDir, "server.cjs");
    await fsp.writeFile(
      serverCjsPath,
      makeStandaloneServerCjs({ basePath: "" }),
    );
    const ctx = makeBuildContext({ config: {} });

    await bundleCacheHandler(ctx, computeAppDir);

    const patched = await fsp.readFile(serverCjsPath, "utf-8");
    expect(patched).toContain("__amplifyOnDemandPurgeInstalled");
    expect(patched).toContain("@next/router-server-methods");
  });

  it("prepends the ISR fallback wrapper to the assembleFromDistDir server.cjs shape", async () => {
    const serverCjsPath = path.join(computeAppDir, "server.cjs");
    await fsp.writeFile(serverCjsPath, makeServerCjs({ basePath: "" }));

    await bundleCacheHandler(makeBuildContext({ config: {} }), computeAppDir);

    const patched = await fsp.readFile(serverCjsPath, "utf-8");
    expect(patched.startsWith(";(function")).toBe(true);
    expect(patched.indexOf("__amplifyIsrFallbackInstalled")).toBeLessThan(
      patched.indexOf("const nextConfig"),
    );
  });

  it("prepends the ISR fallback wrapper to the native standalone (ASI) server.cjs shape", async () => {
    const serverCjsPath = path.join(computeAppDir, "server.cjs");
    await fsp.writeFile(
      serverCjsPath,
      makeStandaloneServerCjs({ basePath: "" }),
    );

    await bundleCacheHandler(makeBuildContext({ config: {} }), computeAppDir);

    const patched = await fsp.readFile(serverCjsPath, "utf-8");
    expect(patched.indexOf("__amplifyIsrFallbackInstalled")).toBeLessThan(
      patched.indexOf("startServer("),
    );
  });

  it("does not install the ISR fallback wrapper when the customer has a custom cacheHandler", async () => {
    const serverCjsPath = path.join(computeAppDir, "server.cjs");
    const original = makeServerCjs({ basePath: "" });
    await fsp.writeFile(serverCjsPath, original);

    await bundleCacheHandler(
      makeBuildContext({ config: { cacheHandler: "./customer-handler.js" } }),
      computeAppDir,
    );

    expect(await fsp.readFile(serverCjsPath, "utf-8")).toBe(original);
  });

  it("skips bundling when the customer has a custom cacheHandler", async () => {
    await fsp.writeFile(
      path.join(computeAppDir, "server.cjs"),
      makeServerCjs({ basePath: "" }),
    );
    const ctx = makeBuildContext({
      config: { cacheHandler: "./customer-handler.js" },
    });

    await bundleCacheHandler(ctx, computeAppDir);

    expect(
      fs.existsSync(path.join(computeAppDir, ".next", CACHE_HANDLER_FILENAME)),
    ).toBe(false);
  });

  it("skips bundling for unsupported Next.js versions (< 16.2.0)", async () => {
    await fsp.writeFile(
      path.join(computeAppDir, "server.cjs"),
      makeServerCjs({ basePath: "" }),
    );
    const ctx = makeBuildContext({ nextVersion: "16.1.0", config: {} });

    await bundleCacheHandler(ctx, computeAppDir);

    expect(
      fs.existsSync(path.join(computeAppDir, ".next", CACHE_HANDLER_FILENAME)),
    ).toBe(false);
  });

  it("throws a descriptive error when the generated server.cjs cannot be read", async () => {
    const ctx = makeBuildContext({ config: {} });

    await expect(bundleCacheHandler(ctx, computeAppDir)).rejects.toThrow(
      /Unable to read the generated server\.cjs/,
    );
  });
});

describe("bundleCacheHandler - missing handler source", () => {
  let tempDir: string;
  let computeAppDir: string;

  beforeEach(async () => {
    tempDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), "cache-handler-missing-"),
    );
    computeAppDir = path.join(tempDir, "compute", "default");
    await fsp.mkdir(computeAppDir, { recursive: true });
    await fsp.writeFile(
      path.join(computeAppDir, "server.cjs"),
      makeServerCjs({ basePath: "" }),
    );
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fsp.rm(tempDir, { recursive: true, force: true });
  });

  it("throws a descriptive error naming the missing handler source file", async () => {
    const ctx = makeBuildContext({ config: {} });

    // Simulate the handler source being absent without mutating the real
    // working-tree file: `resolveCacheHandlerSource` probes candidate paths
    // with `fs.existsSync`, so forcing it to report the handler as missing
    // drives the "not found" error path. Deleting the real file would race
    // with sibling suites that `require()` it under vitest's parallel workers.
    vi.spyOn(fs, "existsSync").mockImplementation((candidate) =>
      String(candidate).endsWith(CACHE_HANDLER_FILENAME) ? false : true,
    );

    await expect(bundleCacheHandler(ctx, computeAppDir)).rejects.toThrow(
      new RegExp(CACHE_HANDLER_FILENAME.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
    );
    await expect(bundleCacheHandler(ctx, computeAppDir)).rejects.toThrow(
      /not found/,
    );
  });
});
