import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  purgeOnDemandPath,
  buildOnDemandPurgeInstaller,
  ROUTER_SERVER_METHODS_SYMBOL,
} from "../../src/opennext/runtime/pages-on-demand-purge.js";
import { AMPLIFY_TAG_PREFIX } from "../../src/opennext/runtime/pages-cache-tag.js";
import {
  appendOnDemandPurgeWrapper,
  injectIsrCacheHandler,
} from "../../src/opennext/adapter/compute_generator.js";

vi.mock("@opennextjs/aws/logger.js", () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

describe("purgeOnDemandPath", () => {
  function makeDeps() {
    const hardPurgeTags = vi.fn();
    return {
      deps: { hardPurgeTags, tagPrefix: AMPLIFY_TAG_PREFIX },
      hardPurgeTags,
    };
  }

  it("purges the prefixed page-path tag for a plain HTML url", () => {
    const { deps, hardPurgeTags } = makeDeps();
    purgeOnDemandPath("/blog/1", "", deps);
    expect(hardPurgeTags).toHaveBeenCalledWith(["_AMPLIFY_/blog/1"]);
  });

  it("purges _AMPLIFY_/ for the root url (no /index remap needed)", () => {
    const { deps, hardPurgeTags } = makeDeps();
    purgeOnDemandPath("/", "", deps);
    expect(hardPurgeTags).toHaveBeenCalledWith(["_AMPLIFY_/"]);
  });

  it("purges the same tag for a _next/data sibling as its HTML page", () => {
    const { deps, hardPurgeTags } = makeDeps();
    purgeOnDemandPath("/_next/data/BUILD_ID/blog/1.json", "", deps);
    expect(hardPurgeTags).toHaveBeenCalledWith(["_AMPLIFY_/blog/1"]);
  });

  it("strips a configured basePath before deriving the tag", () => {
    const { deps, hardPurgeTags } = makeDeps();
    purgeOnDemandPath("/app/isr", "/app", deps);
    expect(hardPurgeTags).toHaveBeenCalledWith(["_AMPLIFY_/isr"]);
  });

  it("strips a trailing slash so it byte-matches the serve-side stamp", () => {
    const { deps, hardPurgeTags } = makeDeps();
    purgeOnDemandPath("/isr/", "", deps);
    expect(hardPurgeTags).toHaveBeenCalledWith(["_AMPLIFY_/isr"]);
  });
});

// The installer is injected verbatim into server.js and run at module load in
// the compute process. These tests run it through `new Function(...)` against a
// fake `globalThis` carrying the Next router-server registry and the Amplify purge
// global, mirroring the harness in pages-cache-tag.test.ts. The registry entry's
// `.revalidate` is the seam Next's on-demand `res.revalidate()` funnels through
// (internalRevalidate({ urlPath, headers, opts }) -> registry entry.revalidate),
// UPSTREAM of the render and its ResponseCache coalescing.
describe("buildOnDemandPurgeInstaller", () => {
  function makeFakeGlobal(purgeSpy: (...a: any[]) => any) {
    const fakeGlobal: any = {
      __amplifyPurge: {
        hardPurgeTags: purgeSpy,
      },
    };
    return fakeGlobal;
  }

  function runInstaller(
    fakeGlobal: any,
    installer = buildOnDemandPurgeInstaller(""),
  ): void {
    const fakeRequire = (mod: string) => {
      throw new Error(`unexpected require(${mod})`);
    };
    // eslint-disable-next-line no-new-func
    new Function("require", "globalThis", installer)(fakeRequire, fakeGlobal);
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("wraps a registry entry so entry.revalidate fires the purge once and still calls the original", async () => {
    const purgeSpy = vi.fn(() => Promise.resolve());
    const origRevalidate = vi.fn(async () => "orig-result");
    const fakeGlobal = makeFakeGlobal(purgeSpy);
    fakeGlobal[ROUTER_SERVER_METHODS_SYMBOL] = {
      ".": { revalidate: origRevalidate },
    };

    runInstaller(fakeGlobal);

    const entry = fakeGlobal[ROUTER_SERVER_METHODS_SYMBOL]["."];
    const result = await entry.revalidate({
      urlPath: "/isr",
      headers: { "x-prerender-revalidate": "pm" },
      opts: {},
    });

    expect(purgeSpy).toHaveBeenCalledTimes(1);
    expect(purgeSpy).toHaveBeenCalledWith(["_AMPLIFY_/isr"]);
    expect(origRevalidate).toHaveBeenCalledTimes(1);
    expect(result).toBe("orig-result");
  });

  it("does not fire the purge when the registry entry.revalidate is never invoked (a concurrent in-flight render never reaches it)", () => {
    const purgeSpy = vi.fn();
    const origRevalidate = vi.fn(async () => undefined);
    const fakeGlobal = makeFakeGlobal(purgeSpy);
    fakeGlobal[ROUTER_SERVER_METHODS_SYMBOL] = {
      ".": { revalidate: origRevalidate },
    };

    runInstaller(fakeGlobal);

    // A concurrent in-flight render (e.g. a cache-miss request) enters
    // ResponseCache via the in-process responseGenerator and never touches the
    // registry entry the wrapper hooks. Modeled here by never invoking
    // entry.revalidate: the purge stays silent.
    expect(purgeSpy).not.toHaveBeenCalled();
  });

  it("wraps a directory entry added to the registry AFTER install (Proxy set-trap)", async () => {
    const purgeSpy = vi.fn(() => Promise.resolve());
    const fakeGlobal = makeFakeGlobal(purgeSpy);
    fakeGlobal[ROUTER_SERVER_METHODS_SYMBOL] = {};

    runInstaller(fakeGlobal);

    const origRevalidate = vi.fn(async () => undefined);
    fakeGlobal[ROUTER_SERVER_METHODS_SYMBOL]["late"] = {
      revalidate: origRevalidate,
    };

    await fakeGlobal[ROUTER_SERVER_METHODS_SYMBOL]["late"].revalidate({
      urlPath: "/isr",
      headers: { "x-prerender-revalidate": "pm" },
      opts: {},
    });

    expect(purgeSpy).toHaveBeenCalledTimes(1);
    expect(purgeSpy).toHaveBeenCalledWith(["_AMPLIFY_/isr"]);
    expect(origRevalidate).toHaveBeenCalledTimes(1);
  });

  it("still calls the original revalidate when the purge itself throws (never blocks the flow)", async () => {
    const purgeSpy = vi.fn(() => {
      throw new Error("purge boom");
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const origRevalidate = vi.fn(async () => "orig-result");
    const fakeGlobal = makeFakeGlobal(purgeSpy);
    fakeGlobal[ROUTER_SERVER_METHODS_SYMBOL] = {
      ".": { revalidate: origRevalidate },
    };

    runInstaller(fakeGlobal);

    const entry = fakeGlobal[ROUTER_SERVER_METHODS_SYMBOL]["."];
    const result = await entry.revalidate({
      urlPath: "/isr",
      headers: {},
      opts: {},
    });

    expect(result).toBe("orig-result");
    expect(origRevalidate).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalled();
  });

  it("swallows an async purge rejection and still calls the original (unhandled-rejection guard)", async () => {
    const purgeSpy = vi.fn(() => Promise.reject(new Error("async boom")));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const origRevalidate = vi.fn(async () => "orig-result");
    const fakeGlobal = makeFakeGlobal(purgeSpy);
    fakeGlobal[ROUTER_SERVER_METHODS_SYMBOL] = {
      ".": { revalidate: origRevalidate },
    };

    runInstaller(fakeGlobal);

    const entry = fakeGlobal[ROUTER_SERVER_METHODS_SYMBOL]["."];
    const result = await entry.revalidate({
      urlPath: "/isr",
      headers: {},
      opts: {},
    });

    expect(result).toBe("orig-result");
    expect(origRevalidate).toHaveBeenCalledTimes(1);
    // A macrotask turn drains the microtask queue, so the fire-and-forget
    // rejected purge promise has settled and its .catch has run before we assert.
    await new Promise((r) => setTimeout(r, 0));
    expect(errorSpy).toHaveBeenCalled();
  });

  it("installs the wrapper even when __amplifyPurge is absent at boot, then purges once it appears at revalidate time (boot-order race)", async () => {
    const origRevalidate = vi.fn(async () => "orig-result");
    // Next loads the cache-handler module (which sets globalThis.__amplifyPurge)
    // lazily on the first request, ~184ms after this IIFE runs at boot. Install
    // must not depend on the global being present yet.
    const fakeGlobal: any = {};
    fakeGlobal[ROUTER_SERVER_METHODS_SYMBOL] = {
      ".": { revalidate: origRevalidate },
    };

    expect(() => runInstaller(fakeGlobal)).not.toThrow();

    const entry = fakeGlobal[ROUTER_SERVER_METHODS_SYMBOL]["."];
    expect(entry.__amplifyOnDemandPurgeWrapped).toBe(true);

    const purgeSpy = vi.fn(() => Promise.resolve());
    fakeGlobal.__amplifyPurge = { hardPurgeTags: purgeSpy };

    const result = await entry.revalidate({
      urlPath: "/isr",
      headers: { "x-prerender-revalidate": "pm" },
      opts: {},
    });

    expect(purgeSpy).toHaveBeenCalledTimes(1);
    expect(purgeSpy).toHaveBeenCalledWith(["_AMPLIFY_/isr"]);
    expect(origRevalidate).toHaveBeenCalledTimes(1);
    expect(result).toBe("orig-result");
  });

  it("warns and skips the purge (without throwing) when __amplifyPurge is still unavailable at revalidate time", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const origRevalidate = vi.fn(async () => "orig-result");
    const fakeGlobal: any = {};
    fakeGlobal[ROUTER_SERVER_METHODS_SYMBOL] = {
      ".": { revalidate: origRevalidate },
    };

    runInstaller(fakeGlobal);

    const entry = fakeGlobal[ROUTER_SERVER_METHODS_SYMBOL]["."];
    expect(entry.__amplifyOnDemandPurgeWrapped).toBe(true);

    const result = await entry.revalidate({
      urlPath: "/isr",
      headers: {},
      opts: {},
    });

    expect(result).toBe("orig-result");
    expect(origRevalidate).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalled();
  });

  it("is idempotent: a second install does not double-wrap the registry entry", async () => {
    const purgeSpy = vi.fn(() => Promise.resolve());
    const origRevalidate = vi.fn(async () => undefined);
    const fakeGlobal = makeFakeGlobal(purgeSpy);
    fakeGlobal[ROUTER_SERVER_METHODS_SYMBOL] = {
      ".": { revalidate: origRevalidate },
    };

    runInstaller(fakeGlobal);
    runInstaller(fakeGlobal);

    await fakeGlobal[ROUTER_SERVER_METHODS_SYMBOL]["."].revalidate({
      urlPath: "/isr",
      headers: { "x-prerender-revalidate": "pm" },
      opts: {},
    });

    expect(purgeSpy).toHaveBeenCalledTimes(1);
  });
});

describe("buildOnDemandPurgeInstaller - serialized helper binding", () => {
  // The purge tag must be derived from the SAME serialized pagePathFromUrl the
  // serve side stamps with, so the injected IIFE binds it to a local var (as
  // buildPagesCacheTagInstaller does). This guards against the esbuild keepNames /
  // minify-rename failure mode and proves the single source of truth for the
  // canonicalization.
  it("binds the serialized pagePathFromUrl helper to a local var", () => {
    const installer = buildOnDemandPurgeInstaller("");
    expect(installer).toContain("var pagePathFromUrl = (");
  });
});

// Injection-wiring test for the compute_generator seam, folded into this file so
// the on-demand-purge port stays self-contained (opennext has no
// compute_generator.test.ts). Exercises the real appendOnDemandPurgeWrapper
// against a real server.js in a temp directory (fs is not mocked in this
// describe), verifying the installer is appended, basePath is baked in, the
// append is idempotent, a missing server.js throws, and the purge IIFE coexists
// with the Pages Router serve-side cache-tag stamp IIFE.
describe("appendOnDemandPurgeWrapper - server.js injection", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "amplify-on-demand-purge-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("appends the installer IIFE to the end of server.js, preserving the original", () => {
    const serverJsPath = path.join(tmpDir, "server.js");
    const originalServer = "startServer(serverOptions).catch(() => {})";
    fs.writeFileSync(serverJsPath, originalServer);

    appendOnDemandPurgeWrapper(tmpDir, "");

    const out = fs.readFileSync(serverJsPath, "utf-8");
    expect(out.startsWith(originalServer)).toBe(true);
    expect(out).toContain("__amplifyOnDemandPurgeInstalled");
    // Leading `;` after the original statement guards ASI on the append seam.
    expect(out).toContain("\n;(function () {");
  });

  it("bakes basePath into the appended installer as a build-time constant", () => {
    const serverJsPath = path.join(tmpDir, "server.js");
    fs.writeFileSync(serverJsPath, "startServer()");

    appendOnDemandPurgeWrapper(tmpDir, "/app");

    const out = fs.readFileSync(serverJsPath, "utf-8");
    expect(out).toContain('var BASE_PATH = "/app"');
  });

  it("is idempotent: a second append does not duplicate the wrapper", () => {
    const serverJsPath = path.join(tmpDir, "server.js");
    fs.writeFileSync(serverJsPath, "startServer()");

    appendOnDemandPurgeWrapper(tmpDir, "");
    appendOnDemandPurgeWrapper(tmpDir, "");

    const out = fs.readFileSync(serverJsPath, "utf-8");
    const occurrences =
      out.split("__amplifyOnDemandPurgeInstalled = true").length - 1;
    expect(occurrences).toBe(1);
  });

  it("throws when server.js is not present in the compute package", () => {
    expect(() => appendOnDemandPurgeWrapper(tmpDir, "")).toThrow(
      /standalone server\.js not found/,
    );
  });

  // Composition guard: injectIsrCacheHandler appends TWO EOF IIFEs to the same
  // server.js (the Pages Router serve-side cache-tag stamp, then this on-demand purge). Both must
  // survive alongside the mid-file config patch, and the purge IIFE must land
  // after the stamp IIFE (registry is populated by the trailing startServer).
  it("composes via injectIsrCacheHandler: the stamp IIFE and the on-demand purge IIFE both land at EOF", () => {
    const serverJsPath = path.join(tmpDir, "server.js");
    const originalServer = [
      'const nextConfig = { basePath: "" };',
      "process.env.__NEXT_PRIVATE_STANDALONE_CONFIG = JSON.stringify(nextConfig)",
      'const serverOptions = { dir: ".", port: 3000 };',
      "startServer(serverOptions).catch((err) => {",
      "  console.error(err);",
      "  process.exit(1);",
      "})",
    ].join("\n");
    fs.writeFileSync(serverJsPath, originalServer);

    // appBuildOutputPath has no .next, so hasCustomerCacheHandler is false and
    // readBasePath is "". "15.0.0" is inside this adapter's Next 14.2-16.1 range
    // (no >= 16.2 early return), so the full inject path runs.
    injectIsrCacheHandler(tmpDir, path.join(tmpDir, "app-build"), "15.0.0");

    const out = fs.readFileSync(serverJsPath, "utf-8");

    // Both EOF IIFEs are present.
    expect(out).toContain("__amplifyPagesCacheTag");
    expect(out).toContain("__amplifyOnDemandPurgeInstalled");

    // The mid-file cacheHandler patch survives too.
    expect(out).toContain("nextConfig.cacheHandler");
    expect(out).toContain("startServer(serverOptions)");

    // Ordering: config patch, then the stamp IIFE, then the on-demand purge IIFE.
    expect(out.indexOf("nextConfig.cacheHandler")).toBeLessThan(
      out.indexOf("__amplifyPagesCacheTag"),
    );
    expect(out.indexOf("__amplifyPagesCacheTag")).toBeLessThan(
      out.indexOf("__amplifyOnDemandPurgeInstalled"),
    );
  });
});
