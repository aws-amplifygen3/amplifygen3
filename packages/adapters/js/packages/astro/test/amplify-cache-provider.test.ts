import { describe, it, expect, vi } from "vitest";
import amplifyCacheProvider, {
  sanitizeTags,
  MAX_TAG_COUNT,
  MAX_TAG_LENGTH,
} from "../src/runtime/amplify-cache-provider";

const CACHE_TAG_PATTERN = /^[ %a-zA-Z0-9_.:=~/+@!$&()*-]+$/;

describe("sanitizeTags", () => {
  it("returns [] for null", () => {
    expect(sanitizeTags(null)).toEqual([]);
  });

  it("returns [] for undefined", () => {
    expect(sanitizeTags(undefined)).toEqual([]);
  });

  it("discards tags beyond the first 128", () => {
    const tags = Array.from({ length: 200 }, (_, i) => `tag${i}`);

    const result = sanitizeTags(tags);

    expect(result).toHaveLength(MAX_TAG_COUNT);
    expect(result).toEqual(tags.slice(0, MAX_TAG_COUNT));
  });

  it("truncates a tag longer than 256 characters to 256", () => {
    const longTag = "a".repeat(300);

    const result = sanitizeTags(longTag);

    expect(result).toHaveLength(1);
    expect(result[0]).toHaveLength(MAX_TAG_LENGTH);
    expect(result[0]).toBe("a".repeat(MAX_TAG_LENGTH));
  });

  it("percent-encodes brackets instead of dropping the tag", () => {
    // Astro never generates bracketed tags itself, but a customer tag such as
    // `product[123]` was previously discarded for no good reason. Encoding keeps
    // it usable, and `%` is inside the canonical downstream charset.
    expect(sanitizeTags(["product[123]", "clean-tag"])).toEqual([
      "product%5B123%5D",
      "clean-tag",
    ]);
  });

  it("encodes brackets identically for stamp and purge inputs", () => {
    // sanitizeTags is the single choke point for both setHeaders (stamp) and
    // invalidate (purge); if the two disagreed the cache key purge would silently
    // match nothing.
    const raw = "astro-path:/products/[id]";
    expect(sanitizeTags(raw)).toEqual(sanitizeTags([raw]));
    expect(sanitizeTags(raw)).toEqual(["astro-path:/products/%5Bid%5D"]);
  });

  it("drops a tag containing a disallowed character whole, never stripped", () => {
    // Dropping (not stripping) matches the Next.js/OpenNext adapters and
    // prevents two distinct tags from colliding onto one cache key.
    const result = sanitizeTags("foo bar#baz");

    expect(result).toEqual([]);
  });

  it("keeps tags containing space and % (shared adapter charset)", () => {
    const result = sanitizeTags(["foo bar", "50%off"]);

    expect(result).toEqual(["foo bar", "50%off"]);
    for (const tag of result) {
      expect(tag).toMatch(CACHE_TAG_PATTERN);
    }
  });

  it("preserves all allowed special characters", () => {
    const allowed = "abcABC012_.:=~/+@!$&()*-";

    const result = sanitizeTags(allowed);

    expect(result).toEqual([allowed]);
    expect(result[0]).toMatch(CACHE_TAG_PATTERN);
  });

  it("drops tags made of disallowed characters and keeps the rest", () => {
    const result = sanitizeTags(["###", "{bad}", "valid"]);

    expect(result).toEqual(["valid"]);
  });

  it("returns [] when every tag carries a disallowed character", () => {
    expect(sanitizeTags(["###", "{a}", "b^c"])).toEqual([]);
  });

  it("deduplicates duplicate tags", () => {
    const result = sanitizeTags(["a", "a", "b", "a", "b"]);

    expect(result).toEqual(["a", "b"]);
  });

  it("deduplicates tags that collide only after truncation", () => {
    const base = "x".repeat(MAX_TAG_LENGTH);
    const result = sanitizeTags([`${base}AAA`, `${base}BBB`]);

    expect(result).toEqual([base]);
  });

  it("keeps space-differing tags distinct instead of colliding them", () => {
    // Under the old strip semantics "a b", "a  b" and "ab" all collapsed to
    // one cache key; dropping semantics keeps them distinct.
    const result = sanitizeTags(["a b", "a  b", "ab"]);

    expect(result).toEqual(["a b", "a  b", "ab"]);
  });

  it("warns once per distinct dropped tag across repeated calls (log-flood guard)", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      // Tags unique to this test: dedup state is per-process, so reusing tags
      // from other tests would make counts order-dependent.
      sanitizeTags(["flood#1", "flood#1", " flood2 "]);
      sanitizeTags(["flood#1", " flood2 "]);
      sanitizeTags("flood#1");

      const floodWarnings = warnSpy.mock.calls.filter(([msg]) =>
        String(msg).includes("flood"),
      );
      // One warning for "flood#1" (charset) and one for " flood2 " (edge
      // whitespace) — never one per invocation.
      expect(floodWarnings).toHaveLength(2);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("splits a comma-separated string into individual tags", () => {
    expect(sanitizeTags("a,b,c")).toEqual(["a", "b", "c"]);
  });

  it("retains exactly 128 tags when given exactly 128 valid tags", () => {
    const tags = Array.from({ length: MAX_TAG_COUNT }, (_, i) => `tag${i}`);

    expect(sanitizeTags(tags)).toEqual(tags);
  });
});

describe("setHeaders", () => {
  const provider = amplifyCacheProvider({});

  function makeRequest(url: string): Request {
    return new Request(url);
  }

  it("emits freshness + stale-while-revalidate directive", () => {
    const headers = provider.setHeaders(
      { maxAge: 60, swr: 120 },
      makeRequest("https://example.com/"),
    );

    expect(headers.get("Cache-Control")).toBe(
      "s-maxage=60, stale-while-revalidate=120",
    );
  });

  it("emits only the freshness window when swr is absent", () => {
    const headers = provider.setHeaders(
      { maxAge: 30 },
      makeRequest("https://example.com/"),
    );

    expect(headers.get("Cache-Control")).toBe("s-maxage=30");
  });

  it("emits sanitized tags plus the Path_Tag", () => {
    const headers = provider.setHeaders(
      { tags: ["products", "bad tag#"] },
      makeRequest("https://example.com/shop"),
    );

    const value = headers.get("x-amplify-cache-tags");
    expect(value).not.toBeNull();

    const tags = (value as string).split(",");
    expect(tags).toContain("products");
    // A tag with a disallowed character is dropped whole, never stripped.
    expect(tags).not.toContain("badtag");
    expect(tags).not.toContain("bad tag#");
    expect(tags).toContain("astro-path:/shop");
  });

  it("joins cache tags with commas and no surrounding spaces", () => {
    const headers = provider.setHeaders(
      { tags: ["a", "b"] },
      makeRequest("https://example.com/p"),
    );

    expect(headers.get("x-amplify-cache-tags")).toBe("a,b,astro-path:/p");
  });

  it("does not emit Cache-Control when neither maxAge nor swr is present", () => {
    const headers = provider.setHeaders(
      {},
      makeRequest("https://example.com/page"),
    );

    expect(headers.get("Cache-Control")).toBeNull();
  });

  it("emits no Cache-Control but still emits the Path_Tag for a cacheable response with no directives", () => {
    const headers = provider.setHeaders(
      {},
      makeRequest("https://example.com/only-path"),
    );

    expect(headers.get("Cache-Control")).toBeNull();
    expect(headers.get("x-amplify-cache-tags")).toBe("astro-path:/only-path");
  });
});

import { beforeEach, afterEach, vi } from "vitest";
import https from "node:https";
import { EventEmitter } from "node:events";

describe("invalidate", () => {
  const provider = amplifyCacheProvider({});

  let ORIGINAL_ENV: NodeJS.ProcessEnv;

  function setDeploymentEnv() {
    process.env.AMPLIFY_PROJECT_NAME = "my-project";
    process.env.AMPLIFY_ENVIRONMENT_NAME = "main";
    process.env.AMPLIFY_CP_DEPLOYMENT_ID = "dep123";
    // Required since the provider fails closed without an explicit endpoint.
    process.env.AMPLIFY_DP_BASE_URL =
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
    ORIGINAL_ENV = { ...process.env };
    vi.restoreAllMocks();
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

  afterEach(() => {
    vi.restoreAllMocks();
    process.env = ORIGINAL_ENV;
  });

  it("fails closed (no request, one warning) when AMPLIFY_DP_BASE_URL is not set", async () => {
    setDeploymentEnv();
    delete process.env.AMPLIFY_DP_BASE_URL;
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { requestSpy } = mockSuccessfulRequest();

    await expect(provider.invalidate({ tags: ["t"] })).resolves.toBeUndefined();

    expect(requestSpy).not.toHaveBeenCalled();
    expect(
      warnSpy.mock.calls.some(([msg]) =>
        String(msg).includes("AMPLIFY_DP_BASE_URL"),
      ),
    ).toBe(true);
  });

  it("constructs the standard regional endpoint when AMPLIFY_DP_BASE_URL is not set", async () => {
    setDeploymentEnv();
    delete process.env.AMPLIFY_DP_BASE_URL;
    process.env.AWS_REGION = "eu-north-1";
    const { requestSpy } = mockSuccessfulRequest();

    try {
      await provider.invalidate({ tags: ["t"] });
    } finally {
      delete process.env.AWS_REGION;
    }

    const [url] = requestSpy.mock.calls[0] as [URL, any];
    expect(url.host).toBe("amplifygen3.eu-north-1.api.aws");
    expect(url.pathname).toBe("/runtime/reset-cache");
  });

  it("constructs the stage-suffixed endpoint when AMPLIFY_DP_STAGE is set", async () => {
    setDeploymentEnv();
    delete process.env.AMPLIFY_DP_BASE_URL;
    process.env.AWS_REGION = "us-east-1";
    process.env.AMPLIFY_DP_STAGE = "staging";
    const { requestSpy } = mockSuccessfulRequest();

    try {
      await provider.invalidate({ tags: ["t"] });
    } finally {
      delete process.env.AWS_REGION;
      delete process.env.AMPLIFY_DP_STAGE;
    }

    const [url] = requestSpy.mock.calls[0] as [URL, any];
    expect(url.host).toBe("amplifygen3-staging.us-east-1.api.aws");
  });

  it("POSTs to ResetCache for { tags } with identity fields", async () => {
    setDeploymentEnv();
    const { requestSpy, mockReq } = mockSuccessfulRequest();

    await provider.invalidate({ tags: ["a"] });

    expect(requestSpy).toHaveBeenCalledTimes(1);
    const [url, opts] = requestSpy.mock.calls[0] as [URL, any];
    expect(url.pathname).toBe("/test/runtime/reset-cache");
    expect(opts.method).toBe("POST");

    const payload = JSON.parse(mockReq.write.mock.calls[0][0]);
    expect(payload).toEqual({
      AppName: "my-project",
      EnvironmentName: "main",
      DeploymentId: "dep123",
      CacheTags: ["a"],
    });
  });

  it("POSTs a single ResetCache call combining { tags, path }", async () => {
    setDeploymentEnv();
    const { requestSpy, mockReq } = mockSuccessfulRequest();

    await provider.invalidate({ tags: ["products"], path: "/shop" });

    expect(requestSpy).toHaveBeenCalledTimes(1);
    const [url] = requestSpy.mock.calls[0] as [URL, any];
    expect(url.pathname).toBe("/test/runtime/reset-cache");

    const payload = JSON.parse(mockReq.write.mock.calls[0][0]);
    expect(payload.CacheTags).toEqual(["products", "astro-path:/shop"]);
  });

  it("POSTs to ResetCache for { path } with the Path_Tag and identity fields", async () => {
    setDeploymentEnv();
    const { requestSpy, mockReq } = mockSuccessfulRequest();

    await provider.invalidate({ path: "/p" });

    expect(requestSpy).toHaveBeenCalledTimes(1);
    const [url, opts] = requestSpy.mock.calls[0] as [URL, any];
    expect(url.pathname).toBe("/test/runtime/reset-cache");
    expect(opts.method).toBe("POST");

    const payload = JSON.parse(mockReq.write.mock.calls[0][0]);
    expect(payload.CacheTags).toEqual(["astro-path:/p"]);
    expect(payload).toMatchObject({
      AppName: "my-project",
      EnvironmentName: "main",
      DeploymentId: "dep123",
    });
  });

  it("skips the API call and returns without throwing when identity env vars are absent", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const requestSpy = vi.spyOn(https, "request");

    await expect(provider.invalidate({ tags: ["a"] })).resolves.toBeUndefined();

    expect(requestSpy).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("sends an unsigned request (no Authorization header) when AWS credentials are absent", async () => {
    setDeploymentEnv();
    const { requestSpy } = mockSuccessfulRequest();

    await provider.invalidate({ tags: ["a"] });

    const [, opts] = requestSpy.mock.calls[0] as [URL, any];
    expect(opts.headers["Authorization"]).toBeUndefined();
    expect(opts.headers["x-amz-date"]).toBeUndefined();
  });

  it("signs the request with SigV4 when AWS credentials are present", async () => {
    setDeploymentEnv();
    process.env.AWS_ACCESS_KEY_ID = "AKIAIOSFODNN7EXAMPLE";
    process.env.AWS_SECRET_ACCESS_KEY =
      "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
    process.env.AWS_SESSION_TOKEN = "FwoGZXIvYXdzEBY...";
    const { requestSpy } = mockSuccessfulRequest();

    await provider.invalidate({ tags: ["a"] });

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

  it("swallows a ResetCache API error (status >= 400) and logs it without throwing", async () => {
    setDeploymentEnv();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    mockSuccessfulRequest(500);

    await expect(provider.invalidate({ tags: ["a"] })).resolves.toBeUndefined();

    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining("invalidate() ResetCache failed"),
      expect.objectContaining({
        message: expect.stringContaining("ResetCache API returned 500"),
      }),
    );
  });
});

describe("CDN-style provider shape", () => {
  it("default-exports a Cache_Provider_Factory function", () => {
    expect(typeof amplifyCacheProvider).toBe("function");
  });

  it("returns a provider exposing name, setHeaders, and invalidate", () => {
    const provider = amplifyCacheProvider({});

    expect(provider.name).toBe("amplify-cache-provider");
    expect(typeof provider.setHeaders).toBe("function");
    expect(typeof provider.invalidate).toBe("function");
  });

  it("does NOT expose onRequest, making it CDN-style", () => {
    const provider = amplifyCacheProvider({});

    expect((provider as any).onRequest).toBeUndefined();
    expect("onRequest" in provider).toBe(false);
  });
});
