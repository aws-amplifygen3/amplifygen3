import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { EventEmitter } from "events";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

// Use require for https to get the same module singleton as the CJS cache handler.
const https = require("https");

// Use require to load the CommonJS cache handler exactly as Next.js would.
const CacheHandler = require("../src/runtime/amplify-cache-handler.cjs");

describe("Amplify Cache Handler", () => {
  let handler: InstanceType<typeof CacheHandler>;

  beforeEach(() => {
    handler = new CacheHandler();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("module export", () => {
    it("require()s as a constructable CommonJS export", () => {
      expect(typeof CacheHandler).toBe("function");
      const instance = new CacheHandler();
      expect(instance).toBeInstanceOf(CacheHandler);
      expect(typeof instance.get).toBe("function");
      expect(typeof instance.set).toBe("function");
      expect(typeof instance.revalidateTag).toBe("function");
      expect(typeof instance.resetRequestCache).toBe("function");
    });
  });

  describe("get()", () => {
    it("returns null regardless of key/context", async () => {
      expect(await handler.get("some-key", {})).toBeNull();
      expect(await handler.get("another-key")).toBeNull();
      expect(await handler.get("")).toBeNull();
    });

    it("returns null for every ctx.kind when the route is not partially prerendered", async () => {
      const kinds = ["APP_PAGE", "APP_ROUTE", "PAGES", "FETCH", "IMAGE"];
      for (const kind of kinds) {
        expect(await handler.get("key", { kind })).toBeNull();
      }
    });
  });

  describe("get() - prerendered shell of a partially prerendered page", () => {
    // Only build-only shells are served: the route-level fallback
    // (`ctx.isFallback`) and template keys that still name unresolved params.
    // Concrete per-URL keys miss so Next renders them per request.
    let serverDistDir: string;
    let appDir: string;

    async function writePrerender(
      key: string,
      files: Record<string, string | object>,
    ) {
      const base = path.join(appDir, key === "/" ? "index" : key.slice(1));
      await fsp.mkdir(path.dirname(base), { recursive: true });
      for (const [suffix, content] of Object.entries(files)) {
        const file = `${base}${suffix}`;
        await fsp.mkdir(path.dirname(file), { recursive: true });
        await fsp.writeFile(
          file,
          typeof content === "string" ? content : JSON.stringify(content),
        );
      }
    }

    beforeEach(async () => {
      serverDistDir = await fsp.mkdtemp(
        path.join(os.tmpdir(), "amplify-cache-ppr-"),
      );
      appDir = path.join(serverDistDir, "app");
      await fsp.mkdir(appDir, { recursive: true });
      handler = new CacheHandler({ serverDistDir });
    });

    afterEach(async () => {
      await fsp.rm(serverDistDir, { recursive: true, force: true });
    });

    const ppr = { kind: "APP_PAGE", isRoutePPREnabled: true };
    const fb = { ...ppr, isFallback: true };

    it("returns the fallback shell pinned fresh with its postponed state and status", async () => {
      await writePrerender("/blog/[slug]", {
        ".html": "<html>shell</html>",
        ".meta": {
          status: 200,
          headers: { "x-next-cache-tags": "_N_T_/blog/hello", "x-build": "1" },
          postponed: '{"t":"data"}',
          cacheControl: { revalidate: 300, expire: 86400 },
          routeCacheLastModified: 1700000000000,
        },
        ".rsc": "rsc-should-not-be-read-when-postponed",
      });

      const entry = await handler.get("/blog/[slug]", fb);
      expect(entry).not.toBeNull();
      expect(entry.lastModified).toBe(1700000000000);
      expect(entry.cacheControl).toEqual({ revalidate: false });
      expect(entry.value).toMatchObject({
        kind: "APP_PAGE",
        html: "<html>shell</html>",
        postponed: '{"t":"data"}',
        status: 200,
      });
      expect(entry.value.headers).toEqual({ "x-build": "1" });
      expect(entry.value.rscData).toBeUndefined();
    });

    it("returns null for a concrete per-URL key even when a prerender exists", async () => {
      await writePrerender("/blog/hello", {
        ".html": "<html>shell</html>",
        ".meta": { status: 200, headers: {}, postponed: "{}" },
      });
      expect(await handler.get("/blog/hello", ppr)).toBeNull();
    });

    describe("after revalidateTag", () => {
      // The data-plane call is stubbed out; what is under test is the
      // handler's own copy of the shell.
      const shellMeta = (tags: string) => ({
        status: 200,
        headers: { "x-next-cache-tags": tags },
        postponed: '{"t":"data"}',
        routeCacheLastModified: 1700000000000,
      });
      const regenerated = (stamp: string) => ({
        kind: "APP_PAGE",
        html: `<html>${stamp}</html>`,
        postponed: '{"t":"data"}',
        headers: { "x-next-cache-tags": "_N_T_/blog/hello,posts" },
        status: 200,
      });
      const setCtx = {
        ...ppr,
        cacheControl: { revalidate: 3600, expire: 86400 },
      };

      beforeEach(() => {
        // The handler keeps revalidation state for the life of the process;
        // each test starts from none so none depends on the one before it.
        CacheHandler._resetForTests();
        process.env.AMPLIFY_APP_NAME = "p";
        process.env.AMPLIFY_ENVIRONMENT_NAME = "e";
        process.env.AMPLIFY_DEPLOYMENT_ID = "d";
        process.env.AMPLIFY_API_ENDPOINT = "https://dp.example.test/x";
        vi.spyOn(https, "request").mockImplementation(((
          _opts: unknown,
          _reqOpts: unknown,
          cb: (res: EventEmitter) => void,
        ) => {
          const res = new EventEmitter() as EventEmitter & {
            statusCode: number;
          };
          res.statusCode = 202;
          const req = new EventEmitter() as EventEmitter & {
            write: () => void;
            end: () => void;
            setTimeout: () => void;
            destroy: () => void;
          };
          req.write = () => {};
          req.setTimeout = () => {};
          req.destroy = () => {};
          req.end = () => {
            cb(res);
            res.emit("end");
          };
          return req;
        }) as never);
      });

      afterEach(() => {
        delete process.env.AMPLIFY_APP_NAME;
        delete process.env.AMPLIFY_ENVIRONMENT_NAME;
        delete process.env.AMPLIFY_DEPLOYMENT_ID;
        delete process.env.AMPLIFY_API_ENDPOINT;
      });

      it("serves the build-time fallback shell unchanged", async () => {
        await writePrerender("/blog/[slug]", {
          ".html": "<html>build</html>",
          ".meta": shellMeta("_N_T_/blog/hello,posts"),
        });
        expect((await handler.get("/blog/[slug]", fb)).value.html).toBe(
          "<html>build</html>",
        );

        await handler.revalidateTag(["posts"], { expire: 0 });
        await handler.revalidateTag("posts", "max" as never);
        await handler.revalidateTag(["_N_T_/blog/hello"], { expire: 0 });

        const entry = await handler.get("/blog/[slug]", fb);
        expect(entry).not.toBeNull();
        expect(entry.value.html).toBe("<html>build</html>");
        expect(entry.cacheControl).toEqual({ revalidate: false });
      });

      it("strips the tags header so Next's tag staleness cannot retire the shell", async () => {
        await writePrerender("/blog/[slug]", {
          ".html": "<html>build</html>",
          ".meta": shellMeta("_N_T_/blog/hello,posts"),
        });
        const entry = await handler.get("/blog/[slug]", fb);
        expect(entry.value.headers["x-next-cache-tags"]).toBeUndefined();
      });

      it("does not keep a shell handed to set()", async () => {
        await writePrerender("/blog/[slug]", {
          ".html": "<html>build</html>",
          ".meta": shellMeta("_N_T_/blog/hello,posts"),
        });
        await handler.get("/blog/[slug]", fb);
        await handler.set("/blog/[slug]", regenerated("fresh"), {
          ...setCtx,
          isFallback: true,
        });
        expect((await handler.get("/blog/[slug]", fb)).value.html).toBe(
          "<html>build</html>",
        );
      });
    });

    it("reads a shell stored under Next 16.4's scoped route-cache key", async () => {
      // With an adapter configured, Next 16.4 writes prerenders to
      // <serverDistDir>/route-cache/<RouteKind>/<sha256(source route)>/$<page>
      // and asks the cache with that same key, not with the page path.
      const scoped =
        "/route-cache/APP_PAGE/9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08/$/blog/hello";
      const base = path.join(serverDistDir, scoped.slice(1));
      await fsp.mkdir(path.dirname(base), { recursive: true });
      await fsp.writeFile(`${base}.html`, "<html>scoped shell</html>");
      await fsp.writeFile(
        `${base}.meta`,
        JSON.stringify({ status: 200, headers: {}, postponed: '{"t":"x"}' }),
      );

      const entry = await handler.get(scoped, fb);
      expect(entry).not.toBeNull();
      expect(entry.value).toMatchObject({
        html: "<html>scoped shell</html>",
        postponed: '{"t":"x"}',
      });
      // The root route arrives already normalized by Next, as `/$/index`.
      const rootKey = scoped.replace("/$/blog/hello", "/$/index");
      await fsp.writeFile(
        path.join(serverDistDir, `${rootKey.slice(1)}.html`),
        "<html>root</html>",
      );
      await fsp.writeFile(
        path.join(serverDistDir, `${rootKey.slice(1)}.meta`),
        JSON.stringify({ status: 200, headers: {}, postponed: "p" }),
      );
      const root = await handler.get(rootKey, fb);
      expect(root.value.html).toBe("<html>root</html>");
    });

    it("reads the RSC payload when a template-key page did not postpone", async () => {
      await writePrerender("/about/[id]", {
        ".html": "<html>full</html>",
        ".meta": { status: 200, headers: {} },
        ".rsc": "rsc-bytes",
      });
      const entry = await handler.get("/about/[id]", ppr);
      expect(entry.value.postponed).toBeUndefined();
      expect(entry.value.rscData.toString()).toBe("rsc-bytes");
    });

    it("skips the RSC payload for a fallback-shell lookup", async () => {
      await writePrerender("/about", {
        ".html": "<html>full</html>",
        ".meta": { status: 200, headers: {} },
        ".rsc": "rsc-bytes",
      });
      const entry = await handler.get("/about", { ...ppr, isFallback: true });
      expect(entry.value.rscData).toBeUndefined();
    });

    it("collects segment prefetch data listed in meta.segmentPaths", async () => {
      await writePrerender("/docs", {
        ".html": "<html>docs</html>",
        ".meta": {
          status: 200,
          headers: {},
          postponed: "{}",
          segmentPaths: ["/_tree", "/_index"],
        },
      });
      const segDir = path.join(appDir, "docs.segments");
      await fsp.mkdir(segDir, { recursive: true });
      await fsp.writeFile(path.join(segDir, "_tree.segment.rsc"), "tree");
      // /_index is listed but missing: treated as dynamic, not an error.
      const entry = await handler.get("/docs", fb);
      expect([...entry.value.segmentData.keys()]).toEqual(["/_tree"]);
      expect(entry.value.segmentData.get("/_tree").toString()).toBe("tree");
    });

    it("maps the root key to index.html", async () => {
      await writePrerender("/", {
        ".html": "<html>root</html>",
        ".meta": { status: 200, headers: {}, postponed: "{}" },
      });
      const entry = await handler.get("/", fb);
      expect(entry.value.html).toBe("<html>root</html>");
    });

    it("stays a miss without a prerender on disk", async () => {
      expect(await handler.get("/blog/[slug]", fb)).toBeNull();
      expect(await handler.get("/blog/[slug]", ppr)).toBeNull();
    });

    it("stays a miss when the meta sidecar is missing", async () => {
      await writePrerender("/half", { ".html": "<html>half</html>" });
      expect(await handler.get("/half", fb)).toBeNull();
    });

    it("stays a miss for the same key when the route is not PPR-enabled", async () => {
      await writePrerender("/blog/hello", {
        ".html": "<html>shell</html>",
        ".meta": { status: 200, headers: {}, postponed: "{}" },
      });
      expect(
        await handler.get("/blog/hello", {
          kind: "APP_PAGE",
          isFallback: true,
        }),
      ).toBeNull();
      expect(
        await handler.get("/blog/hello", {
          kind: "APP_ROUTE",
          isRoutePPREnabled: true,
          isFallback: true,
        }),
      ).toBeNull();
    });

    it("refuses a key that escapes the app directory", async () => {
      await fsp.writeFile(path.join(serverDistDir, "secret.html"), "x");
      await fsp.writeFile(path.join(serverDistDir, "secret.meta"), "{}");
      expect(await handler.get("/../secret", fb)).toBeNull();
    });

    it("reads a key once and serves later lookups from memory", async () => {
      await writePrerender("/memo", {
        ".html": "<html>v1</html>",
        ".meta": { status: 200, headers: {}, postponed: "{}" },
      });
      const first = await handler.get("/memo", fb);
      expect(first.value.html).toBe("<html>v1</html>");
      // Build output never changes within a deployment; a rewrite here stands
      // in for "disk is not consulted again".
      await fsp.writeFile(path.join(appDir, "memo.html"), "<html>v2</html>");
      const second = await handler.get("/memo", fb);
      expect(second.value.html).toBe("<html>v1</html>");
      expect(second).toBe(first);
    });

    it("memoizes the fallback-shell and full variants separately", async () => {
      await writePrerender("/variants/[v]", {
        ".html": "<html>v</html>",
        ".meta": { status: 200, headers: {} },
        ".rsc": "rsc",
      });
      const fallback = await handler.get("/variants/[v]", fb);
      const full = await handler.get("/variants/[v]", ppr);
      expect(fallback.value.rscData).toBeUndefined();
      expect(full.value.rscData.toString()).toBe("rsc");
    });

    it("does not memoize a miss", async () => {
      expect(await handler.get("/p/[id]", fb)).toBeNull();
      await writePrerender("/p/[id]", {
        ".html": "<html>now here</html>",
        ".meta": { status: 200, headers: {}, postponed: "{}" },
      });
      const entry = await handler.get("/p/[id]", fb);
      expect(entry.value.html).toBe("<html>now here</html>");
    });

    it("stays a miss when the handler has no serverDistDir", async () => {
      const bare = new CacheHandler();
      expect(await bare.get("/blog/[slug]", fb)).toBeNull();
    });
  });

  describe("set() - tag emission", () => {
    it("emits x-amplify-cache-tags from ctx.tags", async () => {
      const data = { headers: { "content-type": "text/html" } };

      await handler.set("key", data, { tags: ["tag1", "tag2", "tag3"] });

      expect(data.headers["x-amplify-cache-tags"]).toBe("tag1,tag2,tag3");
    });

    it("emits x-amplify-cache-tags from the x-next-cache-tags header", async () => {
      const data = {
        headers: { "x-next-cache-tags": "tag1,tag2,tag3" },
      };

      await handler.set("key", data, {});

      expect(data.headers["x-amplify-cache-tags"]).toBe("tag1,tag2,tag3");
    });

    it("prefers ctx.tags over the x-next-cache-tags header", async () => {
      const data = {
        headers: { "x-next-cache-tags": "fromheader" },
      };

      await handler.set("key", data, { tags: ["fromctx"] });

      expect(data.headers["x-amplify-cache-tags"]).toBe("fromctx");
    });

    it("joins tags with commas and no surrounding spaces", async () => {
      const data = { headers: {} as Record<string, string> };

      await handler.set("key", data, { tags: ["a", "b", "c"] });

      expect(data.headers["x-amplify-cache-tags"]).toBe("a,b,c");
      expect(data.headers["x-amplify-cache-tags"]).not.toMatch(/,\s/);
    });

    it("does not emit x-amplify-cache-tags when no tags are available", async () => {
      const data = { headers: { "content-type": "text/html" } };

      await handler.set("key", data, {});

      expect(data.headers["x-amplify-cache-tags"]).toBeUndefined();
    });

    it("does not emit when ctx.tags is empty and no header is present", async () => {
      const data = { headers: { "content-type": "text/html" } };

      await handler.set("key", data, { tags: [] });

      expect(data.headers["x-amplify-cache-tags"]).toBeUndefined();
    });

    it("does not emit when every tag becomes empty after sanitization", async () => {
      const data = {
        headers: { "x-next-cache-tags": "###,<>,|||" },
      };

      await handler.set("key", data, {});

      expect(data.headers["x-amplify-cache-tags"]).toBeUndefined();
    });

    it("still emits x-amplify-cache-tags on an ISR set() (serve-side stamping preserved)", async () => {
      const data = { headers: { "x-next-cache-tags": "some-app-tag" } };

      await handler.set("/isr", data, { tags: ["some-app-tag"] });

      expect(data.headers["x-amplify-cache-tags"]).toBe("some-app-tag");
    });
  });

  describe("set() - tag sanitization", () => {
    it("truncates the tag count to the first 128 when more than 128 tags", async () => {
      const tags = Array.from({ length: 200 }, (_, i) => `tag${i}`);
      const data = {
        headers: { "x-next-cache-tags": tags.join(",") },
      };

      await handler.set("key", data, {});

      const emitted = data.headers["x-amplify-cache-tags"].split(",");
      expect(emitted.length).toBe(128);
      expect(emitted[0]).toBe("tag0");
      expect(emitted[127]).toBe("tag127");
    });

    it("truncates an individual tag exceeding 256 characters to 256", async () => {
      const longTag = "a".repeat(300);
      const data = {
        headers: { "x-next-cache-tags": longTag },
      };

      await handler.set("key", data, {});

      const emitted = data.headers["x-amplify-cache-tags"];
      expect(emitted.length).toBe(256);
      expect(emitted).toBe("a".repeat(256));
    });

    it("drops tags carrying out-of-charset chars whole, keeping only clean tags", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const data = {
        headers: {
          "x-next-cache-tags": "café,foo#bar,valid-tag_1/path",
        },
      };

      await handler.set("key", data, {});

      const emitted = data.headers["x-amplify-cache-tags"].split(",");
      // `café` (é) and `foo#bar` (#) carry out-of-charset chars and are dropped
      // WHOLE rather than mangled into `caf`/`foobar`, which would risk two
      // distinct tags colliding onto one cache key. The clean tag survives.
      expect(emitted).toEqual(["valid-tag_1/path"]);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('disallowed character(s) "é"'),
      );
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('disallowed character(s) "#"'),
      );
      warnSpy.mockRestore();
    });

    it("percent-encodes dynamic-route brackets instead of dropping the tag", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const data = {
        headers: {
          "x-next-cache-tags":
            "_N_T_/weather/[city]/page,_N_T_/blog/[...slug]/layout,_N_T_/weather/seattle",
        },
      };

      await handler.set("key", data, {});

      // Brackets appear in every Next.js dynamic-route template tag. Dropping
      // them whole (the prior behavior) meant layout-level and template-form
      // revalidatePath could never match a dynamic route.
      expect(data.headers["x-amplify-cache-tags"].split(",")).toEqual([
        "_N_T_/weather/%5Bcity%5D/page",
        "_N_T_/blog/%5B...slug%5D/layout",
        "_N_T_/weather/seattle",
      ]);
      expect(warnSpy).not.toHaveBeenCalledWith(
        expect.stringContaining("Dropping cache tag"),
      );
      warnSpy.mockRestore();
    });

    it("keeps space and percent, which are in the canonical downstream charset", async () => {
      const data = {
        headers: {
          "x-next-cache-tags": "blog v2,blog%v2,plain",
        },
      };

      await handler.set("key", data, {});

      const emitted = data.headers["x-amplify-cache-tags"].split(",");
      expect(emitted).toContain("blog v2");
      expect(emitted).toContain("blog%v2");
      expect(emitted).toContain("plain");
    });

    it("warns and drops an out-of-charset tag whole while keeping the widened set", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const data = {
        headers: {
          "x-next-cache-tags": "blog#v2,a b%c",
        },
      };

      await handler.set("key", data, {});

      const emitted = data.headers["x-amplify-cache-tags"].split(",");
      // `blog#v2` carries `#` (out of charset) and is dropped WHOLE rather than
      // mangled to `blogv2`, while `a b%c` (space + `%`, both in the widened
      // charset) survives untouched.
      expect(emitted).toEqual(["a b%c"]);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('disallowed character(s) "#"'),
      );
      warnSpy.mockRestore();
    });

    it("drops only the dirty tag from a mixed set, keeping clean tags (App revalidateTag `#`)", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const data = {
        headers: {
          "x-next-cache-tags": "clean1,tag#hash,clean2",
        },
      };

      await handler.set("key", data, {});

      const emitted = data.headers["x-amplify-cache-tags"].split(",");
      expect(emitted).toEqual(["clean1", "clean2"]);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('Dropping cache tag "tag#hash"'),
      );
      warnSpy.mockRestore();
    });

    it("warns and drops a unicode slug whole (Pages path-derived), naming the char", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const data = { headers: { "x-next-cache-tags": "café" } };

      await handler.set("key", data, {});

      expect(data.headers["x-amplify-cache-tags"]).toBeUndefined();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('disallowed character(s) "é"'),
      );
      warnSpy.mockRestore();
    });
  });

  describe("set() - Cache-Control preservation and error handling", () => {
    it("does not modify Cache-Control headers", async () => {
      const data = {
        headers: {
          "Cache-Control": "public, s-maxage=60, stale-while-revalidate=300",
          "x-next-cache-tags": "page1,page2",
        },
      };

      await handler.set("key", data, {});

      expect(data.headers["Cache-Control"]).toBe(
        "public, s-maxage=60, stale-while-revalidate=300",
      );
      expect(data.headers["x-amplify-cache-tags"]).toBe("page1,page2");
    });

    it("does not modify lowercase cache-control headers", async () => {
      const data = {
        headers: {
          "cache-control": "public, s-maxage=120",
          "x-next-cache-tags": "page1",
        },
      };

      await handler.set("key", data, {});

      expect(data.headers["cache-control"]).toBe("public, s-maxage=120");
    });

    it("swallows emission failures on a frozen headers object without throwing", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const data = Object.freeze({
        headers: Object.freeze({ "x-next-cache-tags": "tag1" }),
      });

      await expect(handler.set("key", data, {})).resolves.toBeUndefined();
      expect(warnSpy).toHaveBeenCalled();
      expect(
        (data.headers as Record<string, string>)["x-amplify-cache-tags"],
      ).toBeUndefined();
    });
  });

  describe("resetRequestCache()", () => {
    it("is a no-op (returns undefined)", () => {
      expect(handler.resetRequestCache()).toBeUndefined();
    });
  });
});

describe("Amplify Cache Handler - revalidateTag()", () => {
  let handler: InstanceType<typeof CacheHandler>;

  const DEPLOYMENT_ENV = {
    AMPLIFY_APP_NAME: "my-project",
    AMPLIFY_ENVIRONMENT_NAME: "main",
    AMPLIFY_DEPLOYMENT_ID: "dep123",
  };

  function setDeploymentEnv() {
    process.env.AMPLIFY_APP_NAME = DEPLOYMENT_ENV.AMPLIFY_APP_NAME;
    process.env.AMPLIFY_ENVIRONMENT_NAME =
      DEPLOYMENT_ENV.AMPLIFY_ENVIRONMENT_NAME;
    process.env.AMPLIFY_DEPLOYMENT_ID = DEPLOYMENT_ENV.AMPLIFY_DEPLOYMENT_ID;
    // Required since the handler fails closed without an explicit endpoint.
    process.env.AMPLIFY_API_ENDPOINT =
      "https://test-dp.execute-api.us-east-1.amazonaws.com/test";
  }

  function makeMockReq() {
    const mockReq = new EventEmitter() as any;
    mockReq.write = vi.fn();
    mockReq.end = vi.fn();
    mockReq.setTimeout = vi.fn();
    mockReq.destroy = vi.fn();
    return mockReq;
  }

  function makeMockRes(statusCode: number) {
    const mockRes = new EventEmitter() as any;
    mockRes.statusCode = statusCode;
    mockRes.resume = vi.fn();
    return mockRes;
  }

  function mockSuccessfulRequest(statusCode = 202) {
    const mockRes = makeMockRes(statusCode);
    const mockReq = makeMockReq();
    const requestSpy = vi
      .spyOn(https, "request")
      .mockImplementation((_url: any, _opts: any, cb: any) => {
        process.nextTick(() => {
          cb(mockRes);
          process.nextTick(() => mockRes.emit("end"));
        });
        return mockReq;
      });
    return { requestSpy, mockReq, mockRes };
  }

  beforeEach(() => {
    CacheHandler._resetForTests();
    handler = new CacheHandler();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.AMPLIFY_APP_NAME;
    delete process.env.AMPLIFY_ENVIRONMENT_NAME;
    delete process.env.AMPLIFY_DEPLOYMENT_ID;
    delete process.env.AMPLIFY_API_ENDPOINT;
    delete process.env.AWS_ACCESS_KEY_ID;
    delete process.env.AWS_SECRET_ACCESS_KEY;
    delete process.env.AWS_SESSION_TOKEN;
    delete process.env.AWS_REGION;
  });

  describe("request construction", () => {
    it("purges the same encoded bracket tag the serve side stamps", async () => {
      // Next hands the identical raw dynamic-route tag to both sides. Both must
      // encode it the same way, or the cache key purge silently matches nothing —
      // which is exactly how template-form revalidatePath was failing.
      setDeploymentEnv();
      const { requestSpy, mockReq } = mockSuccessfulRequest();

      await handler.revalidateTag("_N_T_/weather/[city]/page");

      expect(requestSpy).toHaveBeenCalledTimes(1);
      const payload = JSON.parse(mockReq.write.mock.calls[0][0]);
      expect(payload.CacheTags).toEqual(["_N_T_/weather/%5Bcity%5D/page"]);
    });

    it("hard-purges (ResetCache) with a single string tag and deployment fields when no durations are provided", async () => {
      setDeploymentEnv();
      const { requestSpy, mockReq } = mockSuccessfulRequest();

      await handler.revalidateTag("my-tag");

      expect(requestSpy).toHaveBeenCalledTimes(1);
      const [url, opts] = requestSpy.mock.calls[0] as [URL, any];
      expect(url.pathname).toBe("/test/runtime/reset-cache");
      expect(opts.method).toBe("POST");

      const payload = JSON.parse(mockReq.write.mock.calls[0][0]);
      expect(payload).toEqual({
        AppName: "my-project",
        EnvironmentName: "main",
        DeploymentId: "dep123",
        CacheTags: ["my-tag"],
      });
      expect(mockReq.end).toHaveBeenCalled();
    });

    it("hard-purges via revalidateTag through the single shared purge code path (regression)", async () => {
      setDeploymentEnv();
      const { requestSpy, mockReq } = mockSuccessfulRequest();

      await handler.revalidateTag("my-tag");

      expect(requestSpy).toHaveBeenCalledTimes(1);
      const [url] = requestSpy.mock.calls[0] as [URL, any];
      expect(url.pathname).toBe("/test/runtime/reset-cache");
      const payload = JSON.parse(mockReq.write.mock.calls[0][0]);
      expect(payload).toEqual({
        AppName: "my-project",
        EnvironmentName: "main",
        DeploymentId: "dep123",
        CacheTags: ["my-tag"],
      });
      expect(payload).not.toHaveProperty("ExpirationPeriodSeconds");
    });

    it("soft-revalidates (StartCacheRevalidation) with all tags when given an array and a positive expire", async () => {
      setDeploymentEnv();
      const { requestSpy, mockReq } = mockSuccessfulRequest();

      await handler.revalidateTag(["tag1", "tag2"], { expire: 60 });

      const [url] = requestSpy.mock.calls[0] as [URL, any];
      expect(url.pathname).toBe("/test/runtime/start-cache-revalidation");
      const payload = JSON.parse(mockReq.write.mock.calls[0][0]);
      expect(payload).toEqual({
        AppName: "my-project",
        EnvironmentName: "main",
        DeploymentId: "dep123",
        CacheTags: ["tag1", "tag2"],
        ExpirationPeriodSeconds: 60,
      });
    });

    it("drops out-of-charset tags whole before including them in the request body", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      setDeploymentEnv();
      const { mockReq } = mockSuccessfulRequest();

      await handler.revalidateTag(["café", "foo#bar", "valid-tag_1/path"], {
        expire: 60,
      });

      const payload = JSON.parse(mockReq.write.mock.calls[0][0]);
      // `café` (é) and `foo#bar` (#) are dropped WHOLE, not mangled to
      // `caf`/`foobar`; only the clean tag reaches the data plane.
      expect(payload.CacheTags).toEqual(["valid-tag_1/path"]);
    });

    it("routes to ResetCache (no ExpirationPeriodSeconds) when no durations argument is provided", async () => {
      setDeploymentEnv();
      const { requestSpy, mockReq } = mockSuccessfulRequest();

      await handler.revalidateTag("my-tag");

      const [url] = requestSpy.mock.calls[0] as [URL, any];
      expect(url.pathname).toBe("/test/runtime/reset-cache");
      const payload = JSON.parse(mockReq.write.mock.calls[0][0]);
      expect(payload).not.toHaveProperty("ExpirationPeriodSeconds");
    });

    it("routes to ResetCache (no ExpirationPeriodSeconds) when durations.expire is 0", async () => {
      setDeploymentEnv();
      const { requestSpy, mockReq } = mockSuccessfulRequest();

      await handler.revalidateTag("my-tag", { expire: 0 });

      const [url] = requestSpy.mock.calls[0] as [URL, any];
      expect(url.pathname).toBe("/test/runtime/reset-cache");
      const payload = JSON.parse(mockReq.write.mock.calls[0][0]);
      expect(payload).not.toHaveProperty("ExpirationPeriodSeconds");
    });

    it("routes to StartCacheRevalidation with ExpirationPeriodSeconds when durations.expire is a valid positive integer", async () => {
      setDeploymentEnv();
      const { requestSpy, mockReq } = mockSuccessfulRequest();

      await handler.revalidateTag("my-tag", { expire: 60 });

      const [url] = requestSpy.mock.calls[0] as [URL, any];
      expect(url.pathname).toBe("/test/runtime/start-cache-revalidation");
      const payload = JSON.parse(mockReq.write.mock.calls[0][0]);
      expect(payload.ExpirationPeriodSeconds).toBe(60);
    });

    it("omits ExpirationPeriodSeconds when durations.expire exceeds the one-year @range max (INFINITE_CACHE)", async () => {
      // The built-in "default" cacheLife profile uses expire = INFINITE_CACHE
      // (0xfffffffe = 4294967294), which the data plane rejects. It must be sent
      // as an unbounded soft purge.
      setDeploymentEnv();
      const { requestSpy, mockReq } = mockSuccessfulRequest();

      await handler.revalidateTag("my-tag", { expire: 4294967294 });

      const [url] = requestSpy.mock.calls[0] as [URL, any];
      expect(url.pathname).toBe("/test/runtime/start-cache-revalidation");
      const payload = JSON.parse(mockReq.write.mock.calls[0][0]);
      expect(payload).not.toHaveProperty("ExpirationPeriodSeconds");
    });

    it("includes ExpirationPeriodSeconds at the one-year @range max (31536000)", async () => {
      setDeploymentEnv();
      const { mockReq } = mockSuccessfulRequest();

      await handler.revalidateTag("my-tag", { expire: 31536000 });

      const payload = JSON.parse(mockReq.write.mock.calls[0][0]);
      expect(payload.ExpirationPeriodSeconds).toBe(31536000);
    });

    it("omits ExpirationPeriodSeconds one second above the one-year @range max (31536001)", async () => {
      setDeploymentEnv();
      const { requestSpy, mockReq } = mockSuccessfulRequest();

      await handler.revalidateTag("my-tag", { expire: 31536001 });

      const [url] = requestSpy.mock.calls[0] as [URL, any];
      expect(url.pathname).toBe("/test/runtime/start-cache-revalidation");
      const payload = JSON.parse(mockReq.write.mock.calls[0][0]);
      expect(payload).not.toHaveProperty("ExpirationPeriodSeconds");
    });

    it("routes to StartCacheRevalidation without ExpirationPeriodSeconds when durations has no valid expire", async () => {
      // An object with an absent or invalid expire is a soft purge with the
      // platform's default behavior — StartCacheRevalidation, no ExpirationPeriodSeconds.
      const softNoExpire = [
        { expire: -5 },
        { expire: 1.5 },
        { expire: "60" as any },
        {},
      ];
      for (const durations of softNoExpire) {
        setDeploymentEnv();
        const { requestSpy, mockReq } = mockSuccessfulRequest();

        await handler.revalidateTag("my-tag", durations);

        const [url] = requestSpy.mock.calls[0] as [URL, any];
        expect(url.pathname, `durations ${JSON.stringify(durations)}`).toBe(
          "/test/runtime/start-cache-revalidation",
        );
        const payload = JSON.parse(mockReq.write.mock.calls[0][0]);
        expect(
          payload,
          `durations ${JSON.stringify(durations)}`,
        ).not.toHaveProperty("ExpirationPeriodSeconds");
        vi.restoreAllMocks();
      }
    });

    it("targets the AMPLIFY_API_ENDPOINT host when provided", async () => {
      setDeploymentEnv();
      process.env.AMPLIFY_API_ENDPOINT =
        "https://abc123.execute-api.eu-west-1.amazonaws.com/prod";
      const { requestSpy } = mockSuccessfulRequest();

      await handler.revalidateTag("my-tag", { expire: 60 });

      const [url] = requestSpy.mock.calls[0] as [URL, any];
      expect(url.host).toBe("abc123.execute-api.eu-west-1.amazonaws.com");
      expect(url.pathname).toBe("/prod/runtime/start-cache-revalidation");
    });

    it("fails closed (no request, one warning) when AMPLIFY_API_ENDPOINT is not set", async () => {
      setDeploymentEnv();
      delete process.env.AMPLIFY_API_ENDPOINT;
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const { requestSpy } = mockSuccessfulRequest();

      await handler.revalidateTag("my-tag");
      await handler.revalidateTag("other-tag");

      expect(requestSpy).not.toHaveBeenCalled();
      expect(
        warnSpy.mock.calls.filter(([msg]) =>
          String(msg).includes("AMPLIFY_API_ENDPOINT"),
        ),
      ).toHaveLength(1);
    });

    it("constructs the standard regional endpoint when AMPLIFY_API_ENDPOINT is not set", async () => {
      setDeploymentEnv();
      delete process.env.AMPLIFY_API_ENDPOINT;
      process.env.AWS_REGION = "eu-north-1";
      const { requestSpy } = mockSuccessfulRequest();

      try {
        await handler.revalidateTag("my-tag");
      } finally {
        delete process.env.AWS_REGION;
      }

      const [url] = requestSpy.mock.calls[0] as [URL, any];
      expect(url.host).toBe("amplifygen3.eu-north-1.api.aws");
      expect(url.pathname).toBe("/runtime/reset-cache");
    });
  });

  describe("error handling", () => {
    it("handles API errors (status >= 400) without throwing", async () => {
      setDeploymentEnv();
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      mockSuccessfulRequest(500);

      await expect(handler.revalidateTag("tag")).resolves.toBeUndefined();
      expect(errorSpy).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          message: expect.stringContaining("ResetCache API returned 500"),
        }),
      );
    });

    it("handles an unreachable endpoint without throwing", async () => {
      setDeploymentEnv();
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const mockReq = makeMockReq();

      vi.spyOn(https, "request").mockImplementation(() => {
        process.nextTick(() =>
          mockReq.emit("error", new Error("ECONNREFUSED")),
        );
        return mockReq;
      });

      await expect(handler.revalidateTag("tag")).resolves.toBeUndefined();
      expect(errorSpy).toHaveBeenCalled();
    });

    it("handles a request timeout without throwing", async () => {
      setDeploymentEnv();
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      const mockReq = makeMockReq();
      mockReq.setTimeout = vi.fn((_ms: number, cb: () => void) => {
        process.nextTick(cb);
      });
      mockReq.destroy = vi.fn((err: Error) => {
        process.nextTick(() => mockReq.emit("error", err));
      });

      vi.spyOn(https, "request").mockImplementation(() => mockReq);

      await expect(handler.revalidateTag("tag")).resolves.toBeUndefined();
      expect(mockReq.setTimeout).toHaveBeenCalledWith(
        5000,
        expect.any(Function),
      );
      expect(errorSpy).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          message: expect.stringContaining("ResetCache API request timed out"),
        }),
      );
    });

    it("handles a soft-purge API error (status >= 400) without throwing", async () => {
      setDeploymentEnv();
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      mockSuccessfulRequest(500);

      await expect(
        handler.revalidateTag("tag", { expire: 60 }),
      ).resolves.toBeUndefined();
      expect(errorSpy).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          message: expect.stringContaining(
            "StartCacheRevalidation API returned 500",
          ),
        }),
      );
    });
  });

  describe("empty tags", () => {
    it("makes no network call when tags is an empty array", async () => {
      setDeploymentEnv();
      const requestSpy = vi.spyOn(https, "request");

      await expect(
        handler.revalidateTag([], { expire: 60 }),
      ).resolves.toBeUndefined();
      expect(requestSpy).not.toHaveBeenCalled();
    });

    it("makes no network call when all tags sanitize to empty", async () => {
      setDeploymentEnv();
      const requestSpy = vi.spyOn(https, "request");

      await expect(
        handler.revalidateTag(["###", "<<<", ",,,"], { expire: 60 }),
      ).resolves.toBeUndefined();
      expect(requestSpy).not.toHaveBeenCalled();
    });
  });

  describe("missing deployment env values", () => {
    it("skips the API call and warns when deployment env values are absent", async () => {
      delete process.env.AMPLIFY_APP_NAME;
      delete process.env.AMPLIFY_ENVIRONMENT_NAME;
      delete process.env.AMPLIFY_DEPLOYMENT_ID;
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const requestSpy = vi.spyOn(https, "request");

      await expect(handler.revalidateTag("tag")).resolves.toBeUndefined();
      expect(requestSpy).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("Missing env vars"),
      );
    });

    it("skips the API call when only some deployment env values are present", async () => {
      process.env.AMPLIFY_APP_NAME = "my-project";
      delete process.env.AMPLIFY_ENVIRONMENT_NAME;
      delete process.env.AMPLIFY_DEPLOYMENT_ID;
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const requestSpy = vi.spyOn(https, "request");

      await expect(handler.revalidateTag("tag")).resolves.toBeUndefined();
      expect(requestSpy).not.toHaveBeenCalled();
    });

    it("hardPurgeTags skips the POST when required env vars are absent", async () => {
      delete process.env.AMPLIFY_APP_NAME;
      delete process.env.AMPLIFY_ENVIRONMENT_NAME;
      delete process.env.AMPLIFY_DEPLOYMENT_ID;
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const requestSpy = vi.spyOn(https, "request");

      await (globalThis as any).__amplifyPurge.hardPurgeTags(["tag"]);

      expect(requestSpy).not.toHaveBeenCalled();
    });
  });

  describe("SigV4 signing", () => {
    it("signs the request with SigV4 when AWS credentials are present", async () => {
      setDeploymentEnv();
      process.env.AWS_ACCESS_KEY_ID = "AKIAIOSFODNN7EXAMPLE";
      process.env.AWS_SECRET_ACCESS_KEY =
        "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
      process.env.AWS_SESSION_TOKEN = "FwoGZXIvYXdzEBY...";
      const { requestSpy } = mockSuccessfulRequest();

      await handler.revalidateTag("my-tag");

      const [, opts] = requestSpy.mock.calls[0] as [URL, any];
      expect(opts.headers["Authorization"]).toMatch(
        /^AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE\//,
      );
      expect(opts.headers["Authorization"]).toContain(
        "/amplifygen3/aws4_request",
      );
      expect(opts.headers["x-amz-date"]).toMatch(/^\d{8}T\d{6}Z$/);
      expect(opts.headers["x-amz-security-token"]).toBe("FwoGZXIvYXdzEBY...");
    });

    it("sends the request unsigned when AWS credentials are absent", async () => {
      setDeploymentEnv();
      delete process.env.AWS_ACCESS_KEY_ID;
      delete process.env.AWS_SECRET_ACCESS_KEY;
      const { requestSpy } = mockSuccessfulRequest();

      await handler.revalidateTag("my-tag");

      const [, opts] = requestSpy.mock.calls[0] as [URL, any];
      expect(opts.headers["Authorization"]).toBeUndefined();
      expect(opts.headers["x-amz-date"]).toBeUndefined();
    });

    it("signs with the region extracted from the endpoint host", async () => {
      setDeploymentEnv();
      process.env.AMPLIFY_API_ENDPOINT =
        "https://abc123.execute-api.eu-west-1.amazonaws.com/test";
      process.env.AWS_ACCESS_KEY_ID = "AKIAIOSFODNN7EXAMPLE";
      process.env.AWS_SECRET_ACCESS_KEY =
        "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
      const { requestSpy } = mockSuccessfulRequest();

      await handler.revalidateTag("my-tag");

      const [, opts] = requestSpy.mock.calls[0] as [URL, any];
      expect(opts.headers["Authorization"]).toContain(
        "/eu-west-1/amplifygen3/aws4_request",
      );
    });

    it("signs with the region embedded in the endpoint host, not AWS_REGION", async () => {
      setDeploymentEnv();
      process.env.AMPLIFY_API_ENDPOINT =
        "https://abc123.execute-api.eu-west-1.amazonaws.com/test";
      process.env.AWS_REGION = "eu-central-1";
      process.env.AWS_ACCESS_KEY_ID = "AKIAIOSFODNN7EXAMPLE";
      process.env.AWS_SECRET_ACCESS_KEY =
        "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
      const { requestSpy } = mockSuccessfulRequest();

      try {
        await handler.revalidateTag("my-tag");
      } finally {
        delete process.env.AWS_REGION;
      }

      const [, opts] = requestSpy.mock.calls[0] as [URL, any];
      expect(opts.headers["Authorization"]).toContain(
        "/eu-west-1/amplifygen3/aws4_request",
      );
    });
  });
});

describe("platform env helpers drift guard", () => {
  // The endpoint / region / identity resolution functions are duplicated across
  // the Next.js and OpenNext handlers because the .cjs files are copied into
  // customer output and cannot share a module until the bundling seam lands.
  // This guard fails the build if any of the copies drift.
  const SHARED_HELPERS = [
    "buildApiEndpoint",
    "resolveRegion",
    "resolveApiBaseUrl",
    "resolveDeploymentIdentity",
  ];

  it.each(SHARED_HELPERS)(
    "%s is byte-identical between the Next.js and OpenNext handlers",
    async (name) => {
      const extract = (src: string, from: string): string => {
        const match = src.match(
          new RegExp(`function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}`),
        );
        expect(match, `${name} not found in ${from}`).not.toBeNull();
        return (match as RegExpMatchArray)[0];
      };
      const testDir = path.dirname(fileURLToPath(import.meta.url));
      const here = path.join(
        testDir,
        "..",
        "src",
        "runtime",
        "amplify-cache-handler.cjs",
      );
      const sibling = path.join(
        testDir,
        "..",
        "src",
        "opennext",
        "runtime",
        "isr-cache-handler.cjs",
      );
      const [a, b] = await Promise.all([
        fsp.readFile(here, "utf-8"),
        fsp.readFile(sibling, "utf-8"),
      ]);
      expect(extract(a, "nextjs")).toBe(extract(b, "opennext"));
    },
  );
});

describe("set() - route handler stale-while-revalidate", () => {
  let handler: InstanceType<typeof CacheHandler>;

  beforeEach(() => {
    handler = new CacheHandler();
  });

  const routeData = (headers: Record<string, string>, kind = "APP_ROUTE") => ({
    kind,
    headers,
  });

  it.each([
    [
      "Next >= 15.2 ctx.cacheControl",
      { cacheControl: { revalidate: 5 } },
      "APP_ROUTE",
    ],
    ["Next 15.0-15.1 ctx.revalidate", { revalidate: 5 }, "APP_ROUTE"],
    ["Next 14 ROUTE kind", { revalidate: 5 }, "ROUTE"],
  ])(
    "adds stale-while-revalidate to s-maxage-only responses (%s)",
    async (_label, ctx, kind) => {
      const data = routeData({ "cache-control": "s-maxage=5" }, kind);

      await handler.set("/api/items", data, ctx);

      expect(data.headers["cache-control"]).toBe(
        "s-maxage=5, stale-while-revalidate=31535995",
      );
    },
  );

  it("writes the header when Next sent no Cache-Control", async () => {
    const data = routeData({ "content-type": "application/json" });

    await handler.set("/api/items", data, { cacheControl: { revalidate: 60 } });

    expect(data.headers["cache-control"]).toBe(
      "s-maxage=60, stale-while-revalidate=31535940",
    );
  });

  it.each([
    [
      "public, s-maxage=5",
      "public, s-maxage=5, stale-while-revalidate=31535995",
    ],
    [
      "max-age=0, s-maxage=5",
      "max-age=0, s-maxage=5, stale-while-revalidate=31535995",
    ],
    ["s-maxage=60", "s-maxage=60, stale-while-revalidate=31535940"],
    [
      "public, max-age=60",
      "public, max-age=60, stale-while-revalidate=31535940",
    ],
    ["public", "public, s-maxage=5, stale-while-revalidate=31535995"],
  ])("preserves existing directives in %s", async (cacheControl, expected) => {
    const data = routeData({ "cache-control": cacheControl });

    await handler.set("/api/items", data, { cacheControl: { revalidate: 5 } });

    expect(data.headers["cache-control"]).toBe(expected);
  });

  it("uses an explicit expire when Next provides one", async () => {
    const data = routeData({ "cache-control": "s-maxage=5" });

    await handler.set("/api/items", data, {
      cacheControl: { revalidate: 5, expire: 60 },
    });

    expect(data.headers["cache-control"]).toBe(
      "s-maxage=5, stale-while-revalidate=55",
    );
  });

  it("caps an INFINITE_CACHE expire at one year", async () => {
    const data = routeData({ "cache-control": "s-maxage=5" });

    await handler.set("/api/items", data, {
      cacheControl: { revalidate: 5, expire: 4294967294 },
    });

    expect(data.headers["cache-control"]).toBe(
      "s-maxage=5, stale-while-revalidate=31535995",
    );
  });

  it("updates a capitalised Cache-Control key in place", async () => {
    const data = routeData({ "Cache-Control": "s-maxage=5" });

    await handler.set("/api/items", data, { cacheControl: { revalidate: 5 } });

    expect(data.headers["Cache-Control"]).toBe(
      "s-maxage=5, stale-while-revalidate=31535995",
    );
    expect(data.headers["cache-control"]).toBeUndefined();
  });

  it.each([
    "s-maxage=0",
    "public, max-age=0",
    "s-maxage=31536000",
    "public, max-age=31536000, immutable",
    "s-maxage=5, stale-while-revalidate=60",
    "s-maxage=5, stale-while-revalidate",
    "s-maxage=5, must-revalidate",
    "s-maxage=5, proxy-revalidate",
    "private, no-cache, no-store, max-age=0, must-revalidate",
  ])("leaves %s unchanged", async (cacheControl) => {
    const data = routeData({ "cache-control": cacheControl });

    await handler.set("/api/items", data, { cacheControl: { revalidate: 5 } });

    expect(data.headers["cache-control"]).toBe(cacheControl);
  });

  it.each([
    ["revalidate false", { cacheControl: { revalidate: false } }],
    ["revalidate 0", { cacheControl: { revalidate: 0 } }],
    [
      "expire not after revalidate",
      { cacheControl: { revalidate: 5, expire: 5 } },
    ],
    ["no context", undefined],
  ])("leaves the header unchanged for %s", async (_label, ctx) => {
    const data = routeData({ "cache-control": "s-maxage=5" });

    await handler.set("/api/items", data, ctx);

    expect(data.headers["cache-control"]).toBe("s-maxage=5");
  });

  it.each(["APP_PAGE", "PAGES", "FETCH", undefined])(
    "does not touch %s entries",
    async (kind) => {
      const data = { kind, headers: { "cache-control": "s-maxage=5" } };

      await handler.set("/page", data, { cacheControl: { revalidate: 5 } });

      expect(data.headers["cache-control"]).toBe("s-maxage=5");
    },
  );

  it("still emits cache tags for a route handler", async () => {
    const data = routeData({
      "cache-control": "s-maxage=5",
      "x-next-cache-tags": "products",
    });

    await handler.set("/api/items", data, { cacheControl: { revalidate: 5 } });

    expect(data.headers["cache-control"]).toBe(
      "s-maxage=5, stale-while-revalidate=31535995",
    );
    expect(data.headers["x-amplify-cache-tags"]).toBe("products");
  });
});

describe("set() - configured expireTime", () => {
  const roots: string[] = [];

  const serverDistDirWith = async (requiredServerFiles?: string) => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "expire-time-"));
    roots.push(root);
    const serverDistDir = path.join(root, ".next", "server");
    await fsp.mkdir(serverDistDir, { recursive: true });
    if (requiredServerFiles !== undefined) {
      await fsp.writeFile(
        path.join(root, ".next", "required-server-files.json"),
        requiredServerFiles,
      );
    }
    return serverDistDir;
  };

  const routeData = () => ({
    kind: "APP_ROUTE",
    headers: { "cache-control": "s-maxage=5" } as Record<string, string>,
  });

  afterEach(async () => {
    await Promise.all(
      roots.splice(0).map((root) => fsp.rm(root, { recursive: true })),
    );
  });

  it.each([
    ["Next >= 15.2 ctx.cacheControl", { cacheControl: { revalidate: 5 } }],
    ["Next 15.1 ctx.revalidate", { revalidate: 5 }],
  ])(
    "uses expireTime from required-server-files.json (%s)",
    async (_label, ctx) => {
      const serverDistDir = await serverDistDirWith(
        JSON.stringify({ config: { expireTime: 600 } }),
      );
      const handler = new CacheHandler({ serverDistDir });
      const data = routeData();

      await handler.set("/rh/a", data, ctx);

      expect(data.headers["cache-control"]).toBe(
        "s-maxage=5, stale-while-revalidate=595",
      );
    },
  );

  it("prefers ctx.cacheControl.expire over the configured expireTime", async () => {
    const serverDistDir = await serverDistDirWith(
      JSON.stringify({ config: { expireTime: 600 } }),
    );
    const handler = new CacheHandler({ serverDistDir });
    const data = routeData();

    await handler.set("/rh/a", data, {
      cacheControl: { revalidate: 5, expire: 60 },
    });

    expect(data.headers["cache-control"]).toBe(
      "s-maxage=5, stale-while-revalidate=55",
    );
  });

  it.each([
    ["missing", undefined],
    ["invalid JSON", "{not json"],
    ["without expireTime", JSON.stringify({ config: {} })],
    [
      "non-numeric expireTime",
      JSON.stringify({ config: { expireTime: "600" } }),
    ],
  ])(
    "falls back to one year when required-server-files.json is %s",
    async (_label, contents) => {
      const serverDistDir = await serverDistDirWith(contents);
      const handler = new CacheHandler({ serverDistDir });
      const data = routeData();

      await handler.set("/rh/a", data, { cacheControl: { revalidate: 5 } });

      expect(data.headers["cache-control"]).toBe(
        "s-maxage=5, stale-while-revalidate=31535995",
      );
    },
  );

  it.each([
    ["no options", undefined],
    ["empty options", {}],
  ])("constructs with %s", async (_label, options) => {
    expect(() => new CacheHandler(options)).not.toThrow();
    const data = routeData();

    await new CacheHandler(options).set("/rh/a", data, {
      cacheControl: { revalidate: 5 },
    });

    expect(data.headers["cache-control"]).toBe(
      "s-maxage=5, stale-while-revalidate=31535995",
    );
  });
});

describe("ensureRouteHandlerStaleWhileRevalidate drift guard", () => {
  it("is byte-identical between the Next.js and OpenNext handlers", async () => {
    const extract = (src: string, from: string): string => {
      const match = src.match(
        /const NEXT_DEFAULT_EXPIRE_SECONDS = [\s\S]*?\nfunction resolveHeaderTtlSeconds\([\s\S]*?\) \{[\s\S]*?\n\}/,
      );
      expect(
        match,
        `ensureRouteHandlerStaleWhileRevalidate not found in ${from}`,
      ).not.toBeNull();
      return (match as RegExpMatchArray)[0];
    };
    const testDir = path.dirname(fileURLToPath(import.meta.url));
    const here = path.join(
      testDir,
      "..",
      "src",
      "runtime",
      "amplify-cache-handler.cjs",
    );
    const sibling = path.join(
      testDir,
      "..",
      "src",
      "opennext",
      "runtime",
      "isr-cache-handler.cjs",
    );
    const [a, b] = await Promise.all([
      fsp.readFile(here, "utf8"),
      fsp.readFile(sibling, "utf8"),
    ]);
    expect(extract(a, here)).toBe(extract(b, sibling));
  });
});
