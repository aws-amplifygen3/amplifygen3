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

import {
  mapCondition,
  buildCondition,
  transformRewriteRule,
  transformRedirectRule,
  generateHostingManifest,
  type RouteHasCondition,
  type RoutesManifestRewrite,
  type RoutesManifestRedirect,
} from "../../../src/opennext/createAmplifyBundle.js";
import { makeMockOptions } from "../helpers/mock-options.js";
import { setupManifestMocks } from "../helpers/setup-manifest-mocks.js";

// ============================================================================
// Property 5: Condition mapping correctness
// ============================================================================
describe("Property 5: Condition mapping correctness", () => {
  // All mapCondition cases in a single table: type × has/missing × with/without value
  const cases: {
    name: string;
    condition: RouteHasCondition;
    isMissing: boolean;
    expected: {
      operationType: string;
      key: string;
      value: string;
      operation: string;
    };
  }[] = [
    // has + value
    {
      name: "has header w/ value",
      condition: { type: "header", key: "x-custom", value: "beta" },
      isMissing: false,
      expected: {
        operationType: "Header",
        key: "x-custom",
        value: "beta",
        operation: "Eq",
      },
    },
    {
      name: "has query w/ value",
      condition: { type: "query", key: "utm", value: "google" },
      isMissing: false,
      expected: {
        operationType: "Query",
        key: "utm",
        value: "google",
        operation: "Eq",
      },
    },
    {
      name: "has cookie w/ value",
      condition: { type: "cookie", key: "session", value: "abc" },
      isMissing: false,
      expected: {
        operationType: "Header",
        key: "cookie",
        value: "session=abc",
        operation: "Contains",
      },
    },
    {
      name: "has host w/ value",
      condition: { type: "host", key: "", value: "example.com" },
      isMissing: false,
      expected: {
        operationType: "Header",
        key: "host",
        value: "example.com",
        operation: "Eq",
      },
    },
    // has + no value
    {
      name: "has header no value",
      condition: { type: "header", key: "x-custom" },
      isMissing: false,
      expected: {
        operationType: "Header",
        key: "x-custom",
        value: "",
        operation: "Contains",
      },
    },
    {
      name: "has query no value",
      condition: { type: "query", key: "debug" },
      isMissing: false,
      expected: {
        operationType: "Query",
        key: "debug",
        value: "",
        operation: "Contains",
      },
    },
    {
      name: "has cookie no value",
      condition: { type: "cookie", key: "session" },
      isMissing: false,
      expected: {
        operationType: "Header",
        key: "cookie",
        value: "session",
        operation: "Contains",
      },
    },
    {
      name: "has host no value",
      condition: { type: "host", key: "" },
      isMissing: false,
      expected: {
        operationType: "Header",
        key: "host",
        value: "",
        operation: "Contains",
      },
    },
    {
      name: "missing header",
      condition: { type: "header", key: "x-custom" },
      isMissing: true,
      expected: {
        operationType: "Header",
        key: "x-custom",
        value: "",
        operation: "Missing",
      },
    },
    {
      name: "missing query",
      condition: { type: "query", key: "debug" },
      isMissing: true,
      expected: {
        operationType: "Query",
        key: "debug",
        value: "",
        operation: "Missing",
      },
    },
    {
      name: "missing cookie",
      condition: { type: "cookie", key: "session" },
      isMissing: true,
      expected: {
        operationType: "Header",
        key: "cookie",
        value: "session",
        operation: "Missing",
      },
    },
    {
      name: "missing host",
      condition: { type: "host", key: "" },
      isMissing: true,
      expected: {
        operationType: "Header",
        key: "host",
        value: "",
        operation: "Missing",
      },
    },
    {
      name: "missing header w/ value",
      condition: { type: "header", key: "x-f", value: "beta" },
      isMissing: true,
      expected: {
        operationType: "Header",
        key: "x-f",
        value: "beta",
        operation: "NotEq",
      },
    },
    {
      name: "missing query w/ value",
      condition: { type: "query", key: "utm", value: "google" },
      isMissing: true,
      expected: {
        operationType: "Query",
        key: "utm",
        value: "google",
        operation: "NotEq",
      },
    },
    {
      name: "missing host w/ value",
      condition: { type: "host", key: "", value: "example.com" },
      isMissing: true,
      expected: {
        operationType: "Header",
        key: "host",
        value: "example.com",
        operation: "NotEq",
      },
    },
    {
      name: "missing cookie w/ value",
      condition: { type: "cookie", key: "session", value: "abc" },
      isMissing: true,
      expected: {
        operationType: "Header",
        key: "cookie",
        value: "session",
        operation: "Missing",
      },
    },
  ];

  it.each(cases)("$name", ({ condition, isMissing, expected }) => {
    expect(mapCondition(condition, isMissing)).toEqual(expected);
  });

  it("returns undefined for unrecognized condition type", () => {
    expect(
      mapCondition({ type: "unknown" as any, key: "foo", value: "bar" }, false),
    ).toBeUndefined();
    expect(
      mapCondition({ type: "unknown" as any, key: "foo" }, true),
    ).toBeUndefined();
  });
});

describe("Property 5: buildCondition logic", () => {
  it("returns undefined when no conditions", () => {
    expect(buildCondition(undefined, undefined)).toBeUndefined();
    expect(buildCondition([], [])).toBeUndefined();
    expect(buildCondition([], undefined)).toBeUndefined();
  });

  it("returns single condition unwrapped", () => {
    const result = buildCondition(
      [{ type: "header", key: "x-f", value: "beta" }],
      undefined,
    );
    expect(result).toEqual({
      operationType: "Header",
      key: "x-f",
      value: "beta",
      operation: "Eq",
    });
    expect(result).not.toHaveProperty("and");
  });

  it("wraps multiple conditions in { and: [...] }", () => {
    const result = buildCondition(
      [{ type: "header", key: "x-f", value: "beta" }],
      [{ type: "cookie", key: "opted-out" }],
    );
    expect(result).toEqual({
      and: [
        { operationType: "Header", key: "x-f", value: "beta", operation: "Eq" },
        {
          operationType: "Header",
          key: "cookie",
          value: "opted-out",
          operation: "Missing",
        },
      ],
    });
  });

  it("skips unrecognized conditions, returns remaining", () => {
    const result = buildCondition(
      [
        { type: "header", key: "x-valid", value: "yes" },
        { type: "unknown" as any, key: "bad" },
        { type: "query", key: "ok", value: "true" },
      ],
      undefined,
    );
    expect(result).toEqual({
      and: [
        {
          operationType: "Header",
          key: "x-valid",
          value: "yes",
          operation: "Eq",
        },
        { operationType: "Query", key: "ok", value: "true", operation: "Eq" },
      ],
    });
  });

  it("returns undefined when all conditions are unrecognized", () => {
    expect(
      buildCondition([{ type: "unknown" as any, key: "a" }], undefined),
    ).toBeUndefined();
  });
});

// ============================================================================
// Property 1: Source regex passthrough
// ============================================================================
describe("Property 1: Source regex passthrough", () => {
  const regexes = [
    "^/old(?:/)?$",
    "^/app/old-page(?:/)?$",
    "^/about/$",
    "^/blog/([^/]+?)(?:/)?$",
    "^/docs/(.+?)(?:/)?$",
    "^/shop/([^/]+?)/([^/]+?)(?:/)?$",
    "^/api(?:/v([^/]+?))?(?:/)?$",
    "^/app/blog/([^/]+?)(?:/)?$",
  ];

  it.each(regexes)("rewrite source equals regex: %s", (regex) => {
    const result = transformRewriteRule(
      { source: "/x", destination: "/y", regex },
      "default",
    );
    expect(result.source).toBe(regex);
  });

  it.each(regexes)("redirect source equals regex: %s", (regex) => {
    const result = transformRedirectRule(
      {
        source: "/x",
        destination: "/y",
        regex,
        statusCode: 308,
      },
      "default",
    );
    expect(result.source).toBe(regex);
  });
});

// ============================================================================
// Property 2: Rewrite route structure
// ============================================================================
describe("Property 2: Rewrite route structure", () => {
  const cases: {
    name: string;
    rule: RoutesManifestRewrite;
    computeName: string;
  }[] = [
    {
      name: "query interpolation dest",
      rule: {
        source: "/blog/:id",
        destination: "/api/posts?id=:id",
        regex: "^/blog/([^/]+?)(?:/)?$",
      },
      computeName: "default",
    },
    {
      name: "simple dest",
      rule: { source: "/old", destination: "/new", regex: "^/old(?:/)?$" },
      computeName: "default",
    },
    {
      name: "external dest",
      rule: {
        source: "/proxy/:path*",
        destination: "https://external.com/:path*",
        regex: "^/proxy/(.+?)(?:/)?$",
      },
      computeName: "custom-compute",
    },
  ];

  it.each(cases)(
    "$name → compute target, static fallback, destination absent",
    ({ rule, computeName }) => {
      const result = transformRewriteRule(rule, computeName);
      expect(result.target).toEqual({ kind: "compute", computeName });
      expect(result.fallback).toEqual({ kind: "static" });
      expect(JSON.stringify(result)).not.toContain(rule.destination);
    },
  );
});

// ============================================================================
// Property 3: Redirect route structure
// ============================================================================
describe("Property 3: Redirect route structure", () => {
  const cases: {
    name: string;
    rule: RoutesManifestRedirect;
    expectedStatus: number;
  }[] = [
    {
      name: "explicit 301",
      rule: {
        source: "/old",
        destination: "/new",
        regex: "^/old(?:/)?$",
        statusCode: 301,
      },
      expectedStatus: 301,
    },
    {
      name: "explicit 308",
      rule: {
        source: "/old",
        destination: "/p",
        regex: "^/old(?:/)?$",
        statusCode: 308,
      },
      expectedStatus: 308,
    },
    {
      name: "explicit 307",
      rule: {
        source: "/old",
        destination: "/t",
        regex: "^/old(?:/)?$",
        statusCode: 307,
      },
      expectedStatus: 307,
    },
    {
      name: "permanent true → 308",
      rule: {
        source: "/old",
        destination: "/new",
        regex: "^/old(?:/)?$",
        permanent: true,
      },
      expectedStatus: 308,
    },
    {
      name: "permanent false → 307",
      rule: {
        source: "/old",
        destination: "/new",
        regex: "^/old(?:/)?$",
        permanent: false,
      },
      expectedStatus: 307,
    },
    {
      name: "no statusCode/permanent → 307",
      rule: {
        source: "/old",
        destination: "/new",
        regex: "^/old(?:/)?$",
      },
      expectedStatus: 307,
    },
    {
      name: "basePath in destination",
      rule: {
        source: "/old",
        destination: "/app/new",
        regex: "^/app/old(?:/)?$",
        statusCode: 308,
      },
      expectedStatus: 308,
    },
  ];

  it.each(cases)("$name", ({ rule, expectedStatus }) => {
    const result = transformRedirectRule(rule, "default");
    expect(result.target).toEqual({
      kind: "redirect",
      statusCode: expectedStatus,
      targetUri: rule.destination,
    });
    expect(result.fallback).toEqual({ kind: "static" });
  });
});

// ============================================================================
// Property 6 + 7: Route ordering and phase extraction (merged)
// ============================================================================
describe("Property 6/7: Route ordering and phase extraction", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("all phases combined in correct order with relative ordering preserved", () => {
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
      appPathRoutes: {
        "/about/page": "/about",
        "/api/data/route": "/api/data",
      },
      routesManifest: {
        redirects: [
          {
            source: "/r1",
            destination: "/d1",
            regex: "^/r1$",
            statusCode: 301,
          },
          {
            source: "/r2",
            destination: "/d2",
            regex: "^/r2$",
            statusCode: 308,
          },
          {
            source: "/r3",
            destination: "/d3",
            regex: "^/r3$",
            statusCode: 307,
          },
          {
            source: "/internal",
            destination: "/d",
            regex: "^/internal$",
            statusCode: 308,
            internal: true,
          },
        ],
        rewrites: {
          beforeFiles: [
            { source: "/bf1", destination: "/d", regex: "^/bf1$" },
            { source: "/bf2", destination: "/d", regex: "^/bf2$" },
          ],
          afterFiles: [
            { source: "/af1", destination: "/d", regex: "^/af1$" },
            { source: "/af2", destination: "/d", regex: "^/af2$" },
          ],
          fallback: [
            { source: "/fb1", destination: "/d", regex: "^/fb1$" },
            { source: "/fb2", destination: "/d", regex: "^/fb2$" },
          ],
        },
      },
    });

    const manifest = generateHostingManifest(makeMockOptions(), "default");
    const routes = manifest.routes;
    const idx = (src: string) => routes.findIndex((r) => r.source === src);

    const staticIdx = routes.findIndex((r) =>
      r.source.includes("_next/static"),
    );
    const imageIdx = routes.findIndex(
      (r) => r.target?.kind === "imageOptimization",
    );
    const catchAllIdx = idx("^/.*$");

    // Strict phase ordering
    expect(idx("^/r3$")).toBeLessThan(staticIdx);
    expect(staticIdx).toBeLessThan(imageIdx);
    expect(imageIdx).toBeLessThan(idx("^/bf1$"));
    expect(idx("^/bf2$")).toBeLessThan(idx("^/af1$"));
    expect(idx("^/af2$")).toBeLessThan(idx("^/fb1$"));
    expect(idx("^/fb2$")).toBeLessThan(catchAllIdx);

    // Relative order within phases
    expect(idx("^/r1$")).toBeLessThan(idx("^/r2$"));
    expect(idx("^/r2$")).toBeLessThan(idx("^/r3$"));
    expect(idx("^/bf1$")).toBeLessThan(idx("^/bf2$"));
    expect(idx("^/af1$")).toBeLessThan(idx("^/af2$"));
    expect(idx("^/fb1$")).toBeLessThan(idx("^/fb2$"));

    // Internal redirect filtered out (Property 4)
    expect(idx("^/internal$")).toBe(-1);

    // App routes must fall between beforeFiles and afterFiles phases
    const appRouteIdx = routes.findIndex(
      (r) =>
        r.target?.kind === "compute" &&
        !r.source.startsWith("^/bf") &&
        !r.source.startsWith("^/af") &&
        !r.source.startsWith("^/fb") &&
        r.source !== "^/.*$",
    );
    expect(appRouteIdx).toBeGreaterThan(idx("^/bf2$"));
    expect(appRouteIdx).toBeLessThan(idx("^/af1$"));
  });

  it("flat array rewrites placed in afterFiles position", () => {
    setupManifestMocks({
      appPathRoutes: { "/about/page": "/about" },
      routesManifest: {
        rewrites: [
          { source: "/flat1", destination: "/d1", regex: "^/flat1$" },
          { source: "/flat2", destination: "/d2", regex: "^/flat2$" },
        ],
      },
    });

    const manifest = generateHostingManifest(makeMockOptions(), "default");
    const routes = manifest.routes;

    const appComputeRoutes = routes.filter(
      (r) =>
        r.target?.kind === "compute" &&
        !r.source.startsWith("^/flat") &&
        r.source !== "^/.*$",
    );
    const lastAppIdx = routes.lastIndexOf(
      appComputeRoutes[appComputeRoutes.length - 1],
    );
    const flat1Idx = routes.findIndex((r) => r.source === "^/flat1$");
    const flat2Idx = routes.findIndex((r) => r.source === "^/flat2$");
    const catchAllIdx = routes.findIndex((r) => r.source === "^/.*$");

    expect(flat1Idx).toBeGreaterThan(lastAppIdx);
    expect(flat2Idx).toBeLessThan(catchAllIdx);
    expect(flat1Idx).toBeLessThan(flat2Idx);
  });

  it("empty phases produce no rewrite routes", () => {
    setupManifestMocks({
      routesManifest: {
        rewrites: { beforeFiles: [], afterFiles: [], fallback: [] },
      },
    });

    const manifest = generateHostingManifest(makeMockOptions(), "default");
    const computeRoutes = manifest.routes.filter(
      (r) => r.target?.kind === "compute" && r.source !== "^/.*$",
    );
    expect(computeRoutes).toHaveLength(0);
  });
});
