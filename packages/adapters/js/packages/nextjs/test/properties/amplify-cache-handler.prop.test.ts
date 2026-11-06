import { describe, it, expect, afterEach, vi } from "vitest";
import { EventEmitter } from "node:events";
import {
  hasCustomerCacheHandler,
  isCacheHandlerSupported,
  patchInlinedConfig,
} from "../../src/cache-handler-config.js";
import adapter from "../../src/adapter.js";

// Use require to load the CommonJS cache handler exactly as Next.js would.
const CacheHandler = require("../../src/runtime/amplify-cache-handler.cjs");
const prepareCacheTagsForPurge: (raw: unknown) => string[] =
  CacheHandler.prepareCacheTagsForPurge;

// Use require for https to get the same module singleton as the CJS handler.
const https = require("https");

// Accept-form of the cache-tag charset accepted by the edge cache and the
// cache invalidation API. Kept in sync with the
// strip-form TAG_DISALLOW_PATTERN in amplify-cache-handler.cjs, which is this
// set's complement.
const CACHE_TAG_PATTERN = /^[ %a-zA-Z0-9_.:=~/+@!$&()*-]+$/;

const SUPPORTED_VERSION = "16.2.0";

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.AMPLIFY_PROJECT_NAME;
  delete process.env.AMPLIFY_ENVIRONMENT_NAME;
  delete process.env.AMPLIFY_CP_DEPLOYMENT_ID;
  delete process.env.AMPLIFY_DP_BASE_URL;
  delete process.env.AWS_ACCESS_KEY_ID;
  delete process.env.AWS_SECRET_ACCESS_KEY;
  delete process.env.AWS_SESSION_TOKEN;
  delete process.env.AWS_REGION;
});

describe("Customer cache handler detection", () => {
  const cases: Array<{ label: string; value: unknown; expected: boolean }> = [
    { label: "non-empty string", value: "./my-handler.js", expected: true },
    { label: "single-char string", value: "x", expected: true },
    { label: "empty string", value: "", expected: false },
    { label: "undefined", value: undefined, expected: false },
    { label: "null", value: null, expected: false },
    { label: "number", value: 42, expected: false },
    { label: "boolean", value: true, expected: false },
    { label: "object", value: { path: "x" }, expected: false },
  ];

  for (const { label, value, expected } of cases) {
    it(`returns ${expected} when cacheHandler is ${label}`, () => {
      const config: Record<string, any> = { reactStrictMode: true };
      if (value !== undefined) {
        config.cacheHandler = value;
      }
      expect(hasCustomerCacheHandler(config)).toBe(expected);
    });
  }
});

describe("Build config carries no injected cache handler", () => {
  // The Amplify cache handler is wired in post-build (onBuildComplete), never
  // injected into the build-time config. modifyConfig must only force
  // standalone output during the production build phase.
  const supportedVersions = [
    "16.2.0",
    "16.2.5",
    "16.3.0",
    "17.0.0",
    "20.1.4",
    "16.2.0-canary.3",
  ];
  const baseConfigs: Array<Record<string, any>> = [
    {},
    { output: "standalone" },
    { output: "standalone", basePath: "/app" },
    { reactStrictMode: true, experimental: { ppr: true } },
  ];

  for (const version of supportedVersions) {
    for (const base of baseConfigs) {
      it(`leaves cacheHandler/cacheMaxMemorySize unset, forces standalone (v${version}, ${JSON.stringify(base)})`, async () => {
        const config = { ...base };
        delete (config as any).cacheHandler;
        const result = await adapter.modifyConfig(config, {
          phase: "phase-production-build",
          nextVersion: version,
        });
        expect(result.cacheHandler).toBeUndefined();
        expect(result.cacheMaxMemorySize).toBeUndefined();
        expect(result.output).toBe("standalone");
        for (const key of Object.keys(base)) {
          if (key === "output") continue;
          expect(result[key]).toEqual((base as any)[key]);
        }
      });
    }
  }
});

describe("Customer handler is never overridden", () => {
  const customerHandlers = ["./customer-handler.js", "/abs/handler.cjs", "h"];
  const memSizes: Array<number | undefined> = [undefined, 1, 52428800];

  for (const customerHandler of customerHandlers) {
    for (const memSize of memSizes) {
      it(`leaves cacheHandler "${customerHandler}" and cacheMaxMemorySize ${memSize} unchanged`, async () => {
        const config: Record<string, any> = {
          output: "standalone",
          cacheHandler: customerHandler,
        };
        if (memSize !== undefined) {
          config.cacheMaxMemorySize = memSize;
        }
        const result = await adapter.modifyConfig(config, {
          phase: "phase-production-build",
          nextVersion: SUPPORTED_VERSION,
        });
        expect(result.cacheHandler).toBe(customerHandler);
        expect(result.cacheMaxMemorySize).toBe(config.cacheMaxMemorySize);
      });
    }
  }
});

describe("Inlined-config patch correctness", () => {
  const baseConfigs: Array<Record<string, any>> = [
    { basePath: "", images: { domains: ["example.com"] } },
    { basePath: "/app", cacheHandler: "./customer.js" },
    { basePath: "", cacheMaxMemorySize: 52428800 },
    {
      basePath: "/x",
      images: { domains: ["a.com"], formats: ["image/webp"] },
      experimental: { ppr: true },
      reactStrictMode: true,
    },
  ];

  const expectedExpr = `require("path").join(__dirname, ".next", "amplify-cache-handler.cjs")`;

  for (const config of baseConfigs) {
    it(`appends __dirname-anchored cacheHandler assignment and sets cacheMaxMemorySize 0, preserving other fields (${JSON.stringify(config)})`, () => {
      const source =
        `"use strict";\n` +
        `const nextConfig = ${JSON.stringify(config)};\n` +
        `module.exports = { nextConfig };\n`;

      const patched = patchInlinedConfig(source);

      // The handler is wired via a runtime expression appended after the
      // literal, not a literal string inside it.
      expect(patched).toContain(`nextConfig.cacheHandler = ${expectedExpr};`);

      const prefix = "const nextConfig = ";
      const start = patched.indexOf(prefix) + prefix.length;
      const end = patched.indexOf(";\n", start);
      const parsed = JSON.parse(patched.slice(start, end));

      expect(parsed.cacheMaxMemorySize).toBe(0);
      // Any pre-existing cacheHandler must be removed from the literal.
      expect(parsed.cacheHandler).toBeUndefined();

      for (const key of Object.keys(config)) {
        if (key === "cacheHandler" || key === "cacheMaxMemorySize") continue;
        expect(parsed[key]).toEqual(config[key]);
      }
    });
  }
});

describe("get() always returns null", () => {
  const kinds: Array<string | undefined> = [
    "APP_PAGE",
    "APP_ROUTE",
    "PAGES",
    "FETCH",
    "IMAGE",
    "UNKNOWN_KIND",
    undefined,
  ];
  const keys = ["", "key", "/some/path", "a".repeat(300)];

  for (const kind of kinds) {
    for (const key of keys) {
      it(`returns null for key "${key.slice(0, 16)}" and kind ${kind}`, async () => {
        const handler = new CacheHandler();
        const ctx = kind === undefined ? undefined : { kind };
        const result = await handler.get(key, ctx);
        expect(result).toBeNull();
      });
    }
  }
});

describe("Tag emission round-trip", () => {
  const validTagSets = [
    ["product"],
    ["page", "layout", "data"],
    ["a-tag", "b_tag", "c/tag"],
    ["ABC", "def", "GHI123"],
    ["tag.with.dots", "tag:with:colons", "tag=with=equals"],
    ["tag~tilde", "tag+plus", "tag@at", "tag!bang"],
    ["tag$dollar", "tag&amp", "tag(paren)", "tag*star"],
    Array.from({ length: 10 }, (_, i) => `tag${i}`),
    Array.from({ length: 128 }, (_, i) => `t${i}`),
  ];

  for (const tags of validTagSets) {
    for (const useCtx of [true, false]) {
      it(`emits tags joined by commas via ${useCtx ? "ctx.tags" : "x-next-cache-tags"} [${tags.slice(0, 3).join(", ")}${tags.length > 3 ? "..." : ""}]`, async () => {
        const handler = new CacheHandler();
        let data: any;
        let ctx: any;
        if (useCtx) {
          data = {
            headers: { "x-next-cache-tags": "decoy-should-be-ignored" },
          };
          ctx = { tags };
        } else {
          data = { headers: { "x-next-cache-tags": tags.join(",") } };
          ctx = {};
        }
        await handler.set("key", data, ctx);
        expect(data.headers["x-amplify-cache-tags"]).toBe(tags.join(","));
      });
    }
  }
});

describe("No emission without usable tags", () => {
  // Scenario A: no tag source at all.
  const noSourceHeaderSets = [
    { "content-type": "text/html" },
    { "content-type": "application/json", "cache-control": "no-store" },
    {},
    { "x-other-header": "something" },
  ];

  for (const headers of noSourceHeaderSets) {
    it(`does not emit when no tag source is present (${JSON.stringify(headers)})`, async () => {
      const handler = new CacheHandler();
      const data: any = { headers: { ...headers } };
      await handler.set("key", data, {});
      expect(data.headers["x-amplify-cache-tags"]).toBeUndefined();
    });
  }

  // Scenario B: tags present but every candidate sanitizes to empty. All
  // characters here are outside the canonical charset (space and `%` are now
  // allowed, so they are deliberately absent from these sets).
  const junkTagSets = [["###"], ["###", "<<<"], ["<>", "|||"], ["\t\n", ",,,"]];

  for (const tags of junkTagSets) {
    for (const useCtx of [true, false]) {
      it(`does not emit when all candidates sanitize to empty via ${useCtx ? "ctx.tags" : "header"} [${JSON.stringify(tags)}]`, async () => {
        const handler = new CacheHandler();
        const data: any = { headers: { "content-type": "text/html" } };
        let ctx: any = {};
        if (useCtx) {
          ctx = { tags };
        } else {
          data.headers["x-next-cache-tags"] = tags.join(",");
        }
        await handler.set("key", data, ctx);
        expect(data.headers["x-amplify-cache-tags"]).toBeUndefined();
      });
    }
  }
});

describe("Tag count enforcement", () => {
  const tagCounts = [129, 150, 200, 256, 300];

  for (const count of tagCounts) {
    it(`emits exactly the first 128 tags when ${count} are supplied`, async () => {
      const handler = new CacheHandler();
      const tags = Array.from({ length: count }, (_, i) => `tag${i}`);
      const data: any = { headers: {} };
      await handler.set("key", data, { tags });
      const emitted = data.headers["x-amplify-cache-tags"].split(",");
      expect(emitted.length).toBe(128);
      expect(emitted).toEqual(tags.slice(0, 128));
    });
  }
});

describe("Tag length enforcement", () => {
  const tagLengths = [257, 300, 500, 1000];

  for (const length of tagLengths) {
    it(`truncates a tag of length ${length} to exactly 256 chars`, async () => {
      const handler = new CacheHandler();
      const longTag = "a".repeat(length);
      const data: any = { headers: {} };
      await handler.set("key", data, { tags: [longTag] });
      const emitted = data.headers["x-amplify-cache-tags"];
      expect(emitted.length).toBe(256);
      expect(emitted).toBe(longTag.slice(0, 256));
    });
  }

  it("does not truncate a tag of exactly 256 chars", async () => {
    const handler = new CacheHandler();
    const tag = "b".repeat(256);
    const data: any = { headers: {} };
    await handler.set("key", data, { tags: [tag] });
    expect(data.headers["x-amplify-cache-tags"]).toBe(tag);
  });
});

describe("Tag character sanitization", () => {
  const inputsWithInvalidChars = [
    ["hello world", "tag#hash"],
    ["emoji😀tag"],
    ["tab\there", "newline\ntag"],
    ["<script>alert</script>"],
    ["tag with spaces"],
    ["percent%encoded"],
    ["square[brackets]", "curly{braces}"],
    ["quote'tag", 'double"tag'],
    ["backslash\\tag"],
    ["semicolon;tag", "question?tag"],
    ["_N_T_/layout", "_N_T_ with space"],
  ];

  for (const tags of inputsWithInvalidChars) {
    it(`emits only Cache_Tag_Pattern chars for [${tags.join(", ")}]`, async () => {
      const handler = new CacheHandler();
      const data: any = { headers: {} };
      await handler.set("key", data, { tags });
      const emitted = data.headers["x-amplify-cache-tags"];
      if (emitted) {
        for (const tag of emitted.split(",")) {
          expect(tag.length).toBeGreaterThan(0);
          expect(tag).toMatch(CACHE_TAG_PATTERN);
        }
      }
    });
  }
});

describe("Tag deduplication", () => {
  const duplicateSets = [
    ["alpha", "beta", "alpha"],
    ["tag1", "tag1", "tag1"],
    ["a", "b", "c", "a", "b"],
    ["page", "layout", "page", "data", "layout"],
    Array.from({ length: 20 }, (_, i) => `dup${i % 5}`),
  ];

  for (const tags of duplicateSets) {
    it(`deduplicates [${tags.slice(0, 4).join(", ")}${tags.length > 4 ? "..." : ""}]`, async () => {
      const handler = new CacheHandler();
      const data: any = { headers: {} };
      await handler.set("key", data, { tags });
      const emitted = data.headers["x-amplify-cache-tags"];
      if (emitted) {
        const list = emitted.split(",");
        expect(list.length).toBe(new Set(list).size);
      }
    });
  }
});

describe("Sanitization idempotence", () => {
  const inputs: unknown[] = [
    ["hello world", "foo#bar"],
    ["special$chars"],
    ["valid-tag", "also_valid", "path/tag"],
    ["emoji😀", "tab\there"],
    ["MiXeD123", "under_score"],
    ["<html>", "a&b"],
    "comma,separated,string",
    Array.from({ length: 10 }, (_, i) => `test${i}#hash`),
  ];

  for (const input of inputs) {
    it(`sanitize(sanitize(x)) === sanitize(x) for ${JSON.stringify(input).slice(0, 40)}`, () => {
      const once = prepareCacheTagsForPurge(input);
      const twice = prepareCacheTagsForPurge(once);
      expect(twice).toEqual(once);
    });
  }

  const alreadyValidSets = [
    ["product"],
    ["page", "layout", "data"],
    ["a-tag", "b_tag", "c/tag", "d.e", "f:g"],
    Array.from({ length: 128 }, (_, i) => `t${i}`),
  ];

  for (const tags of alreadyValidSets) {
    it(`is a no-op on already-valid tags [${tags.slice(0, 3).join(", ")}${tags.length > 3 ? "..." : ""}]`, () => {
      expect(prepareCacheTagsForPurge(tags)).toEqual(tags);
    });
  }
});

describe("Cache-Control header preservation", () => {
  const cacheControlValues = [
    "public, max-age=31536000, immutable",
    "no-store",
    "private, no-cache",
    "s-maxage=3600, stale-while-revalidate=60",
    "max-age=0, must-revalidate",
  ];
  const headerKeys = ["Cache-Control", "cache-control"];
  const tagSets = [["page", "layout"], ["product/123"]];

  for (const cacheControl of cacheControlValues) {
    for (const headerKey of headerKeys) {
      for (const tags of tagSets) {
        it(`preserves ${headerKey} "${cacheControl}" with tags [${tags.join(", ")}]`, async () => {
          const handler = new CacheHandler();
          const data: any = { headers: { [headerKey]: cacheControl } };
          await handler.set("key", data, { tags });
          expect(data.headers[headerKey]).toBe(cacheControl);
        });
      }
    }
  }
});

describe("Version gate", () => {
  const supported = [
    "16.2.0",
    "16.2.1",
    "16.3.0",
    "17.0.0",
    "20.1.4",
    "16.2.0-canary.3",
    "16.2.0+build.5",
    "16.10.0",
  ];
  const unsupported = [
    "16.1.9",
    "16.1.0",
    "16.0.0",
    "15.5.0",
    "14.2.0",
    "13.4.0",
    "1.0.0",
  ];

  for (const version of supported) {
    it(`returns true for ${version}`, () => {
      expect(isCacheHandlerSupported(version)).toBe(true);
    });
  }

  for (const version of unsupported) {
    it(`returns false for ${version}`, () => {
      expect(isCacheHandlerSupported(version)).toBe(false);
    });
  }
});

describe("StartCacheRevalidation request construction", () => {
  const tagInputs: unknown[] = [
    "single-tag",
    ["tag1", "tag2"],
    ["hello world", "valid-tag"],
    "comma,separated",
  ];
  const envs = [
    { project: "my-project", environment: "main", deployment: "dep123" },
    { project: "p", environment: "e", deployment: "d" },
    { project: "proj-1", environment: "prod", deployment: "abc-def-123" },
  ];

  for (const tagsInput of tagInputs) {
    for (const env of envs) {
      it(`POSTs sanitized tags and deployment fields for ${JSON.stringify(tagsInput)} / ${env.project}`, async () => {
        process.env.AMPLIFY_PROJECT_NAME = env.project;
        process.env.AMPLIFY_ENVIRONMENT_NAME = env.environment;
        process.env.AMPLIFY_CP_DEPLOYMENT_ID = env.deployment;
        process.env.AMPLIFY_DP_BASE_URL =
          "https://test-dp.execute-api.us-east-1.amazonaws.com/test";

        const mockReq = new EventEmitter() as any;
        mockReq.write = vi.fn();
        mockReq.end = vi.fn();
        mockReq.setTimeout = vi.fn();
        mockReq.destroy = vi.fn();

        const mockRes = new EventEmitter() as any;
        mockRes.statusCode = 202;
        mockRes.resume = vi.fn();

        const requestSpy = vi
          .spyOn(https, "request")
          .mockImplementation((_url: any, _opts: any, cb: any) => {
            process.nextTick(() => {
              cb(mockRes);
              process.nextTick(() => mockRes.emit("end"));
            });
            return mockReq;
          });

        const handler = new CacheHandler();
        await handler.revalidateTag(tagsInput, { expire: 60 });

        expect(requestSpy).toHaveBeenCalledTimes(1);
        const [url, opts] = requestSpy.mock.calls[0] as [URL, any];
        expect(url.pathname.endsWith("/runtime/start-cache-revalidation")).toBe(
          true,
        );
        expect(opts.method).toBe("POST");

        const payload = JSON.parse(mockReq.write.mock.calls[0][0]);
        expect(payload.AppName).toBe(env.project);
        expect(payload.EnvironmentName).toBe(env.environment);
        expect(payload.DeploymentId).toBe(env.deployment);
        expect(payload.CacheTags).toEqual(prepareCacheTagsForPurge(tagsInput));
        expect(payload.ExpirationPeriodSeconds).toBe(60);
      });
    }
  }
});

describe("invalidation routing and ExpirationPeriodSeconds from durations", () => {
  // mode "purge" -> ResetCache (hard, immediate); mode "revalidate" ->
  // StartCacheRevalidation (soft, SWR) with optional ExpirationPeriodSeconds.
  const cases: Array<{
    durations: unknown;
    mode: "purge" | "revalidate";
    expected: number | undefined;
  }> = [
    { durations: undefined, mode: "purge", expected: undefined },
    { durations: { expire: 0 }, mode: "purge", expected: undefined },
    { durations: {}, mode: "revalidate", expected: undefined },
    { durations: { expire: 60 }, mode: "revalidate", expected: 60 },
    {
      durations: { expire: 31536000 },
      mode: "revalidate",
      expected: 31536000,
    },
    {
      durations: { expire: 31536001 },
      mode: "revalidate",
      expected: undefined,
    },
    {
      durations: { expire: 2147483647 },
      mode: "revalidate",
      expected: undefined,
    },
    // INFINITE_CACHE (0xfffffffe) — the "default" cacheLife profile's expire,
    // above the ExpirationPeriodSeconds @range max → soft purge, no
    // ExpirationPeriodSeconds.
    {
      durations: { expire: 4294967294 },
      mode: "revalidate",
      expected: undefined,
    },
    {
      durations: { expire: Infinity },
      mode: "revalidate",
      expected: undefined,
    },
    { durations: { expire: -5 }, mode: "revalidate", expected: undefined },
    { durations: { expire: 1.5 }, mode: "revalidate", expected: undefined },
    { durations: { expire: "60" }, mode: "revalidate", expected: undefined },
  ];

  for (const { durations, mode, expected } of cases) {
    it(`routes durations ${JSON.stringify(durations)} to ${mode} with ExpirationPeriodSeconds ${expected}`, async () => {
      process.env.AMPLIFY_PROJECT_NAME = "p";
      process.env.AMPLIFY_ENVIRONMENT_NAME = "e";
      process.env.AMPLIFY_CP_DEPLOYMENT_ID = "d";
      process.env.AMPLIFY_DP_BASE_URL =
        "https://test-dp.execute-api.us-east-1.amazonaws.com/test";

      const mockReq = new EventEmitter() as any;
      mockReq.write = vi.fn();
      mockReq.end = vi.fn();
      mockReq.setTimeout = vi.fn();
      mockReq.destroy = vi.fn();

      const mockRes = new EventEmitter() as any;
      mockRes.statusCode = 202;
      mockRes.resume = vi.fn();

      const requestSpy = vi
        .spyOn(https, "request")
        .mockImplementation((_url: any, _opts: any, cb: any) => {
          process.nextTick(() => {
            cb(mockRes);
            process.nextTick(() => mockRes.emit("end"));
          });
          return mockReq;
        });

      const handler = new CacheHandler();
      await handler.revalidateTag("my-tag", durations);

      const [url] = requestSpy.mock.calls[0] as [URL, any];
      const expectedPath =
        mode === "purge"
          ? "/runtime/reset-cache"
          : "/runtime/start-cache-revalidation";
      expect(url.pathname.endsWith(expectedPath)).toBe(true);

      const payload = JSON.parse(mockReq.write.mock.calls[0][0]);
      if (expected === undefined) {
        expect(payload).not.toHaveProperty("ExpirationPeriodSeconds");
      } else {
        expect(payload.ExpirationPeriodSeconds).toBe(expected);
      }
    });
  }
});
