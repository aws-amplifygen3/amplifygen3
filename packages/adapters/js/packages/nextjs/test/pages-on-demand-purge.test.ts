import { describe, it, expect, vi, afterEach } from "vitest";
import {
  purgeOnDemandPath,
  buildOnDemandPurgeInstaller,
  ROUTER_SERVER_METHODS_SYMBOL,
} from "../src/runtime/pages-on-demand-purge.js";
import { AMPLIFY_TAG_PREFIX } from "../src/runtime/pages-cache-tag.js";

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

// The installer is injected verbatim into server.cjs and run at module load in
// the compute process. These tests run it through `new Function(...)` against a
// fake `globalThis` carrying the Next router-server registry and the Amplify purge
// global, mirroring the harnesses in cache-handler-config.test.ts and
// pages-cache-tag.test.ts. The registry entry's `.revalidate` is the seam Next's
// on-demand `res.revalidate()` funnels through (internalRevalidate({ urlPath,
// headers, opts }) -> registry entry.revalidate), UPSTREAM of the render and its
// ResponseCache coalescing.
describe("buildOnDemandPurgeInstaller", () => {
  function makeFakeGlobal(purgeSpy: (...a: any[]) => any) {
    const fakeGlobal: any = {
      __amplifyPurge: {
        hardPurgeTags: purgeSpy,
        loadPreviewModeId: () => "pm",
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
