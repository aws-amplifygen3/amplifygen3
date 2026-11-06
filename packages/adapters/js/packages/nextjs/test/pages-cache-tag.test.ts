import { describe, it, expect, vi, afterEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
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
} from "../src/runtime/pages-cache-tag.js";

// The native amplify-cache-handler.cjs exposes its module-private prepareCacheTagsForPurge as
// a static (exported from amplify-cache-handler.cjs), so the drift guard can drive the
// ACTUAL on-demand purge sanitize (not a re-implementation) and compare its
// kept/skipped output against the stamp's prepareCacheTagsForStamp.
const CacheHandler = require("../src/runtime/amplify-cache-handler.cjs");
const purgeSanitize: (raw: unknown) => string[] =
  CacheHandler.prepareCacheTagsForPurge;

const CJS_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "src",
  "runtime",
  "amplify-cache-handler.cjs",
);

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

  // amplify-cache-handler.cjs is a hand-authored CommonJS module that is copied
  // verbatim into the compute (it cannot import this TS constant at runtime), so
  // it defines its own `AMPLIFY_CACHE_TAGS_HEADER` literal. App Router (the .cjs)
  // and Pages Router (this module) MUST emit the identical header name or a
  // purged App Router tag and an un-purgeable Pages Router tag would diverge.
  // This guards the two literals against silent drift.
  it("matches the AMPLIFY_CACHE_TAGS_HEADER literal in amplify-cache-handler.cjs", () => {
    const cjsPath = path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      "..",
      "src",
      "runtime",
      "amplify-cache-handler.cjs",
    );
    const cjsSource = fs.readFileSync(cjsPath, "utf-8");
    const match = cjsSource.match(/AMPLIFY_CACHE_TAGS_HEADER\s*=\s*"([^"]+)"/);
    expect(
      match,
      "AMPLIFY_CACHE_TAGS_HEADER not found in amplify-cache-handler.cjs",
    ).not.toBeNull();
    expect(match![1]).toBe(AMPLIFY_CACHE_TAGS_HEADER);
  });

  // amplify-cache-handler.cjs redefines AMPLIFY_TAG_PREFIX to build the Pages Router
  // on-demand purge tag (`_AMPLIFY_/<path>`). It MUST equal the prefix this module
  // stamps on the serve side or the purge tag would not match the edge cache key.
  it("matches the AMPLIFY_TAG_PREFIX literal in amplify-cache-handler.cjs", () => {
    const cjsPath = path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      "..",
      "src",
      "runtime",
      "amplify-cache-handler.cjs",
    );
    const cjsSource = fs.readFileSync(cjsPath, "utf-8");
    const match = cjsSource.match(/AMPLIFY_TAG_PREFIX\s*=\s*"([^"]+)"/);
    expect(
      match,
      "AMPLIFY_TAG_PREFIX not found in amplify-cache-handler.cjs",
    ).not.toBeNull();
    expect(match![1]).toBe(AMPLIFY_TAG_PREFIX);
  });

  // The stamp replicates the purge's sanitize (detect-warn-skip + truncate +
  // cap), so all three sanitize constants must byte-match the .cjs literals or
  // the stamped cache key diverges from the purged tag and the exact-string purge
  // misses. amplify-cache-handler.cjs is copied verbatim into the compute and
  // cannot import these constants, so it defines its own literals. These guard
  // against drift.
  it("matches the TAG_DISALLOW_PATTERN literal in amplify-cache-handler.cjs", () => {
    const cjsSource = fs.readFileSync(CJS_PATH, "utf-8");
    const match = cjsSource.match(
      /TAG_DISALLOW_PATTERN\s*=\s*(\/[^;]+\/[a-z]*)/,
    );
    expect(
      match,
      "TAG_DISALLOW_PATTERN not found in amplify-cache-handler.cjs",
    ).not.toBeNull();
    expect(match![1]).toBe(TAG_DISALLOW_PATTERN.toString());
  });

  it("matches the MAX_TAG_LENGTH literal in amplify-cache-handler.cjs", () => {
    const cjsSource = fs.readFileSync(CJS_PATH, "utf-8");
    const match = cjsSource.match(/MAX_TAG_LENGTH\s*=\s*(\d+)/);
    expect(
      match,
      "MAX_TAG_LENGTH not found in amplify-cache-handler.cjs",
    ).not.toBeNull();
    expect(Number(match![1])).toBe(MAX_TAG_LENGTH);
  });

  it("matches the MAX_TAG_COUNT literal in amplify-cache-handler.cjs", () => {
    const cjsSource = fs.readFileSync(CJS_PATH, "utf-8");
    const match = cjsSource.match(/MAX_TAG_COUNT\s*=\s*(\d+)/);
    expect(
      match,
      "MAX_TAG_COUNT not found in amplify-cache-handler.cjs",
    ).not.toBeNull();
    expect(Number(match![1])).toBe(MAX_TAG_COUNT);
  });

  // Matching the pattern LITERAL is necessary but not sufficient: the two sites
  // must also make the byte-identical detect-warn-skip DECISION. A skipped stamp
  // paired with a non-skipped purge (or vice versa) reintroduces the exact
  // stamp-vs-purge desync this slice fixes. Feed both the REAL purge sanitize
  // (amplify-cache-handler.cjs's own prepareCacheTagsForPurge) and prepareCacheTagsForStamp the
  // same mixed input and assert identical kept/skipped output, covering `#` (App
  // revalidateTag string), a unicode slug (Pages path-derived), a space, and a
  // `%` (both in-charset, must survive).
  it("makes the same skip decision as the REAL purge across a mixed input set", () => {
    const mixed = "clean,hello#world,café,foo@bar,a b%c,valid-tag_1/path";
    const stampKept = prepareCacheTagsForStamp(
      mixed,
      TAG_DISALLOW_PATTERN,
      MAX_TAG_LENGTH,
      MAX_TAG_COUNT,
    );
    const purgeKept = purgeSanitize(mixed);
    expect(stampKept).toEqual(purgeKept);
    // And it is the expected decision: the two dirty tags are dropped whole,
    // the in-charset space/% tag survives.
    expect(stampKept).toEqual([
      "clean",
      "foo@bar",
      "a b%c",
      "valid-tag_1/path",
    ]);
  });

  // The stamp-side drop warning must name WHICH char tripped the skip, mirroring
  // the purge side, so an operator reading server.cjs logs knows why a tag dropped.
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

  // The installer is injected verbatim into server.cjs. Run it against a
  // minimal fake `http` module to verify the monkeypatch stamps the tag on an
  // ISR/SSG response and abstains otherwise. This is the behavioral contract
  // the deployed compute relies on. Pass an existing `ServerResponse` class to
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

  // Widened allow-set: a path built from chars in the downstream charset
  // (`.` `:` `+` `@` `=` `~`, space, `%`) survives the stamp unchanged, so
  // distinct paths do not collapse onto a shared over-purging cache key.
  it("keeps the in-charset downstream chars in the stamped tag", () => {
    const { ServerResponse } = runInstaller();
    const res: any = new ServerResponse("/p/a.b:c+d@e=f~g");
    res.seed(NEXT_CACHE_HEADER, "HIT");
    res.writeHead(200);
    expect(res.stampedTag()).toBe("_AMPLIFY_/p/a.b:c+d@e=f~g");
  });

  // A path carrying an out-of-charset char is dropped WHOLE by the stamp's
  // detect-warn-skip (mirroring the purge), so the header stamps empty rather
  // than an cache key that would never match a purge. `#` is outside the charset.
  it("drops a path with an out-of-charset char (stamps empty)", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { ServerResponse } = runInstaller();
    const res: any = new ServerResponse("/blog/a#b");
    res.seed(NEXT_CACHE_HEADER, "HIT");
    res.writeHead(200);
    expect(res.stampedTag()).toBe("");
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('disallowed character(s) "#"'),
    );
    warnSpy.mockRestore();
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
  // be swallowed so it never throws out of require("server.cjs") and crashes
  // server boot. It must also surface via console.warn for observability,
  // mirroring how amplify-cache-handler.cjs logs its own failures.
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
