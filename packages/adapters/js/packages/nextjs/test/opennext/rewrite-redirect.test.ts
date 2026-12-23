import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("node:fs");
vi.mock("fs-extra");
vi.mock("archiver");
vi.mock("@opennextjs/aws/logger.js", () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("@aws-amplifygen3/deployment-manifest", () => ({
  validateHostingManifest: vi.fn((m: any) => m),
}));

import fs from "node:fs";
import logger from "@opennextjs/aws/logger.js";
import {
  readRoutesManifest,
  generateHostingManifest,
  mapCondition,
  buildCondition,
  transformRedirectRule,
  transformHeaderRule,
  isConditionalHeaderRule,
  flattenHeaders,
  type RouteHasCondition,
  type RoutesManifestRedirect,
  type RoutesManifestHeader,
} from "../../src/opennext/createAmplifyBundle.js";
import { makeMockOptions } from "./helpers/mock-options.js";
import { setupManifestMocks } from "./helpers/setup-manifest-mocks.js";

describe("readRoutesManifest", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("returns undefined when routes-manifest.json does not exist", () => {
    vi.mocked(fs.existsSync).mockReturnValue(false);

    const result = readRoutesManifest("/app");

    expect(result).toBeUndefined();
    expect(fs.existsSync).toHaveBeenCalledWith(
      expect.stringContaining("routes-manifest.json"),
    );
  });

  it("parses valid JSON and returns rewrites/redirects", () => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readFileSync).mockReturnValue(
      JSON.stringify({
        rewrites: [
          {
            source: "/old",
            destination: "/new",
            regex: "^/old(?:/)?$",
          },
        ],
        redirects: [
          {
            source: "/legacy",
            destination: "/modern",
            regex: "^/legacy(?:/)?$",
            statusCode: 308,
          },
        ],
      }),
    );

    const result = readRoutesManifest("/app");

    expect(result).toBeDefined();
    expect(result!.rewrites).toHaveLength(1);
    expect(result!.redirects).toHaveLength(1);
  });

  it("throws descriptive error on malformed JSON with file path in message", () => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readFileSync).mockReturnValue("{invalid json");

    expect(() => readRoutesManifest("/app")).toThrow(
      /\[Next\.js\] Failed to read or parse routes-manifest\.json at .*routes-manifest\.json/,
    );
  });

  it("returns object with undefined rewrites/redirects when fields are absent", () => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify({}));

    const result = readRoutesManifest("/app");

    expect(result).toBeDefined();
    expect(result!.rewrites).toBeUndefined();
    expect(result!.redirects).toBeUndefined();
  });
});

// ============================================================================
// Edge case tests
// ============================================================================

describe("Edge case: missing routes-manifest.json produces valid manifest with only app routes", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("produces manifest with app routes and catch-all but no rewrite/redirect routes", () => {
    setupManifestMocks({
      appPathRoutes: {
        "/about/page": "/about",
        "/api/data/route": "/api/data",
      },
    });

    const manifest = generateHostingManifest(makeMockOptions(), "default");
    const routes = manifest.routes;

    // Should have app routes
    const computeRoutes = routes.filter(
      (r) => r.target?.kind === "compute" && r.source !== "^/.*$",
    );
    expect(computeRoutes.length).toBeGreaterThan(0);

    // Should have catch-all
    const catchAll = routes.find((r) => r.source === "^/.*$");
    expect(catchAll).toBeDefined();

    // Should NOT have any redirect routes from routes-manifest (only app slash redirects)
    // Should NOT have any rewrite routes from routes-manifest
    // All redirect routes should be 308 trailing slash redirects (app routes)
    const redirectRoutes = routes.filter((r) => r.target?.kind === "redirect");
    for (const rr of redirectRoutes) {
      expect((rr.target as any).statusCode).toBe(308);
    }
  });
});

describe("Edge case: statusCode fallback", () => {
  it("permanent: true → 308", () => {
    const rule: RoutesManifestRedirect = {
      source: "/old",
      destination: "/new",
      regex: "^/old(?:/)?$",
      permanent: true,
    };
    const result = transformRedirectRule(rule, "default");
    expect((result.target as any).statusCode).toBe(308);
  });

  it("permanent: false → 307", () => {
    const rule: RoutesManifestRedirect = {
      source: "/old",
      destination: "/new",
      regex: "^/old(?:/)?$",
      permanent: false,
    };
    const result = transformRedirectRule(rule, "default");
    expect((result.target as any).statusCode).toBe(307);
  });

  it("neither statusCode nor permanent → 307", () => {
    const rule: RoutesManifestRedirect = {
      source: "/old",
      destination: "/new",
      regex: "^/old(?:/)?$",
    };
    const result = transformRedirectRule(rule, "default");
    expect((result.target as any).statusCode).toBe(307);
  });
});

describe("Edge case: cookie condition produces Contains with key=value format", () => {
  it("mapCondition for cookie with value produces Contains with key=value", () => {
    const result = mapCondition(
      { type: "cookie", key: "session", value: "abc" },
      false,
    );
    expect(result).toEqual({
      operationType: "Header",
      key: "cookie",
      value: "session=abc",
      operation: "Contains",
    });
  });
});

describe("Edge case: host condition maps to Header/host/Eq", () => {
  it("mapCondition for host with value produces Header/host/Eq", () => {
    const result = mapCondition(
      { type: "host", key: "", value: "example.com" },
      false,
    );
    expect(result).toEqual({
      operationType: "Header",
      key: "host",
      value: "example.com",
      operation: "Eq",
    });
  });
});

describe("Edge case: empty has/missing arrays produce no condition", () => {
  it("buildCondition([], []) returns undefined", () => {
    const result = buildCondition([], []);
    expect(result).toBeUndefined();
  });
});

describe("Edge case: basePath already present in regex", () => {
  it("redirect with regex containing basePath produces source as-is (no double basePath)", () => {
    const rule = {
      source: "/old-page",
      destination: "/new-page",
      regex: "^/app/old-page(?:/)?$",
    };
    const result = transformRedirectRule(
      {
        ...rule,
        statusCode: 308,
      },
      "default",
    );
    expect(result.source).toBe("^/app/old-page(?:/)?$");
  });
});

describe("Edge case: trailingSlash already baked into regex", () => {
  it("redirect with regex containing trailing slash produces source as-is", () => {
    const rule: RoutesManifestRedirect = {
      source: "/about",
      destination: "/about-new",
      regex: "^/about/$",
      statusCode: 308,
    };
    const result = transformRedirectRule(rule, "default");
    expect(result.source).toBe("^/about/$");
  });
});

describe("readRoutesManifest headers lane", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("returns the headers array when present", () => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readFileSync).mockReturnValue(
      JSON.stringify({
        headers: [
          {
            source: "/(.*)",
            regex: "^/(?:(.*))$",
            headers: [{ key: "x-frame-options", value: "DENY" }],
          },
        ],
      }),
    );

    const result = readRoutesManifest("/app");

    expect(result!.headers).toHaveLength(1);
    expect(result!.headers![0].headers[0]).toEqual({
      key: "x-frame-options",
      value: "DENY",
    });
  });
});

describe("flattenHeaders", () => {
  it("flattens key/value entries into a map", () => {
    expect(
      flattenHeaders(
        [
          { key: "a", value: "1" },
          { key: "b", value: "2" },
        ],
        "/x",
      ),
    ).toEqual({ a: "1", b: "2" });
  });

  it("keeps the last value when a key repeats", () => {
    expect(
      flattenHeaders(
        [
          { key: "a", value: "first" },
          { key: "a", value: "last" },
        ],
        "/x",
      ),
    ).toEqual({ a: "last" });
  });

  it("lowercases names so a repeated name in another case keeps the last value", () => {
    expect(
      flattenHeaders(
        [
          { key: "Cache-Control", value: "first" },
          { key: "cache-control", value: "last" },
        ],
        "/x",
      ),
    ).toEqual({ "cache-control": "last" });
  });
});

describe("isConditionalHeaderRule", () => {
  const rule = (
    partial: Partial<RoutesManifestHeader>,
  ): RoutesManifestHeader => ({
    source: "/x",
    regex: "^/x$",
    headers: [{ key: "k", value: "v" }],
    ...partial,
  });

  it.each([
    { name: "a header has", partial: { has: [{ type: "header", key: "h" }] } },
    {
      name: "a host has",
      partial: { has: [{ type: "host", key: "", value: "a.com" }] },
    },
    { name: "a query has", partial: { has: [{ type: "query", key: "q" }] } },
    {
      name: "a cookie missing",
      partial: { missing: [{ type: "cookie", key: "c" }] },
    },
  ] as { name: string; partial: Partial<RoutesManifestHeader> }[])(
    "is true for $name",
    ({ partial }) => {
      expect(isConditionalHeaderRule(rule(partial))).toBe(true);
    },
  );

  it("is false when has and missing are absent or empty", () => {
    expect(isConditionalHeaderRule(rule({}))).toBe(false);
    expect(isConditionalHeaderRule(rule({ has: [], missing: [] }))).toBe(false);
  });
});

describe("transformHeaderRule", () => {
  it("emits a headers-kind route with the flattened headers map", () => {
    const result = transformHeaderRule({
      source: "/(.*)",
      regex: "^/(?:(.*))$",
      headers: [
        { key: "x-frame-options", value: "DENY" },
        { key: "content-security-policy", value: "default-src 'self'" },
      ],
    });

    expect(result.source).toBe("^/(?:(.*))$");
    expect(result.target).toEqual({ kind: "headers" });
    expect(result.headers).toEqual({
      "x-frame-options": "DENY",
      "content-security-policy": "default-src 'self'",
    });
    expect(result.fallback).toBeUndefined();
    expect(result.condition).toBeUndefined();
  });
});

describe("generateHostingManifest — headers() rules", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("emits a headers-kind route after redirects and before content routes", () => {
    setupManifestMocks({
      appPathRoutes: { "/about/page": "/about" },
      routesManifest: {
        redirects: [
          {
            source: "/old",
            destination: "/new",
            regex: "^/old$",
            statusCode: 308,
          },
        ],
        headers: [
          {
            source: "/(.*)",
            regex: "^/header-rule$",
            headers: [{ key: "x-site", value: "on" }],
          },
        ],
      },
    });

    const manifest = generateHostingManifest(makeMockOptions(), "default");
    const redirectIdx = manifest.routes.findIndex(
      (r) => r.target?.kind === "redirect" && r.source === "^/old$",
    );
    const headerIdx = manifest.routes.findIndex(
      (r) => r.target?.kind === "headers",
    );
    const contentIdx = manifest.routes.findIndex(
      (r) => r.target?.kind === "compute" && r.source.includes("about"),
    );

    expect(redirectIdx).toBeGreaterThanOrEqual(0);
    expect(headerIdx).toBeGreaterThanOrEqual(0);
    expect(contentIdx).toBeGreaterThanOrEqual(0);
    expect(redirectIdx).toBeLessThan(headerIdx);
    expect(headerIdx).toBeLessThan(contentIdx);

    expect(manifest.routes[headerIdx].headers).toEqual({ "x-site": "on" });
  });

  it("emits headers-kind routes after redirects and before the _next/static and _next/image routes", () => {
    setupManifestMocks({
      config: {
        images: {
          deviceSizes: [640],
          imageSizes: [32],
          domains: [],
          remotePatterns: [],
          formats: ["image/webp"],
          minimumCacheTTL: 60,
          dangerouslyAllowSVG: false,
        },
      },
      routesManifest: {
        redirects: [
          {
            source: "/old",
            destination: "/new",
            regex: "^/old$",
            statusCode: 308,
          },
        ],
        headers: [
          {
            source: "/(.*)",
            regex: "^(?:/(.*))(?:/)?$",
            headers: [{ key: "x-frame-options", value: "DENY" }],
          },
        ],
      },
    });

    const manifest = generateHostingManifest(makeMockOptions(), "default");
    const redirectIdx = manifest.routes.findIndex(
      (r) => r.target?.kind === "redirect" && r.source === "^/old$",
    );
    const headerIdx = manifest.routes.findIndex(
      (r) => r.target?.kind === "headers",
    );
    const staticIdx = manifest.routes.findIndex(
      (r) => r.source === "^/_next/static/.*$",
    );
    const imageIdx = manifest.routes.findIndex(
      (r) => r.target?.kind === "imageOptimization",
    );

    expect(redirectIdx).toBeGreaterThanOrEqual(0);
    expect(headerIdx).toBeGreaterThanOrEqual(0);
    expect(staticIdx).toBeGreaterThanOrEqual(0);
    expect(imageIdx).toBeGreaterThanOrEqual(0);
    expect(redirectIdx).toBeLessThan(headerIdx);
    expect(headerIdx).toBeLessThan(staticIdx);
    expect(headerIdx).toBeLessThan(imageIdx);
  });

  it("preserves source order across multiple header rules", () => {
    setupManifestMocks({
      routesManifest: {
        headers: [
          {
            source: "/a",
            regex: "^/a$",
            headers: [{ key: "x-a", value: "1" }],
          },
          {
            source: "/b",
            regex: "^/b$",
            headers: [{ key: "x-b", value: "2" }],
          },
          {
            source: "/c",
            regex: "^/c$",
            headers: [{ key: "x-c", value: "3" }],
          },
        ],
      },
    });

    const manifest = generateHostingManifest(makeMockOptions(), "default");
    const headerSources = manifest.routes
      .filter((r) => r.target?.kind === "headers")
      .map((r) => r.source);

    expect(headerSources).toEqual(["^/a$", "^/b$", "^/c$"]);
  });

  it.each([
    {
      name: "a header has",
      condition: { has: [{ type: "header", key: "x-enabled", value: "true" }] },
    },
    {
      name: "a cookie missing",
      condition: { missing: [{ type: "cookie", key: "session" }] },
    },
    {
      name: "a query has",
      condition: { has: [{ type: "query", key: "preview" }] },
    },
    {
      name: "a query missing",
      condition: { missing: [{ type: "query", key: "preview" }] },
    },
  ])("skips and warns on a rule with $name", ({ condition }) => {
    setupManifestMocks({
      routesManifest: {
        headers: [
          {
            source: "/conditional",
            regex: "^/conditional$",
            headers: [{ key: "x-flag", value: "1" }],
            ...condition,
          } as RoutesManifestHeader,
        ],
      },
    });

    const manifest = generateHostingManifest(makeMockOptions(), "default");

    expect(manifest.routes.some((r) => r.target?.kind === "headers")).toBe(
      false,
    );
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(vi.mocked(logger.warn).mock.calls[0][0]).toContain(
      "(source: /conditional)",
    );
    expect(vi.mocked(logger.warn).mock.calls[0][0]).toContain(
      "conditional headers() rules are not supported yet",
    );
  });

  it("emits an unconditional rule without warning", () => {
    setupManifestMocks({
      routesManifest: {
        headers: [
          {
            source: "/plain",
            regex: "^/plain$",
            headers: [{ key: "x-flag", value: "1" }],
          },
        ],
      },
    });

    const manifest = generateHostingManifest(makeMockOptions(), "default");

    expect(
      manifest.routes.filter((r) => r.target?.kind === "headers"),
    ).toHaveLength(1);
    expect(logger.warn).not.toHaveBeenCalled();
  });
});

describe("flattenHeaders validation", () => {
  it("accepts every RFC 9110 token character in a name", () => {
    const name = "!#$%&'*+-.^_`|~09AZaz";
    expect(flattenHeaders([{ key: name, value: "v" }], "/x")).toEqual({
      [name.toLowerCase()]: "v",
    });
  });

  it.each([
    { name: "a space", key: "x bad" },
    { name: "a colon", key: "x:bad" },
    { name: "an empty name", key: "" },
  ])("rejects a name with $name, naming the header and source", ({ key }) => {
    expect(() => flattenHeaders([{ key, value: "v" }], "/secure")).toThrow(
      `Invalid header "${key}" in headers() rule (source: /secure): Header name must be a valid HTTP token`,
    );
  });

  it.each([
    { name: "CRLF", value: "a\r\nset-cookie: x=1" },
    { name: "LF", value: "a\nb" },
    { name: "NUL", value: "a\0b" },
  ])("rejects a value containing $name", ({ value }) => {
    expect(() => flattenHeaders([{ key: "x-a", value }], "/secure")).toThrow(
      'Invalid header "x-a" in headers() rule (source: /secure): Invalid character in header content',
    );
  });
});

describe("transformHeaderRule validation", () => {
  it("rejects a source regex the fancy-regex engine cannot compile", () => {
    expect(() =>
      transformHeaderRule({
        source: "/(.*)",
        regex: "^/(unclosed",
        headers: [{ key: "x-flag", value: "1" }],
      }),
    ).toThrow(/Regex pattern rejected by Amplify's fancy-regex engine/);
  });
});
