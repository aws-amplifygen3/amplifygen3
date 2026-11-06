import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

// Only the logger is mocked so importing compute_generator stays quiet. node:fs
// is kept REAL: the drift guard reads isr-cache-handler.cjs from disk and the
// injection-wiring test exercises appendPagesCacheTagWrapper against a real
// server.js in a temp directory.
vi.mock("@opennextjs/aws/logger.js", () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import {
  pagePathFromUrl,
  prepareCacheTagsForStamp,
  buildPagesCacheTagInstaller,
  AMPLIFY_CACHE_TAGS_HEADER,
  NEXT_CACHE_HEADER,
  AMPLIFY_TAG_PREFIX,
  TAG_DISALLOW_PATTERN,
  MAX_TAG_LENGTH,
  MAX_TAG_COUNT,
} from "../../src/opennext/runtime/pages-cache-tag.js";
import {
  appendPagesCacheTagWrapper,
  injectIsrCacheHandler,
} from "../../src/opennext/adapter/compute_generator.js";

const ISR_CJS_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "src",
  "opennext",
  "runtime",
  "isr-cache-handler.cjs",
);

// Drives the REAL purge sanitize. isr-cache-handler.cjs exports only
// `CacheHandler` (its `prepareCacheTagsForPurge` is module-private), but `set()` calls that
// same `prepareCacheTagsForPurge` and writes the joined result to the amplify header
// (isr-cache-handler.cjs #L257): the exact string the on-demand purge
// emits for a page. Passing one raw tag returns what the purge produces for it,
// so the parity assertions compare the stamp against the ACTUAL purge output,
// not a re-implementation of the stamp.
async function purgeHeaderFor(rawTag: string): Promise<string> {
  const CacheHandler = createRequire(import.meta.url)(ISR_CJS_PATH);
  const data: { headers: Record<string, string> } = {
    headers: { "x-next-cache-tags": rawTag },
  };
  await new CacheHandler().set("k", data);
  return data.headers[AMPLIFY_CACHE_TAGS_HEADER] ?? "";
}

// Drives the REAL purge sanitize and returns the kept-tag ARRAY (not the joined
// header), so the skip-decision drift guard can compare it element-for-element
// against prepareCacheTagsForStamp. An empty result means every tag was dropped.
async function purgeArrayFor(rawTags: string): Promise<string[]> {
  const header = await purgeHeaderFor(rawTags);
  return header === "" ? [] : header.split(",");
}

describe("pagePathFromUrl", () => {
  it("returns a plain page path unchanged", () => {
    expect(pagePathFromUrl("/isr")).toBe("/isr");
  });

  it("returns a nested (dynamic-resolved) page path unchanged", () => {
    expect(pagePathFromUrl("/blog/hello")).toBe("/blog/hello");
  });

  it("strips the query string", () => {
    expect(pagePathFromUrl("/isr?foo=bar&baz=1")).toBe("/isr");
  });

  it("maps a _next/data JSON sibling to its HTML page path", () => {
    expect(pagePathFromUrl("/_next/data/BUILD_ID/isr.json")).toBe("/isr");
  });

  it("maps a nested _next/data JSON sibling to its nested page path", () => {
    expect(pagePathFromUrl("/_next/data/abc123/blog/hello.json")).toBe(
      "/blog/hello",
    );
  });

  it("maps the _next/data index JSON to the root path", () => {
    expect(pagePathFromUrl("/_next/data/BUILD_ID/index.json")).toBe("/");
  });

  it("strips the query string from a _next/data URL before mapping", () => {
    expect(
      pagePathFromUrl("/_next/data/BUILD_ID/isr.json?__nextDataReq=1"),
    ).toBe("/isr");
  });

  it("returns the root path unchanged", () => {
    expect(pagePathFromUrl("/")).toBe("/");
  });

  it("returns the path as-is when url is missing", () => {
    expect(pagePathFromUrl(undefined as unknown as string)).toBe("/");
    expect(pagePathFromUrl("")).toBe("/");
  });

  // trailingSlash: true canonicalizes the HTML URL with a trailing slash
  // (`/isr/`) while the inner `_next/data` path never carries one (`/isr`).
  // Both must collapse to the same `/isr` so the HTML and data tags match.
  describe("trailingSlash normalization", () => {
    it("strips a trailing slash from an HTML page path", () => {
      expect(pagePathFromUrl("/isr/")).toBe("/isr");
    });

    it("maps the data sibling to the same path as the trailing-slash HTML", () => {
      expect(pagePathFromUrl("/_next/data/BUILD_ID/isr.json")).toBe("/isr");
    });

    it("strips a trailing slash from a nested page path", () => {
      expect(pagePathFromUrl("/blog/hello/")).toBe("/blog/hello");
    });

    it("leaves the root path as `/` (does not strip the only slash)", () => {
      expect(pagePathFromUrl("/")).toBe("/");
    });
  });

  // basePath (e.g. `/app`) prefixes BOTH the HTML route and the `_next/data`
  // route (the routing manifest wraps the data pattern via prependBasePath), so
  // it must be stripped before the data regex and before returning, otherwise
  // the data URL never matches and the tags diverge.
  describe("basePath stripping", () => {
    it("strips basePath from an HTML page path", () => {
      expect(pagePathFromUrl("/app/isr", "/app")).toBe("/isr");
    });

    it("strips basePath from a data URL so it matches and aligns with the HTML", () => {
      expect(pagePathFromUrl("/app/_next/data/BUILD_ID/isr.json", "/app")).toBe(
        "/isr",
      );
    });

    it("maps the basePath root itself to `/`", () => {
      expect(pagePathFromUrl("/app", "/app")).toBe("/");
    });

    it("leaves a path that is not under basePath unchanged", () => {
      // `/application` shares a prefix with `/app` but is not under it (no `/`
      // boundary), so it must not be stripped.
      expect(pagePathFromUrl("/application", "/app")).toBe("/application");
    });
  });

  it("strips basePath and a trailing slash together (basePath + trailingSlash)", () => {
    expect(pagePathFromUrl("/app/isr/", "/app")).toBe("/isr");
  });
});

describe("tag constants", () => {
  it("uses the x-amplify-cache-tags header name", () => {
    expect(AMPLIFY_CACHE_TAGS_HEADER).toBe("x-amplify-cache-tags");
  });

  it("keys off the x-nextjs-cache header", () => {
    expect(NEXT_CACHE_HEADER).toBe("x-nextjs-cache");
  });

  it("uses the _AMPLIFY_ tag prefix", () => {
    expect(AMPLIFY_TAG_PREFIX).toBe("_AMPLIFY_");
  });

  // isr-cache-handler.cjs is a hand-authored CommonJS module copied verbatim
  // into the compute (it cannot import this TS constant at runtime), so it
  // defines its own `AMPLIFY_CACHE_TAGS_HEADER` literal. App Router (the .cjs) and
  // Pages Router (this module) MUST emit the identical header name or a purged
  // App Router tag and an un-purgeable Pages Router tag would diverge. This
  // guards the two literals against silent drift. (There is no AMPLIFY_TAG_PREFIX
  // drift guard: the OpenNext isr-cache-handler.cjs carries no `_AMPLIFY_` literal,
  // it only re-emits x-next-cache-tags as x-amplify-cache-tags.)
  it("matches the AMPLIFY_CACHE_TAGS_HEADER literal in isr-cache-handler.cjs", () => {
    const cjsSource = fs.readFileSync(ISR_CJS_PATH, "utf-8");
    const match = cjsSource.match(/AMPLIFY_CACHE_TAGS_HEADER\s*=\s*"([^"]+)"/);
    expect(
      match,
      "AMPLIFY_CACHE_TAGS_HEADER not found in isr-cache-handler.cjs",
    ).not.toBeNull();
    expect(match![1]).toBe(AMPLIFY_CACHE_TAGS_HEADER);
  });

  // The stamp replicates the purge's sanitize (strip + truncate + cap), so all
  // three sanitize constants must byte-match the .cjs literals or the stamped
  // cache key diverges from the purged tag and the exact-string purge misses.
  // isr-cache-handler.cjs is copied verbatim into the compute and cannot import
  // these constants, so it defines its own literals. These guard against drift.
  it("matches the TAG_DISALLOW_PATTERN literal in isr-cache-handler.cjs", () => {
    const cjsSource = fs.readFileSync(ISR_CJS_PATH, "utf-8");
    const match = cjsSource.match(
      /TAG_DISALLOW_PATTERN\s*=\s*(\/[^;]+\/[a-z]*)/,
    );
    expect(
      match,
      "TAG_DISALLOW_PATTERN not found in isr-cache-handler.cjs",
    ).not.toBeNull();
    expect(match![1]).toBe(TAG_DISALLOW_PATTERN.toString());
  });

  it("matches the MAX_TAG_LENGTH literal in isr-cache-handler.cjs", () => {
    const cjsSource = fs.readFileSync(ISR_CJS_PATH, "utf-8");
    const match = cjsSource.match(/MAX_TAG_LENGTH\s*=\s*(\d+)/);
    expect(
      match,
      "MAX_TAG_LENGTH not found in isr-cache-handler.cjs",
    ).not.toBeNull();
    expect(Number(match![1])).toBe(MAX_TAG_LENGTH);
  });

  it("matches the MAX_TAG_COUNT literal in isr-cache-handler.cjs", () => {
    const cjsSource = fs.readFileSync(ISR_CJS_PATH, "utf-8");
    const match = cjsSource.match(/MAX_TAG_COUNT\s*=\s*(\d+)/);
    expect(
      match,
      "MAX_TAG_COUNT not found in isr-cache-handler.cjs",
    ).not.toBeNull();
    expect(Number(match![1])).toBe(MAX_TAG_COUNT);
  });

  // Matching the pattern LITERAL is necessary but not sufficient: the two sites
  // must also make the byte-identical detect-warn-skip DECISION. A skipped stamp
  // paired with a non-skipped purge (or vice versa) reintroduces the exact
  // stamp-vs-purge desync a prior change fixed. Feed both the REAL purge sanitize and
  // prepareCacheTagsForStamp the same mixed input and assert identical kept/skipped
  // output, covering `#` (App revalidateTag string) and a unicode slug (Pages
  // path-derived).
  it("makes the same skip decision as the REAL purge across a mixed input set", async () => {
    const mixed = "clean,hello#world,café,foo@bar,valid-tag_1/path";
    const stampKept = prepareCacheTagsForStamp(
      mixed,
      TAG_DISALLOW_PATTERN,
      MAX_TAG_LENGTH,
      MAX_TAG_COUNT,
    );
    const purgeKept = await purgeArrayFor(mixed);
    expect(stampKept).toEqual(purgeKept);
    // And it is the expected decision: the two dirty tags are dropped whole.
    expect(stampKept).toEqual(["clean", "foo@bar", "valid-tag_1/path"]);
  });

  // The stamp-side drop warning must name WHICH char tripped the skip, mirroring
  // the purge side, so an operator reading server.js logs knows why a tag dropped.
  it("names the offending char in the stamp-side drop warning", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    prepareCacheTagsForStamp(
      "hello#world,café",
      TAG_DISALLOW_PATTERN,
      MAX_TAG_LENGTH,
      MAX_TAG_COUNT,
    );
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('disallowed character(s) "#"'),
    );
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('disallowed character(s) "é"'),
    );
    warnSpy.mockRestore();
  });
});

describe("buildPagesCacheTagInstaller", () => {
  const installer = buildPagesCacheTagInstaller();

  it("references the http.ServerResponse prototype and both writeHead and end", () => {
    expect(installer).toContain("ServerResponse");
    expect(installer).toContain("writeHead");
    expect(installer).toContain("end");
  });

  it("guards on the keying header presence and the absence guard", () => {
    expect(installer).toContain(NEXT_CACHE_HEADER);
    expect(installer).toContain(AMPLIFY_CACHE_TAGS_HEADER);
  });

  it("embeds the tag prefix", () => {
    expect(installer).toContain(AMPLIFY_TAG_PREFIX);
  });

  it("bakes all three sanitize constants so the stamp replicates the purge", () => {
    expect(installer).toContain(TAG_DISALLOW_PATTERN.toString());
    expect(installer).toContain(`var MAX_TAG_LENGTH = ${MAX_TAG_LENGTH}`);
    expect(installer).toContain(`var MAX_TAG_COUNT = ${MAX_TAG_COUNT}`);
  });

  // A minimal fake `http.ServerResponse` whose `writeHead`/`end` record the
  // arguments, `this`, and return value they were called with, so tests can
  // assert the monkeypatch forwards faithfully. Each instance tracks the
  // originals it was constructed against to verify re-install does not re-wrap.
  function makeFakeServerResponseClass() {
    class FakeServerResponse {
      headersSent = false;
      req: { url: string };
      private headers: Record<string, string | undefined> = {};
      private headerCalls: Array<[string, any]> = [];
      constructor(url: string) {
        this.req = { url };
      }
      getHeader(name: string) {
        return this.headers[name.toLowerCase()];
      }
      setHeader(name: string, value: any) {
        this.headers[name.toLowerCase()] = value;
        this.headerCalls.push([name.toLowerCase(), value]);
      }
      // seed a header without going through the monkeypatch tracking
      seed(name: string, value: string) {
        this.headers[name.toLowerCase()] = value;
      }
      writeHead(...args: any[]) {
        // Return a sentinel that includes the call shape so the patched wrapper
        // can be checked for forwarding args/this and returning the original's
        // value unchanged.
        return { method: "writeHead", self: this, args };
      }
      end(...args: any[]) {
        return { method: "end", self: this, args };
      }
      stampedTag() {
        return this.getHeader(AMPLIFY_CACHE_TAGS_HEADER);
      }
    }
    return FakeServerResponse;
  }

  // The installer is injected verbatim into server.js. Run it against a minimal
  // fake `http` module to verify the monkeypatch stamps the tag on an ISR/SSG
  // response and abstains otherwise. This is the behavioral contract the
  // deployed compute relies on. Pass an existing `ServerResponse` class to
  // install over the SAME prototype a second time (exercising the
  // `__amplifyPagesCacheTag` re-install guard).
  function runInstaller(existingClass?: any): {
    ServerResponse: any;
  } {
    const ServerResponse = existingClass ?? makeFakeServerResponseClass();
    const fakeHttp = { ServerResponse };
    const fakeRequire = (mod: string) => {
      if (mod === "http") return fakeHttp;
      throw new Error(`unexpected require(${mod})`);
    };
    // eslint-disable-next-line no-new-func
    new Function("require", installer)(fakeRequire);
    return { ServerResponse };
  }

  it("stamps _AMPLIFY_/<path> on an ISR/SSG response (x-nextjs-cache present, amplify tag absent)", () => {
    const { ServerResponse } = runInstaller();
    const res: any = new ServerResponse("/isr");
    res.seed(NEXT_CACHE_HEADER, "HIT");
    res.writeHead(200);
    expect(res.stampedTag()).toBe("_AMPLIFY_/isr");
  });

  it("stamps via the _next/data sibling path mapping", () => {
    const { ServerResponse } = runInstaller();
    const res: any = new ServerResponse("/_next/data/BUILD_ID/isr.json");
    res.seed(NEXT_CACHE_HEADER, "STALE");
    res.end();
    expect(res.stampedTag()).toBe("_AMPLIFY_/isr");
  });

  // Widened allow-set: a dotted slug now survives on both the stamp and the
  // purge (the dot is in the downstream charset), so two distinct dotted paths
  // no longer collapse to one over-purging cache key.
  it("keeps a dotted slug so distinct paths do not collide", () => {
    const { ServerResponse } = runInstaller();
    const res: any = new ServerResponse("/blog/my.post");
    res.seed(NEXT_CACHE_HEADER, "HIT");
    res.writeHead(200);
    expect(res.stampedTag()).toBe("_AMPLIFY_/blog/my.post");
  });

  // Allow-set widening guard: a path built from the chars newly admitted to the
  // downstream charset (`.` `:` `+` `@` `=` `~`) survives the stamp unchanged.
  // Under the old narrow set every one of these was stripped, collapsing
  // distinct paths onto a shared cache key.
  it("keeps the newly-allowed downstream chars in the stamped tag", () => {
    const { ServerResponse } = runInstaller();
    const res: any = new ServerResponse("/p/a.b:c+d@e=f~g");
    res.seed(NEXT_CACHE_HEADER, "HIT");
    res.writeHead(200);
    expect(res.stampedTag()).toBe("_AMPLIFY_/p/a.b:c+d@e=f~g");
  });

  // Space/% parity: the adapter emits the tag RAW on both the stamp and the
  // purge. This drives the purge side through the REAL isr-cache-handler.cjs
  // sanitize (via purgeHeaderFor) and asserts the two adapter sides agree for a
  // tag carrying a space and a `%`. Downstream percent-encoding is out of adapter
  // scope, so this asserts adapter-side agreement, not the `%20`/`%25` cache key.
  it("stamp byte-matches the REAL purge for a space/% tag (adapter emits raw)", async () => {
    const { ServerResponse } = runInstaller();
    const url = "/a b%c";
    const res: any = new ServerResponse(url);
    res.seed(NEXT_CACHE_HEADER, "HIT");
    res.writeHead(200);
    const expected = await purgeHeaderFor(
      AMPLIFY_TAG_PREFIX + pagePathFromUrl(url),
    );
    expect(res.stampedTag()).toBe(expected);
    expect(res.stampedTag()).toBe("_AMPLIFY_/a b%c");
  });

  // Full-parity guard. The stamp must equal what the REAL purge sanitize emits
  // for the same page across every step it runs: comma-split, char-strip,
  // 256-truncate, dedupe, 128-cap. `purgeHeaderFor` drives the actual
  // isr-cache-handler.cjs sanitize (not a re-implementation of the stamp), so a
  // future change to the purge's split/truncate/cap/dedupe breaks this test
  // unless the stamp changes identically. Each url below exercises one step.
  it("byte-matches the REAL purge sanitize across every sanitize step", async () => {
    const longSlug = "z".repeat(300); // > MAX_TAG_LENGTH: truncate step
    const capSlug = Array.from({ length: 200 }, (_, i) => `t${i}`).join(","); // > MAX_TAG_COUNT: cap step
    const urls = [
      "/blog/a#b", // dropped whole: `#` is outside the downstream charset
      "/blog/my.post", // kept: dot is in the widened allow-set
      "/a b c", // kept: space is in the widened allow-set
      "/x:y", // kept: colon is in the widened allow-set
      "/a%b", // kept: percent is in the widened allow-set
      "/products/a,b", // comma-split into two cache keys
      "/p,x,x", // dedupe collapses the repeated tail segment
      `/${longSlug}`,
      `/${capSlug}`,
    ];
    const { ServerResponse } = runInstaller();
    for (const url of urls) {
      const res: any = new ServerResponse(url);
      res.seed(NEXT_CACHE_HEADER, "HIT");
      res.writeHead(200);
      const expected = await purgeHeaderFor(
        AMPLIFY_TAG_PREFIX + pagePathFromUrl(url),
      );
      expect(res.stampedTag(), `parity mismatch for ${url}`).toBe(expected);
    }
  });

  it("does not stamp when x-nextjs-cache is absent (SSR / fully static)", () => {
    const { ServerResponse } = runInstaller();
    const res: any = new ServerResponse("/api/thing");
    res.writeHead(200);
    expect(res.stampedTag()).toBeUndefined();
  });

  it("does not clobber an existing x-amplify-cache-tags (App Router already emitted)", () => {
    const { ServerResponse } = runInstaller();
    const res: any = new ServerResponse("/app-route");
    res.seed(NEXT_CACHE_HEADER, "HIT");
    res.seed(AMPLIFY_CACHE_TAGS_HEADER, "app-tag");
    res.writeHead(200);
    expect(res.stampedTag()).toBe("app-tag");
  });

  it("does not stamp once headers have been sent (writeHead)", () => {
    const { ServerResponse } = runInstaller();
    const res: any = new ServerResponse("/isr");
    res.seed(NEXT_CACHE_HEADER, "HIT");
    res.headersSent = true;
    res.writeHead(200);
    expect(res.stampedTag()).toBeUndefined();
  });

  it("does not stamp once headers have been sent (end)", () => {
    const { ServerResponse } = runInstaller();
    const res: any = new ServerResponse("/isr");
    res.seed(NEXT_CACHE_HEADER, "HIT");
    res.headersSent = true;
    res.end();
    expect(res.stampedTag()).toBeUndefined();
  });

  it("calling writeHead twice does not re-stamp or change the tag", () => {
    const { ServerResponse } = runInstaller();
    const res: any = new ServerResponse("/isr");
    res.seed(NEXT_CACHE_HEADER, "HIT");
    res.writeHead(200);
    res.writeHead(200);
    expect(res.stampedTag()).toBe("_AMPLIFY_/isr");
  });

  it("forwards arguments, preserves `this`, and returns the original's value (writeHead and end)", () => {
    const { ServerResponse } = runInstaller();
    const res: any = new ServerResponse("/isr");

    // The originals (see makeFakeServerResponseClass) return a sentinel that
    // captures the args and `this` they observed. Next.js calls
    // writeHead(status, headers) and chains on the returned response, so a
    // dropped `.apply(this, arguments)` or missing `return` must fail here.
    const headers = { "x-test": "1" };
    const writeHeadResult = res.writeHead(204, headers);
    expect(writeHeadResult.method).toBe("writeHead");
    expect(writeHeadResult.self).toBe(res);
    expect(writeHeadResult.args).toEqual([204, headers]);

    const endResult = res.end("body", "utf-8");
    expect(endResult.method).toBe("end");
    expect(endResult.self).toBe(res);
    expect(endResult.args).toEqual(["body", "utf-8"]);
  });

  it("is idempotent: a second install over the same prototype does not re-wrap writeHead/end", () => {
    const { ServerResponse } = runInstaller();
    const writeHeadAfterFirst = ServerResponse.prototype.writeHead;
    const endAfterFirst = ServerResponse.prototype.end;

    // Install again over the SAME class. The module-level
    // `__amplifyPagesCacheTag` guard must short-circuit, leaving the already
    // patched writeHead/end functions untouched (no wrapper-over-wrapper).
    runInstaller(ServerResponse);
    expect(ServerResponse.prototype.writeHead).toBe(writeHeadAfterFirst);
    expect(ServerResponse.prototype.end).toBe(endAfterFirst);

    // And behavior is still correct after the no-op second install.
    const res: any = new ServerResponse("/isr");
    res.seed(NEXT_CACHE_HEADER, "HIT");
    res.writeHead(200);
    expect(res.stampedTag()).toBe("_AMPLIFY_/isr");
  });
});

describe("buildPagesCacheTagInstaller - serialized helper binding", () => {
  // The injected IIFE binds the serialized helper to a local var and calls it
  // through that var, so it must not depend on the function's source name. This
  // is the regression guard for the esbuild keepNames / minify-rename failure
  // mode: even an anonymous or renamed function expression must still be called.
  it("calls the serialized helper through a local binding, not by source name", () => {
    const installer = buildPagesCacheTagInstaller();
    expect(installer).toContain("var pagePathFromUrl = (");
  });
});

describe("buildPagesCacheTagInstaller - fail-safe install", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // A structural failure inside the IIFE (here: require("http") throwing) must
  // be swallowed so it never throws out of require("server.js") and crashes
  // server boot. It must also surface via console.warn for observability,
  // mirroring how isr-cache-handler.cjs logs its own failures.
  it("self-disables and warns instead of throwing when install fails structurally", () => {
    const installer = buildPagesCacheTagInstaller();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const throwingRequire = (mod: string) => {
      throw new Error(`boom: cannot require ${mod}`);
    };

    expect(() => {
      // eslint-disable-next-line no-new-func
      new Function("require", installer)(throwingRequire);
    }).not.toThrow();

    expect(warn).toHaveBeenCalledWith(
      "[amplify-pages-cache-tag] install failed:",
      "boom: cannot require http",
    );
  });
});

// Injection-wiring test for the compute_generator seam, folded into this file so
// the serve-side stamp port stays self-contained. Exercises the real
// appendPagesCacheTagWrapper against a real server.js in a temp directory (fs is
// not mocked in this file), verifying the installer is appended, basePath is
// baked in, the append is idempotent, and a missing server.js throws.
describe("appendPagesCacheTagWrapper - server.js injection", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "amplify-pages-cache-tag-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("appends the installer IIFE to the end of server.js, preserving the original", () => {
    const serverJsPath = path.join(tmpDir, "server.js");
    const originalServer = "startServer(serverOptions).catch(() => {})";
    fs.writeFileSync(serverJsPath, originalServer);

    appendPagesCacheTagWrapper(tmpDir, "");

    const out = fs.readFileSync(serverJsPath, "utf-8");
    expect(out.startsWith(originalServer)).toBe(true);
    expect(out).toContain("__amplifyPagesCacheTag");
    expect(out).toContain("ServerResponse");
    // Leading `;` after the original statement guards ASI on the append seam.
    expect(out).toContain("\n;(function () {");
  });

  it("bakes basePath into the appended installer as a build-time constant", () => {
    const serverJsPath = path.join(tmpDir, "server.js");
    fs.writeFileSync(serverJsPath, "startServer()");

    appendPagesCacheTagWrapper(tmpDir, "/app");

    const out = fs.readFileSync(serverJsPath, "utf-8");
    expect(out).toContain('var BASE_PATH = "/app"');
  });

  it("is idempotent: a second append does not duplicate the wrapper", () => {
    const serverJsPath = path.join(tmpDir, "server.js");
    fs.writeFileSync(serverJsPath, "startServer()");

    appendPagesCacheTagWrapper(tmpDir, "");
    appendPagesCacheTagWrapper(tmpDir, "");

    const out = fs.readFileSync(serverJsPath, "utf-8");
    const occurrences = out.split("__amplifyPagesCacheTag = true").length - 1;
    expect(occurrences).toBe(1);
  });

  it("throws when server.js is not present in the compute package", () => {
    expect(() => appendPagesCacheTagWrapper(tmpDir, "")).toThrow(
      /standalone server\.js not found/,
    );
  });

  // Composition guard: server.js takes TWO build-time transforms that must
  // coexist on the SAME file. patchStandaloneServerConfig mid-file-replaces at
  // the __NEXT_PRIVATE_STANDALONE_CONFIG anchor; appendPagesCacheTagWrapper
  // appends an EOF IIFE. patchStandaloneServerConfig is private, so this drives
  // the real two-transform sequence through its only production caller,
  // injectIsrCacheHandler, which runs the config patch (compute_generator.ts
  // L120) then the append (L125) on one real server.js.
  it("composes with the config patch via injectIsrCacheHandler: mid-file cacheHandler patch and EOF cache-tag IIFE both survive", () => {
    const serverJsPath = path.join(tmpDir, "server.js");
    // Realistic Next standalone server.js: the inlined config, the anchor line
    // patchStandaloneServerConfig keys off, and a trailing startServer(...) call
    // at EOF with NO terminating semicolon (as Next emits it), so the append's
    // leading `;` is what guards ASI on the seam.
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
    // readBasePath is "". "15.0.0" is inside this adapter's Next 14.2–16.1 range
    // (no >= 16.2 early return), so the full inject path runs.
    injectIsrCacheHandler(tmpDir, path.join(tmpDir, "app-build"), "15.0.0");

    const out = fs.readFileSync(serverJsPath, "utf-8");

    // Transform 1 (patchStandaloneServerConfig): mid-file cacheHandler patch,
    // original anchor preserved.
    expect(out).toContain("nextConfig.cacheHandler");
    expect(out).toContain("nextConfig.cacheMaxMemorySize = 0");
    expect(out).toContain(
      "process.env.__NEXT_PRIVATE_STANDALONE_CONFIG = JSON.stringify(nextConfig)",
    );

    // Transform 2 (appendPagesCacheTagWrapper): EOF IIFE with the ASI-guarding
    // leading `;`.
    expect(out).toContain("__amplifyPagesCacheTag");
    expect(out).toContain("\n;(function () {");

    // The original trailing startServer call is untouched.
    expect(out).toContain("startServer(serverOptions)");

    // The mid-file config patch precedes the EOF append: the two seams do not
    // collide.
    expect(out.indexOf("nextConfig.cacheHandler")).toBeLessThan(
      out.indexOf("__amplifyPagesCacheTag"),
    );
  });
});
