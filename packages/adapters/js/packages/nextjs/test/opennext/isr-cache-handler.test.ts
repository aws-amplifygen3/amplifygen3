import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { EventEmitter } from "events";
import os from "node:os";
import path from "node:path";

// Use require for http/https to get the same module singleton as the CJS cache handler
const http = require("http");
const https = require("https");
const fsp = require("fs/promises");

vi.mock("node:fs");
vi.mock("@opennextjs/aws/build/helper.js", () => ({
  compareSemver: vi.fn(),
}));
vi.mock("@opennextjs/aws/logger.js", () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import fs from "node:fs";
import * as buildHelper from "@opennextjs/aws/build/helper.js";
import {
  hasCustomerCacheHandler,
  injectIsrCacheHandler,
} from "../../src/opennext/createAmplifyBundle.js";

const CacheHandler = require("../../src/opennext/runtime/isr-cache-handler.cjs");

describe("ISR Cache Handler Methods", () => {
  let handler: InstanceType<typeof CacheHandler>;

  beforeEach(() => {
    handler = new CacheHandler();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    delete process.env.AMPLIFY_PROJECT_NAME;
    delete process.env.AMPLIFY_ENVIRONMENT_NAME;
    delete process.env.AMPLIFY_CP_DEPLOYMENT_ID;
    delete process.env.AMPLIFY_DP_BASE_URL;
    delete process.env.AWS_ACCESS_KEY_ID;
    delete process.env.AWS_SECRET_ACCESS_KEY;
    delete process.env.AWS_SESSION_TOKEN;
    delete process.env.AWS_REGION;
    delete process.env.AMPLIFY_DP_REGION;
    delete process.env.AMPLIFY_DP_STAGE;
  });

  describe("get()", () => {
    it("returns null for any key/context", async () => {
      expect(await handler.get("some-key", {})).toBeNull();
      expect(await handler.get("another-key")).toBeNull();
      expect(await handler.get("", { kind: "APP_PAGE" })).toBeNull();
    });
  });

  describe("set()", () => {
    it("emits x-amplify-cache-tags when x-next-cache-tags is present", async () => {
      const data = {
        headers: { "x-next-cache-tags": "tag1,tag2,tag3" },
      };

      await handler.set("key", data, {});

      expect(data.headers["x-amplify-cache-tags"]).toBe("tag1,tag2,tag3");
    });

    it("does not emit x-amplify-cache-tags when x-next-cache-tags is absent", async () => {
      const data = {
        headers: { "content-type": "text/html" },
      };

      await handler.set("key", data, {});

      expect(data.headers["x-amplify-cache-tags"]).toBeUndefined();
    });

    it("does not emit x-amplify-cache-tags when data.headers is undefined", async () => {
      const data = { body: "hello" };

      await handler.set("key", data, {});

      expect((data as any).headers).toBeUndefined();
    });

    it("does not emit x-amplify-cache-tags when data is null", async () => {
      await expect(handler.set("key", null, {})).resolves.toBeUndefined();
    });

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
    });

    it("handles frozen data objects gracefully (logs warning, no throw)", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const data = Object.freeze({
        headers: Object.freeze({ "x-next-cache-tags": "tag1" }),
      });

      await expect(handler.set("key", data, {})).resolves.toBeUndefined();
      expect(warnSpy).toHaveBeenCalled();
    });
  });

  describe("tag sanitization", () => {
    it("truncates tags exceeding 256 characters to 256", async () => {
      const longTag = "a".repeat(300);
      const data = {
        headers: { "x-next-cache-tags": longTag },
      };

      await handler.set("key", data, {});

      const emitted = data.headers["x-amplify-cache-tags"];
      expect(emitted).toBeDefined();
      expect(emitted.length).toBe(256);
      expect(emitted).toBe("a".repeat(256));
    });

    it("truncates tag count to first 128 when more than 128 tags", async () => {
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

    it("percent-encodes dynamic-route brackets instead of dropping the tag", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const data = {
        headers: {
          "x-next-cache-tags": "_N_T_/blog/[slug]/page,_N_T_/blog/hello",
        },
      };

      await handler.set("key", data, {});

      // Brackets are out of charset but appear in every dynamic-route template
      // tag; encoding keeps them purgeable instead of dropping them whole.
      expect(data.headers["x-amplify-cache-tags"].split(",")).toEqual([
        "_N_T_/blog/%5Bslug%5D/page",
        "_N_T_/blog/hello",
      ]);
      expect(warnSpy).not.toHaveBeenCalledWith(
        expect.stringContaining("Dropping cache tag"),
      );
      warnSpy.mockRestore();
    });

    it("drops a tag with a disallowed char whole and warns, keeping clean tags", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const data = {
        headers: {
          "x-next-cache-tags": "hello#world,foo@bar,valid-tag_1/path",
        },
      };

      await handler.set("key", data, {});

      const emitted = data.headers["x-amplify-cache-tags"].split(",");
      // `#` is outside the downstream charset: the whole tag is dropped, not
      // mangled onto `helloworld` (which would collide with a legit tag).
      expect(emitted).not.toContain("helloworld");
      expect(emitted).not.toContain("hello#world");
      // Clean tags in the widened allow-set survive unchanged.
      expect(emitted).toContain("foo@bar");
      expect(emitted).toContain("valid-tag_1/path");
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("hello#world"),
      );
      // The warning names WHICH char tripped the skip so an operator can see why.
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('disallowed character(s) "#"'),
      );
    });

    it("drops a unicode tag whole and warns, keeping the clean neighbor", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const data = {
        headers: { "x-next-cache-tags": "café,plain" },
      };

      await handler.set("key", data, {});

      const emitted = data.headers["x-amplify-cache-tags"].split(",");
      // `é` is outside the downstream charset: drop `café` whole rather than
      // mangling it to `caf`.
      expect(emitted).toEqual(["plain"]);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("café"));
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('disallowed character(s) "é"'),
      );
    });

    it("drops a fully-invalid tag and warns, keeping the clean neighbors", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const data = {
        headers: { "x-next-cache-tags": "valid,#|<>,another" },
      };

      await handler.set("key", data, {});

      const emitted = data.headers["x-amplify-cache-tags"].split(",");
      expect(emitted).toEqual(["valid", "another"]);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("#|<>"));
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('disallowed character(s) "#|<>"'),
      );
    });

    it("deduplicates identical clean tags", async () => {
      const data = {
        headers: { "x-next-cache-tags": "hello,hello,world" },
      };

      await handler.set("key", data, {});

      const emitted = data.headers["x-amplify-cache-tags"].split(",");
      expect(emitted).toEqual(["hello", "world"]);
    });
  });

  describe("revalidateTag()", () => {
    it("sends POST to correct endpoint with correct payload", async () => {
      process.env.AMPLIFY_PROJECT_NAME = "my-project";
      process.env.AMPLIFY_ENVIRONMENT_NAME = "main";
      process.env.AMPLIFY_CP_DEPLOYMENT_ID = "dep123";
      process.env.AMPLIFY_DP_BASE_URL =
        "https://test-dp.execute-api.us-east-1.amazonaws.com/test";

      const mockRes = new EventEmitter() as any;
      mockRes.statusCode = 202;
      mockRes.resume = vi.fn();

      const mockReq = new EventEmitter() as any;
      mockReq.write = vi.fn();
      mockReq.end = vi.fn();
      mockReq.setTimeout = vi.fn();
      mockReq.destroy = vi.fn();

      const requestSpy = vi
        .spyOn(https, "request")
        .mockImplementation((_url: any, _opts: any, cb: any) => {
          process.nextTick(() => {
            cb(mockRes);
            process.nextTick(() => mockRes.emit("end"));
          });
          return mockReq;
        });

      await handler.revalidateTag("my-tag");

      expect(requestSpy).toHaveBeenCalled();
      const [url, opts] = requestSpy.mock.calls[0];
      expect((url as URL).pathname).toBe("/test/runtime/reset-cache");
      expect(opts.method).toBe("POST");
      expect(mockReq.write).toHaveBeenCalledWith(
        JSON.stringify({
          AppName: "my-project",
          EnvironmentName: "main",
          DeploymentId: "dep123",
          CacheTags: ["my-tag"],
        }),
      );
      expect(mockReq.end).toHaveBeenCalled();
    });

    it("does not send a purge request when there are no valid tags (empty array)", async () => {
      // ResetCache rejects an empty CacheTags array with a 400. Next can call
      // revalidateTag with no usable tags, so hardPurgeTags must skip the call
      // entirely rather than fire a doomed request. (regression guard)
      process.env.AMPLIFY_PROJECT_NAME = "my-project";
      process.env.AMPLIFY_ENVIRONMENT_NAME = "main";
      process.env.AMPLIFY_CP_DEPLOYMENT_ID = "dep123";
      process.env.AMPLIFY_DP_BASE_URL =
        "https://test-dp.execute-api.us-east-1.amazonaws.com/test";

      const requestSpy = vi.spyOn(https, "request");

      await handler.revalidateTag([]);

      expect(requestSpy).not.toHaveBeenCalled();
    });

    it("does not send a purge request when all tags are dropped by the charset filter", async () => {
      process.env.AMPLIFY_PROJECT_NAME = "my-project";
      process.env.AMPLIFY_ENVIRONMENT_NAME = "main";
      process.env.AMPLIFY_CP_DEPLOYMENT_ID = "dep123";
      process.env.AMPLIFY_DP_BASE_URL =
        "https://test-dp.execute-api.us-east-1.amazonaws.com/test";

      const requestSpy = vi.spyOn(https, "request");

      // A tag consisting only of disallowed characters is dropped whole, leaving
      // zero prepared tags — must not fire a request.
      await handler.revalidateTag(["\u{1F600}"]);

      expect(requestSpy).not.toHaveBeenCalled();
    });

    it("does not send a purge request for empty-string / nullish tag input", async () => {
      process.env.AMPLIFY_PROJECT_NAME = "my-project";
      process.env.AMPLIFY_ENVIRONMENT_NAME = "main";
      process.env.AMPLIFY_CP_DEPLOYMENT_ID = "dep123";
      process.env.AMPLIFY_DP_BASE_URL =
        "https://test-dp.execute-api.us-east-1.amazonaws.com/test";

      const requestSpy = vi.spyOn(https, "request");

      await handler.revalidateTag("");
      await handler.revalidateTag(undefined as any);

      expect(requestSpy).not.toHaveBeenCalled();
    });

    it("handles array of tags", async () => {
      process.env.AMPLIFY_PROJECT_NAME = "my-project";
      process.env.AMPLIFY_ENVIRONMENT_NAME = "main";
      process.env.AMPLIFY_CP_DEPLOYMENT_ID = "dep123";
      process.env.AMPLIFY_DP_BASE_URL =
        "https://test-dp.execute-api.us-east-1.amazonaws.com/test";

      const mockRes = new EventEmitter() as any;
      mockRes.statusCode = 202;
      mockRes.resume = vi.fn();

      const mockReq = new EventEmitter() as any;
      mockReq.write = vi.fn();
      mockReq.end = vi.fn();
      mockReq.setTimeout = vi.fn();
      mockReq.destroy = vi.fn();

      vi.spyOn(https, "request").mockImplementation(
        (_url: any, _opts: any, cb: any) => {
          process.nextTick(() => {
            cb(mockRes);
            process.nextTick(() => mockRes.emit("end"));
          });
          return mockReq;
        },
      );

      await handler.revalidateTag(["tag1", "tag2"]);

      expect(mockReq.write).toHaveBeenCalledWith(
        JSON.stringify({
          AppName: "my-project",
          EnvironmentName: "main",
          DeploymentId: "dep123",
          CacheTags: ["tag1", "tag2"],
        }),
      );
    });

    it("sends purge request with identifiers and cacheTags in the body", async () => {
      process.env.AMPLIFY_PROJECT_NAME = "my-project";
      process.env.AMPLIFY_ENVIRONMENT_NAME = "main";
      process.env.AMPLIFY_CP_DEPLOYMENT_ID = "dep123";
      process.env.AMPLIFY_DP_BASE_URL =
        "https://test-dp.execute-api.us-east-1.amazonaws.com/test";

      const mockRes = new EventEmitter() as any;
      mockRes.statusCode = 202;
      mockRes.resume = vi.fn();

      const mockReq = new EventEmitter() as any;
      mockReq.write = vi.fn();
      mockReq.end = vi.fn();
      mockReq.setTimeout = vi.fn();
      mockReq.destroy = vi.fn();

      vi.spyOn(https, "request").mockImplementation(
        (_url: any, _opts: any, cb: any) => {
          process.nextTick(() => {
            cb(mockRes);
            process.nextTick(() => mockRes.emit("end"));
          });
          return mockReq;
        },
      );

      await handler.revalidateTag("my-tag");

      const payload = JSON.parse(mockReq.write.mock.calls[0][0]);
      expect(payload).toEqual({
        AppName: "my-project",
        EnvironmentName: "main",
        DeploymentId: "dep123",
        CacheTags: ["my-tag"],
      });
    });

    it("handles API errors gracefully (no throw)", async () => {
      process.env.AMPLIFY_PROJECT_NAME = "my-project";
      process.env.AMPLIFY_ENVIRONMENT_NAME = "main";
      process.env.AMPLIFY_CP_DEPLOYMENT_ID = "dep123";
      process.env.AMPLIFY_DP_BASE_URL =
        "https://test-dp.execute-api.us-east-1.amazonaws.com/test";
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      const mockRes = new EventEmitter() as any;
      mockRes.statusCode = 500;

      const mockReq = new EventEmitter() as any;
      mockReq.write = vi.fn();
      mockReq.end = vi.fn();
      mockReq.setTimeout = vi.fn();
      mockReq.destroy = vi.fn();

      vi.spyOn(https, "request").mockImplementation(
        (_url: any, _opts: any, cb: any) => {
          process.nextTick(() => {
            cb(mockRes);
            process.nextTick(() => mockRes.emit("end"));
          });
          return mockReq;
        },
      );

      await expect(handler.revalidateTag("tag")).resolves.toBeUndefined();
      expect(errorSpy).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          message: expect.stringContaining("ResetCache API returned 500"),
        }),
      );
    });

    it("handles network errors gracefully (no throw)", async () => {
      process.env.AMPLIFY_PROJECT_NAME = "my-project";
      process.env.AMPLIFY_ENVIRONMENT_NAME = "main";
      process.env.AMPLIFY_CP_DEPLOYMENT_ID = "dep123";
      process.env.AMPLIFY_DP_BASE_URL =
        "https://test-dp.execute-api.us-east-1.amazonaws.com/test";
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      const mockReq = new EventEmitter() as any;
      mockReq.write = vi.fn();
      mockReq.end = vi.fn();
      mockReq.setTimeout = vi.fn();
      mockReq.destroy = vi.fn();

      vi.spyOn(https, "request").mockImplementation(() => {
        process.nextTick(() =>
          mockReq.emit("error", new Error("ECONNREFUSED")),
        );
        return mockReq;
      });

      await expect(handler.revalidateTag("tag")).resolves.toBeUndefined();
      expect(errorSpy).toHaveBeenCalled();
    });

    it("handles request timeout gracefully (no throw)", async () => {
      process.env.AMPLIFY_PROJECT_NAME = "my-project";
      process.env.AMPLIFY_ENVIRONMENT_NAME = "main";
      process.env.AMPLIFY_CP_DEPLOYMENT_ID = "dep123";
      process.env.AMPLIFY_DP_BASE_URL =
        "https://test-dp.execute-api.us-east-1.amazonaws.com/test";
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      const mockReq = new EventEmitter() as any;
      mockReq.write = vi.fn();
      mockReq.end = vi.fn();
      mockReq.setTimeout = vi.fn((ms, cb) => {
        process.nextTick(cb);
      });
      mockReq.destroy = vi.fn((err) => {
        process.nextTick(() => mockReq.emit("error", err));
      });

      vi.spyOn(https, "request").mockImplementation(() => {
        return mockReq;
      });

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

    it("handles missing env vars gracefully", async () => {
      delete process.env.AMPLIFY_PROJECT_NAME;
      delete process.env.AMPLIFY_ENVIRONMENT_NAME;
      delete process.env.AMPLIFY_CP_DEPLOYMENT_ID;
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

      await expect(handler.revalidateTag("tag")).resolves.toBeUndefined();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining("Missing env vars"),
      );
    });

    it("fails closed (no request) when AMPLIFY_DP_BASE_URL is not set", async () => {
      process.env.AMPLIFY_PROJECT_NAME = "my-project";
      process.env.AMPLIFY_ENVIRONMENT_NAME = "main";
      process.env.AMPLIFY_CP_DEPLOYMENT_ID = "dep123";
      delete process.env.AMPLIFY_DP_BASE_URL;
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const requestSpy = vi.spyOn(https, "request");

      await expect(handler.revalidateTag("tag")).resolves.toBeUndefined();

      expect(requestSpy).not.toHaveBeenCalled();
    });

    it("constructs the standard regional endpoint when AMPLIFY_DP_BASE_URL is not set", async () => {
      process.env.AMPLIFY_PROJECT_NAME = "my-project";
      process.env.AMPLIFY_ENVIRONMENT_NAME = "main";
      process.env.AMPLIFY_CP_DEPLOYMENT_ID = "dep123";
      delete process.env.AMPLIFY_DP_BASE_URL;
      process.env.AWS_REGION = "eu-north-1";

      const mockRes = new EventEmitter() as any;
      mockRes.statusCode = 202;
      mockRes.resume = vi.fn();
      const mockReq = new EventEmitter() as any;
      mockReq.write = vi.fn();
      mockReq.end = vi.fn();
      mockReq.setTimeout = vi.fn();
      mockReq.destroy = vi.fn();
      const requestSpy = vi
        .spyOn(https, "request")
        .mockImplementation((_url: any, _opts: any, cb: any) => {
          process.nextTick(() => {
            cb(mockRes);
            process.nextTick(() => mockRes.emit("end"));
          });
          return mockReq;
        });

      await handler.revalidateTag("my-tag");

      const [url] = requestSpy.mock.calls[0];
      expect((url as URL).host).toBe("amplifygen3.eu-north-1.api.aws");
      expect((url as URL).pathname).toBe("/runtime/reset-cache");
    });

    it("constructs the stage-suffixed endpoint when AMPLIFY_DP_STAGE is set", async () => {
      process.env.AMPLIFY_PROJECT_NAME = "my-project";
      process.env.AMPLIFY_ENVIRONMENT_NAME = "main";
      process.env.AMPLIFY_CP_DEPLOYMENT_ID = "dep123";
      delete process.env.AMPLIFY_DP_BASE_URL;
      process.env.AWS_REGION = "us-east-1";
      process.env.AMPLIFY_DP_STAGE = "staging";

      const mockRes = new EventEmitter() as any;
      mockRes.statusCode = 202;
      mockRes.resume = vi.fn();
      const mockReq = new EventEmitter() as any;
      mockReq.write = vi.fn();
      mockReq.end = vi.fn();
      mockReq.setTimeout = vi.fn();
      mockReq.destroy = vi.fn();
      const requestSpy = vi
        .spyOn(https, "request")
        .mockImplementation((_url: any, _opts: any, cb: any) => {
          process.nextTick(() => {
            cb(mockRes);
            process.nextTick(() => mockRes.emit("end"));
          });
          return mockReq;
        });

      await handler.revalidateTag("my-tag");

      const [url] = requestSpy.mock.calls[0];
      expect((url as URL).host).toBe("amplifygen3-staging.us-east-1.api.aws");
    });

    it("includes SigV4 Authorization header when AWS credentials are present", async () => {
      process.env.AMPLIFY_PROJECT_NAME = "my-project";
      process.env.AMPLIFY_ENVIRONMENT_NAME = "main";
      process.env.AMPLIFY_CP_DEPLOYMENT_ID = "dep123";
      process.env.AMPLIFY_DP_BASE_URL =
        "https://test-dp.execute-api.us-east-1.amazonaws.com/test";
      process.env.AWS_ACCESS_KEY_ID = "AKIAIOSFODNN7EXAMPLE";
      process.env.AWS_SECRET_ACCESS_KEY =
        "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
      process.env.AWS_SESSION_TOKEN = "FwoGZXIvYXdzEBY...";

      const mockRes = new EventEmitter() as any;
      mockRes.statusCode = 202;
      mockRes.resume = vi.fn();

      const mockReq = new EventEmitter() as any;
      mockReq.write = vi.fn();
      mockReq.end = vi.fn();
      mockReq.setTimeout = vi.fn();
      mockReq.destroy = vi.fn();

      const requestSpy = vi
        .spyOn(https, "request")
        .mockImplementation((_url: any, opts: any, cb: any) => {
          process.nextTick(() => {
            cb(mockRes);
            process.nextTick(() => mockRes.emit("end"));
          });
          return mockReq;
        });

      await handler.revalidateTag("my-tag");

      const [, opts] = requestSpy.mock.calls[0];
      expect(opts.headers["Authorization"]).toMatch(
        /^AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE\//,
      );
      expect(opts.headers["Authorization"]).toContain(
        "/amplifygen3/aws4_request",
      );
      expect(opts.headers["x-amz-date"]).toMatch(/^\d{8}T\d{6}Z$/);
      expect(opts.headers["x-amz-security-token"]).toBe("FwoGZXIvYXdzEBY...");
    });

    it("sends request without Authorization when AWS credentials are missing", async () => {
      process.env.AMPLIFY_PROJECT_NAME = "my-project";
      process.env.AMPLIFY_ENVIRONMENT_NAME = "main";
      process.env.AMPLIFY_CP_DEPLOYMENT_ID = "dep123";
      process.env.AMPLIFY_DP_BASE_URL =
        "https://test-dp.execute-api.us-east-1.amazonaws.com/test";
      delete process.env.AWS_ACCESS_KEY_ID;
      delete process.env.AWS_SECRET_ACCESS_KEY;

      const mockRes = new EventEmitter() as any;
      mockRes.statusCode = 202;
      mockRes.resume = vi.fn();

      const mockReq = new EventEmitter() as any;
      mockReq.write = vi.fn();
      mockReq.end = vi.fn();
      mockReq.setTimeout = vi.fn();
      mockReq.destroy = vi.fn();

      const requestSpy = vi
        .spyOn(https, "request")
        .mockImplementation((_url: any, opts: any, cb: any) => {
          process.nextTick(() => {
            cb(mockRes);
            process.nextTick(() => mockRes.emit("end"));
          });
          return mockReq;
        });

      await handler.revalidateTag("my-tag");

      const [, opts] = requestSpy.mock.calls[0];
      expect(opts.headers["Authorization"]).toBeUndefined();
      expect(opts.headers["x-amz-date"]).toBeUndefined();
    });

    it("signs with correct region extracted from endpoint URL", async () => {
      process.env.AMPLIFY_PROJECT_NAME = "my-project";
      process.env.AMPLIFY_ENVIRONMENT_NAME = "main";
      process.env.AMPLIFY_CP_DEPLOYMENT_ID = "dep123";
      process.env.AMPLIFY_DP_BASE_URL =
        "https://abc123.execute-api.eu-west-1.amazonaws.com/test";
      process.env.AWS_ACCESS_KEY_ID = "AKIAIOSFODNN7EXAMPLE";
      process.env.AWS_SECRET_ACCESS_KEY =
        "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";

      const mockRes = new EventEmitter() as any;
      mockRes.statusCode = 202;
      mockRes.resume = vi.fn();

      const mockReq = new EventEmitter() as any;
      mockReq.write = vi.fn();
      mockReq.end = vi.fn();
      mockReq.setTimeout = vi.fn();
      mockReq.destroy = vi.fn();

      const requestSpy = vi
        .spyOn(https, "request")
        .mockImplementation((_url: any, opts: any, cb: any) => {
          process.nextTick(() => {
            cb(mockRes);
            process.nextTick(() => mockRes.emit("end"));
          });
          return mockReq;
        });

      await handler.revalidateTag("my-tag");

      const [, opts] = requestSpy.mock.calls[0];
      expect(opts.headers["Authorization"]).toContain(
        "/eu-west-1/amplifygen3/aws4_request",
      );
    });

    it("sanitizes tags through the shared sanitizer before purging", async () => {
      process.env.AMPLIFY_PROJECT_NAME = "my-project";
      process.env.AMPLIFY_ENVIRONMENT_NAME = "main";
      process.env.AMPLIFY_CP_DEPLOYMENT_ID = "dep123";
      process.env.AMPLIFY_DP_BASE_URL =
        "https://test-dp.execute-api.us-east-1.amazonaws.com/test";

      const mockRes = new EventEmitter() as any;
      mockRes.statusCode = 202;
      mockRes.resume = vi.fn();

      const mockReq = new EventEmitter() as any;
      mockReq.write = vi.fn();
      mockReq.end = vi.fn();
      mockReq.setTimeout = vi.fn();
      mockReq.destroy = vi.fn();

      vi.spyOn(https, "request").mockImplementation(
        (_url: any, _opts: any, cb: any) => {
          process.nextTick(() => {
            cb(mockRes);
            process.nextTick(() => mockRes.emit("end"));
          });
          return mockReq;
        },
      );

      // The widened allow-set keeps the space and dot; the out-of-charset `#`
      // makes `a b.c#d` drop whole (detect-warn-skip), while the clean `a b.c`
      // survives. Matches the byte-identical decision the stamp makes for the
      // same page.
      await handler.revalidateTag(["a b.c#d", "a b.c"]);

      const payload = JSON.parse(mockReq.write.mock.calls[0][0]);
      expect(payload.CacheTags).toEqual(["a b.c"]);
    });
  });

  describe("globalThis.__amplifyPurge seam", () => {
    it("exposes hardPurgeTags after the module loads", () => {
      expect(typeof (globalThis as any).__amplifyPurge?.hardPurgeTags).toBe(
        "function",
      );
    });

    it("hardPurgeTags signs, posts, and sanitizes the tags", async () => {
      process.env.AMPLIFY_PROJECT_NAME = "my-project";
      process.env.AMPLIFY_ENVIRONMENT_NAME = "main";
      process.env.AMPLIFY_CP_DEPLOYMENT_ID = "dep123";
      process.env.AMPLIFY_DP_BASE_URL =
        "https://test-dp.execute-api.us-east-1.amazonaws.com/test";
      process.env.AWS_ACCESS_KEY_ID = "AKIAIOSFODNN7EXAMPLE";
      process.env.AWS_SECRET_ACCESS_KEY =
        "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";

      const mockRes = new EventEmitter() as any;
      mockRes.statusCode = 202;
      mockRes.resume = vi.fn();

      const mockReq = new EventEmitter() as any;
      mockReq.write = vi.fn();
      mockReq.end = vi.fn();
      mockReq.setTimeout = vi.fn();
      mockReq.destroy = vi.fn();

      const requestSpy = vi
        .spyOn(https, "request")
        .mockImplementation((url: any, opts: any, cb: any) => {
          process.nextTick(() => {
            cb(mockRes);
            process.nextTick(() => mockRes.emit("end"));
          });
          return mockReq;
        });

      await (globalThis as any).__amplifyPurge.hardPurgeTags([
        "a b.c#d",
        "a b.c",
      ]);

      const [url, opts] = requestSpy.mock.calls[0];
      expect((url as URL).pathname).toBe("/test/runtime/reset-cache");
      expect(opts.method).toBe("POST");
      expect(opts.headers["Authorization"]).toMatch(/^AWS4-HMAC-SHA256 /);
      const payload = JSON.parse(mockReq.write.mock.calls[0][0]);
      // Widened allow-set keeps the space and dot; the out-of-charset `#` drops
      // `a b.c#d` whole (detect-warn-skip), leaving the clean `a b.c`.
      expect(payload.CacheTags).toEqual(["a b.c"]);
    });

    it("hardPurgeTags skips the POST when required env vars are absent", async () => {
      delete process.env.AMPLIFY_PROJECT_NAME;
      delete process.env.AMPLIFY_ENVIRONMENT_NAME;
      delete process.env.AMPLIFY_CP_DEPLOYMENT_ID;

      const requestSpy = vi.spyOn(https, "request");

      await (globalThis as any).__amplifyPurge.hardPurgeTags(["tag"]);

      expect(requestSpy).not.toHaveBeenCalled();
    });
  });

  describe("resetRequestCache()", () => {
    it("is a no-op (returns undefined)", () => {
      expect(handler.resetRequestCache()).toBeUndefined();
    });
  });
});

describe("Detection and Injection", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  describe("hasCustomerCacheHandler", () => {
    it("returns true when config.cacheHandler is set", () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.readFileSync).mockReturnValue(
        JSON.stringify({
          config: { cacheHandler: "/path/to/custom-handler.js" },
        }),
      );

      expect(hasCustomerCacheHandler("/app")).toBe(true);
    });

    it("returns false when config.cacheHandler is empty string", () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.readFileSync).mockReturnValue(
        JSON.stringify({ config: { cacheHandler: "" } }),
      );

      expect(hasCustomerCacheHandler("/app")).toBe(false);
    });

    it("returns false when config.cacheHandler is missing", () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.readFileSync).mockReturnValue(
        JSON.stringify({ config: {} }),
      );

      expect(hasCustomerCacheHandler("/app")).toBe(false);
    });

    it("returns false when required-server-files.json does not exist", () => {
      vi.mocked(fs.existsSync).mockReturnValue(false);

      expect(hasCustomerCacheHandler("/app")).toBe(false);
    });
  });

  describe("injectIsrCacheHandler", () => {
    it("patches required-server-files.json with correct cacheHandler path and cacheMaxMemorySize: 0", () => {
      vi.mocked(buildHelper.compareSemver).mockReturnValue(false);
      vi.mocked(fs.existsSync).mockImplementation((p: fs.PathLike) => {
        const filePath = String(p);
        if (filePath.includes("required-server-files.json")) return true;
        if (filePath.includes("isr-cache-handler.cjs")) return true;
        if (filePath.includes("server.js")) return true;
        return false;
      });
      vi.mocked(fs.readFileSync).mockImplementation((p: any) => {
        const filePath = String(p);
        if (filePath.includes("required-server-files.json")) {
          return JSON.stringify({ config: {} });
        }
        if (filePath.includes("server.js")) {
          return "process.env.__NEXT_PRIVATE_STANDALONE_CONFIG = JSON.stringify(nextConfig)";
        }
        return "";
      });

      injectIsrCacheHandler("/app/.amplify/compute/default", "/app", "15.0.0");

      const writeCalls = vi.mocked(fs.writeFileSync).mock.calls;
      const patchCall = writeCalls.find((call) =>
        String(call[0]).includes("required-server-files.json"),
      );
      expect(patchCall).toBeDefined();
      const written = JSON.parse(String(patchCall![1]));
      expect(written.config.cacheHandler).toContain("isr-cache-handler.cjs");
      expect(written.config.cacheHandler).toContain("/var/task");
      expect(written.config.cacheMaxMemorySize).toBe(0);
    });

    it("computes the /var/task cache handler path relative to the compute root (non-monorepo)", () => {
      vi.mocked(buildHelper.compareSemver).mockReturnValue(false);
      vi.mocked(fs.existsSync).mockImplementation((p: fs.PathLike) => {
        const filePath = String(p);
        if (filePath.includes("required-server-files.json")) return true;
        if (filePath.includes("isr-cache-handler.cjs")) return true;
        if (filePath.includes("server.js")) return true;
        return false;
      });
      vi.mocked(fs.readFileSync).mockImplementation((p: any) => {
        const filePath = String(p);
        if (filePath.includes("required-server-files.json")) {
          return JSON.stringify({ config: {} });
        }
        if (filePath.includes("server.js")) {
          return "process.env.__NEXT_PRIVATE_STANDALONE_CONFIG = JSON.stringify(nextConfig)";
        }
        return "";
      });

      // Single-package app: computeDest === computePackagePath.
      injectIsrCacheHandler(
        "/app/.amplify/compute/default",
        "/app",
        "15.0.0",
        "/app/.amplify/compute/default",
      );

      const patchCall = vi
        .mocked(fs.writeFileSync)
        .mock.calls.find((call) =>
          String(call[0]).includes("required-server-files.json"),
        );
      const written = JSON.parse(String(patchCall![1]));
      expect(written.config.cacheHandler).toBe(
        "/var/task/.next/isr-cache-handler.cjs",
      );
    });

    it("computes the /var/task cache handler path under the package path for a monorepo app", () => {
      // The deploy packages compute/default as /var/task, and the handler lives
      // under the nested app package path, so the runtime path must include it.
      vi.mocked(buildHelper.compareSemver).mockReturnValue(false);
      vi.mocked(fs.existsSync).mockImplementation((p: fs.PathLike) => {
        const filePath = String(p);
        if (filePath.includes("required-server-files.json")) return true;
        if (filePath.includes("isr-cache-handler.cjs")) return true;
        if (filePath.includes("server.js")) return true;
        return false;
      });
      vi.mocked(fs.readFileSync).mockImplementation((p: any) => {
        const filePath = String(p);
        if (filePath.includes("required-server-files.json")) {
          return JSON.stringify({ config: {} });
        }
        if (filePath.includes("server.js")) {
          return "process.env.__NEXT_PRIVATE_STANDALONE_CONFIG = JSON.stringify(nextConfig)";
        }
        return "";
      });

      injectIsrCacheHandler(
        "/app/.amplify/compute/default/apps/web",
        "/app/apps/web",
        "15.0.0",
        "/app/.amplify/compute/default",
      );

      const patchCall = vi
        .mocked(fs.writeFileSync)
        .mock.calls.find((call) =>
          String(call[0]).includes("required-server-files.json"),
        );
      const written = JSON.parse(String(patchCall![1]));
      expect(written.config.cacheHandler).toBe(
        "/var/task/apps/web/.next/isr-cache-handler.cjs",
      );
    });

    it("patches the inlined standalone server.js config with the cache handler", () => {
      vi.mocked(buildHelper.compareSemver).mockReturnValue(false);
      vi.mocked(fs.existsSync).mockImplementation((p: fs.PathLike) => {
        const filePath = String(p);
        if (filePath.includes("required-server-files.json")) return true;
        if (filePath.includes("isr-cache-handler.cjs")) return true;
        if (filePath.includes("server.js")) return true;
        return false;
      });
      vi.mocked(fs.readFileSync).mockImplementation((p: any) => {
        const filePath = String(p);
        if (filePath.includes("required-server-files.json")) {
          return JSON.stringify({ config: {} });
        }
        if (filePath.includes("server.js")) {
          return "const nextConfig = {};\nprocess.env.__NEXT_PRIVATE_STANDALONE_CONFIG = JSON.stringify(nextConfig)\nstartServer();";
        }
        return "";
      });

      injectIsrCacheHandler("/app/.amplify/compute/default", "/app", "15.0.0");

      const writeCalls = vi.mocked(fs.writeFileSync).mock.calls;
      const serverWrite = writeCalls.find((call) =>
        String(call[0]).includes("server.js"),
      );
      expect(serverWrite).toBeDefined();
      const patchedServer = String(serverWrite![1]);
      expect(patchedServer).toContain("nextConfig.cacheHandler");
      expect(patchedServer).toContain("isr-cache-handler.cjs");
      expect(patchedServer).toContain("nextConfig.cacheMaxMemorySize = 0");
      expect(patchedServer).toContain(
        "process.env.__NEXT_PRIVATE_STANDALONE_CONFIG = JSON.stringify(nextConfig)",
      );
    });

    it("throws when the inlined standalone config assignment cannot be located", () => {
      vi.mocked(buildHelper.compareSemver).mockReturnValue(false);
      vi.mocked(fs.existsSync).mockImplementation((p: fs.PathLike) => {
        const filePath = String(p);
        if (filePath.includes("required-server-files.json")) return true;
        if (filePath.includes("isr-cache-handler.cjs")) return true;
        if (filePath.includes("server.js")) return true;
        return false;
      });
      vi.mocked(fs.readFileSync).mockImplementation((p: any) => {
        const filePath = String(p);
        if (filePath.includes("required-server-files.json")) {
          return JSON.stringify({ config: {} });
        }
        if (filePath.includes("server.js")) {
          return "startServer({});";
        }
        return "";
      });

      expect(() =>
        injectIsrCacheHandler(
          "/app/.amplify/compute/default",
          "/app",
          "15.0.0",
        ),
      ).toThrow(/__NEXT_PRIVATE_STANDALONE_CONFIG/);
    });

    it("skips injection when customer has existing handler", () => {
      vi.mocked(buildHelper.compareSemver).mockReturnValue(false);
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.readFileSync).mockReturnValue(
        JSON.stringify({
          config: { cacheHandler: "/custom/handler.js" },
        }),
      );

      injectIsrCacheHandler("/app/.amplify/compute/default", "/app", "15.0.0");

      expect(fs.copyFileSync).not.toHaveBeenCalled();
      expect(fs.writeFileSync).not.toHaveBeenCalled();
    });

    it("skips injection for Next.js >= 16.2.0", () => {
      vi.mocked(buildHelper.compareSemver).mockReturnValue(true);

      injectIsrCacheHandler("/app/.amplify/compute/default", "/app", "16.2.0");

      expect(fs.copyFileSync).not.toHaveBeenCalled();
      expect(fs.writeFileSync).not.toHaveBeenCalled();
    });

    it("injects for Next.js 16.0.x and 16.1.x (OpenNext adapter range)", () => {
      vi.mocked(buildHelper.compareSemver).mockReturnValue(false);
      vi.mocked(fs.existsSync).mockImplementation((p: fs.PathLike) => {
        const filePath = String(p);
        if (filePath.includes("required-server-files.json")) return true;
        if (filePath.includes("isr-cache-handler.cjs")) return true;
        if (filePath.includes("server.js")) return true;
        return false;
      });
      vi.mocked(fs.readFileSync).mockImplementation((p: any) => {
        const filePath = String(p);
        if (filePath.includes("required-server-files.json")) {
          return JSON.stringify({ config: {} });
        }
        if (filePath.includes("server.js")) {
          return "process.env.__NEXT_PRIVATE_STANDALONE_CONFIG = JSON.stringify(nextConfig)";
        }
        return "";
      });

      injectIsrCacheHandler("/app/.amplify/compute/default", "/app", "16.1.0");

      expect(buildHelper.compareSemver).toHaveBeenCalledWith(
        "16.1.0",
        ">=",
        "16.2",
      );
      expect(fs.copyFileSync).toHaveBeenCalled();
    });

    it("copies isr-cache-handler.cjs to compute output", () => {
      vi.mocked(buildHelper.compareSemver).mockReturnValue(false);
      vi.mocked(fs.existsSync).mockImplementation((p: fs.PathLike) => {
        const filePath = String(p);
        if (filePath.includes("required-server-files.json")) return true;
        if (filePath.includes("isr-cache-handler.cjs")) return true;
        if (filePath.includes("server.js")) return true;
        return false;
      });
      vi.mocked(fs.readFileSync).mockImplementation((p: any) => {
        const filePath = String(p);
        if (filePath.includes("required-server-files.json")) {
          return JSON.stringify({ config: {} });
        }
        if (filePath.includes("server.js")) {
          return "process.env.__NEXT_PRIVATE_STANDALONE_CONFIG = JSON.stringify(nextConfig)";
        }
        return "";
      });

      injectIsrCacheHandler("/app/.amplify/compute/default", "/app", "15.0.0");

      const copyCalls = vi.mocked(fs.copyFileSync).mock.calls;
      const handlerCopy = copyCalls.find(
        (call) =>
          String(call[0]).includes("isr-cache-handler.cjs") &&
          String(call[1]).includes(".next/isr-cache-handler.cjs"),
      );
      expect(handlerCopy).toBeDefined();
    });

    it("throws descriptive error when source file is missing", () => {
      vi.mocked(buildHelper.compareSemver).mockReturnValue(false);
      vi.mocked(fs.existsSync).mockImplementation((p: fs.PathLike) => {
        const filePath = String(p);
        if (
          filePath.includes("required-server-files.json") &&
          filePath.includes("/app/.next/")
        ) {
          return true;
        }
        return false;
      });
      vi.mocked(fs.readFileSync).mockReturnValue(
        JSON.stringify({ config: {} }),
      );

      expect(() =>
        injectIsrCacheHandler(
          "/app/.amplify/compute/default",
          "/app",
          "15.0.0",
        ),
      ).toThrow(/ISR cache handler source not found/);
    });

    it("skips gracefully when required-server-files.json is missing in compute output", () => {
      vi.mocked(buildHelper.compareSemver).mockReturnValue(false);
      vi.mocked(fs.existsSync).mockImplementation((p: fs.PathLike) => {
        const filePath = String(p);
        if (filePath.includes("isr-cache-handler.cjs")) return true;
        if (filePath.includes("server.js")) return true;
        if (
          filePath.includes("required-server-files.json") &&
          filePath.includes("/app/.next/")
        ) {
          return true;
        }
        if (
          filePath.includes("required-server-files.json") &&
          filePath.includes(".amplify/compute")
        ) {
          return false;
        }
        return false;
      });
      vi.mocked(fs.readFileSync).mockImplementation((p: any) => {
        const filePath = String(p);
        if (filePath.includes("/app/.next/required-server-files.json")) {
          return JSON.stringify({ config: {} });
        }
        if (filePath.includes("server.js")) {
          return "process.env.__NEXT_PRIVATE_STANDALONE_CONFIG = JSON.stringify(nextConfig)";
        }
        return "";
      });

      expect(() =>
        injectIsrCacheHandler(
          "/app/.amplify/compute/default",
          "/app",
          "15.0.0",
        ),
      ).not.toThrow();

      expect(fs.copyFileSync).toHaveBeenCalled();
      const writeCalls = vi.mocked(fs.writeFileSync).mock.calls;
      const rsfWrite = writeCalls.find((call) =>
        String(call[0]).includes("required-server-files.json"),
      );
      expect(rsfWrite).toBeUndefined();
    });
  });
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
