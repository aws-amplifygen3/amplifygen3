import { describe, it, expect } from "vitest";
import { findMatchingRoute, resolveTarget } from "./route-evaluator.js";
import type { IncomingMessage } from "http";
import type { RouteConfiguration } from "../types.js";

function mockRequest(
  urlPath: string,
  headers: Record<string, string> = {},
): IncomingMessage {
  return { url: urlPath, headers } as unknown as IncomingMessage;
}

describe("findMatchingRoute", () => {
  const routes: RouteConfiguration[] = [
    {
      source: "^/_next/static/.*$",
      target: {
        kind: "static",
        cacheControl: "public, max-age=31536000, immutable",
      },
      fallback: { kind: "static" },
    },
    {
      source: "^/api/hello$",
      target: { kind: "compute", computeName: "default" },
      fallback: { kind: "static" },
    },
    {
      source: "^/about$",
      target: { kind: "static", cacheControl: "public, max-age=3600" },
      fallback: { kind: "compute", computeName: "default" },
    },
    {
      source: "^/old-page$",
      target: { kind: "redirect", statusCode: 301, targetUri: "/new-page" },
      fallback: { kind: "static" },
    },
    {
      source: "^/.*$",
      target: { kind: "static", cacheControl: "public, max-age=3600" },
      fallback: { kind: "compute", computeName: "default" },
    },
  ];

  it("matches static asset route", () => {
    const route = findMatchingRoute(routes, "/_next/static/chunks/main.js");
    expect(route).toBeDefined();
    expect(route!.target!.kind).toBe("static");
  });

  it("matches compute API route", () => {
    const route = findMatchingRoute(routes, "/api/hello");
    expect(route).toBeDefined();
    expect(route!.target!.kind).toBe("compute");
  });

  it("matches static page route", () => {
    const route = findMatchingRoute(routes, "/about");
    expect(route).toBeDefined();
    expect(route!.target!.kind).toBe("static");
  });

  it("matches redirect route", () => {
    const route = findMatchingRoute(routes, "/old-page");
    expect(route).toBeDefined();
    expect(route!.target!.kind).toBe("redirect");
  });

  it("matches catch-all route for unknown paths", () => {
    const route = findMatchingRoute(routes, "/some/random/path");
    expect(route).toBeDefined();
    expect(route!.source).toBe("^/.*$");
  });

  it("returns first matching route (order matters)", () => {
    const route = findMatchingRoute(routes, "/_next/static/file.js");
    expect(route!.source).toBe("^/_next/static/.*$");
  });

  it("returns undefined when no route matches", () => {
    const noRoutes: RouteConfiguration[] = [
      {
        source: "^/specific$",
        target: { kind: "static" },
        fallback: { kind: "static" },
      },
    ];
    const route = findMatchingRoute(noRoutes, "/other");
    expect(route).toBeUndefined();
  });

  it("skips routes with invalid regex", () => {
    const badRoutes: RouteConfiguration[] = [
      {
        source: "[invalid",
        target: { kind: "static" },
        fallback: { kind: "static" },
      },
      {
        source: "^/fallback$",
        target: { kind: "compute", computeName: "default" },
        fallback: { kind: "static" },
      },
    ];
    const route = findMatchingRoute(badRoutes, "/fallback");
    expect(route).toBeDefined();
    expect(route!.source).toBe("^/fallback$");
  });
});

describe("resolveTarget", () => {
  it("returns target when no condition is present", () => {
    const route: RouteConfiguration = {
      source: "^/api/hello$",
      target: { kind: "compute", computeName: "default" },
      fallback: { kind: "static" },
    };
    const target = resolveTarget(route, mockRequest("/api/hello"));
    expect(target?.kind).toBe("compute");
  });

  it("returns fallback when target is undefined and no condition", () => {
    const route: RouteConfiguration = {
      source: "^/.*$",
      fallback: { kind: "compute", computeName: "default" },
    };
    const target = resolveTarget(route, mockRequest("/anything"));
    expect(target?.kind).toBe("compute");
  });

  it("returns target when condition evaluates to true (Header Eq)", () => {
    const route: RouteConfiguration = {
      source: "^/.*$",
      target: { kind: "compute", computeName: "default" },
      condition: {
        operationType: "Header",
        key: "x-custom",
        value: "yes",
        operation: "Eq",
      },
      fallback: { kind: "static" },
    };
    const target = resolveTarget(
      route,
      mockRequest("/", { "x-custom": "yes" }),
    );
    expect(target?.kind).toBe("compute");
  });

  it("returns fallback when condition evaluates to false (Header Eq)", () => {
    const route: RouteConfiguration = {
      source: "^/.*$",
      target: { kind: "compute", computeName: "default" },
      condition: {
        operationType: "Header",
        key: "x-custom",
        value: "yes",
        operation: "Eq",
      },
      fallback: { kind: "static" },
    };
    const target = resolveTarget(route, mockRequest("/", { "x-custom": "no" }));
    expect(target?.kind).toBe("static");
  });

  it("evaluates Header Contains operation", () => {
    const route: RouteConfiguration = {
      source: "^/.*$",
      target: { kind: "compute", computeName: "default" },
      condition: {
        operationType: "Header",
        key: "accept",
        value: "json",
        operation: "Contains",
      },
      fallback: { kind: "static" },
    };
    const target = resolveTarget(
      route,
      mockRequest("/", { accept: "application/json" }),
    );
    expect(target?.kind).toBe("compute");
  });

  it("evaluates Header StartsWith operation", () => {
    const route: RouteConfiguration = {
      source: "^/.*$",
      target: { kind: "compute", computeName: "default" },
      condition: {
        operationType: "Header",
        key: "content-type",
        value: "text/",
        operation: "StartsWith",
      },
      fallback: { kind: "static" },
    };
    const target = resolveTarget(
      route,
      mockRequest("/", { "content-type": "text/html" }),
    );
    expect(target?.kind).toBe("compute");
  });

  it("evaluates Header EndsWith operation", () => {
    const route: RouteConfiguration = {
      source: "^/.*$",
      target: { kind: "compute", computeName: "default" },
      condition: {
        operationType: "Header",
        key: "content-type",
        value: "json",
        operation: "EndsWith",
      },
      fallback: { kind: "static" },
    };
    const target = resolveTarget(
      route,
      mockRequest("/", { "content-type": "application/json" }),
    );
    expect(target?.kind).toBe("compute");
  });

  it("evaluates Header Missing operation", () => {
    const route: RouteConfiguration = {
      source: "^/.*$",
      target: { kind: "compute", computeName: "default" },
      condition: {
        operationType: "Header",
        key: "authorization",
        value: "",
        operation: "Missing",
      },
      fallback: { kind: "static" },
    };
    const target = resolveTarget(route, mockRequest("/"));
    expect(target?.kind).toBe("compute");
  });

  it("evaluates Header NotEq operation", () => {
    const route: RouteConfiguration = {
      source: "^/.*$",
      target: { kind: "compute", computeName: "default" },
      condition: {
        operationType: "Header",
        key: "x-mode",
        value: "debug",
        operation: "NotEq",
      },
      fallback: { kind: "static" },
    };
    const target = resolveTarget(
      route,
      mockRequest("/", { "x-mode": "production" }),
    );
    expect(target?.kind).toBe("compute");
  });

  it("evaluates Query condition", () => {
    const route: RouteConfiguration = {
      source: "^/.*$",
      target: { kind: "compute", computeName: "default" },
      condition: {
        operationType: "Query",
        key: "format",
        value: "json",
        operation: "Eq",
      },
      fallback: { kind: "static" },
    };
    const target = resolveTarget(route, mockRequest("/?format=json"));
    expect(target?.kind).toBe("compute");
  });

  it("evaluates Path condition", () => {
    const route: RouteConfiguration = {
      source: "^/.*$",
      target: { kind: "compute", computeName: "default" },
      condition: {
        operationType: "Path",
        key: "",
        value: "/api",
        operation: "StartsWith",
      },
      fallback: { kind: "static" },
    };
    const target = resolveTarget(route, mockRequest("/api/users"));
    expect(target?.kind).toBe("compute");
  });

  it("evaluates AND condition (all true)", () => {
    const route: RouteConfiguration = {
      source: "^/.*$",
      target: { kind: "compute", computeName: "default" },
      condition: {
        and: [
          { operationType: "Header", key: "x-a", value: "1", operation: "Eq" },
          { operationType: "Header", key: "x-b", value: "2", operation: "Eq" },
        ],
      },
      fallback: { kind: "static" },
    };
    const target = resolveTarget(
      route,
      mockRequest("/", { "x-a": "1", "x-b": "2" }),
    );
    expect(target?.kind).toBe("compute");
  });

  it("evaluates AND condition (one false)", () => {
    const route: RouteConfiguration = {
      source: "^/.*$",
      target: { kind: "compute", computeName: "default" },
      condition: {
        and: [
          { operationType: "Header", key: "x-a", value: "1", operation: "Eq" },
          { operationType: "Header", key: "x-b", value: "2", operation: "Eq" },
        ],
      },
      fallback: { kind: "static" },
    };
    const target = resolveTarget(
      route,
      mockRequest("/", { "x-a": "1", "x-b": "wrong" }),
    );
    expect(target?.kind).toBe("static");
  });

  it("evaluates OR condition (one true)", () => {
    const route: RouteConfiguration = {
      source: "^/.*$",
      target: { kind: "compute", computeName: "default" },
      condition: {
        or: [
          { operationType: "Header", key: "x-a", value: "1", operation: "Eq" },
          { operationType: "Header", key: "x-b", value: "2", operation: "Eq" },
        ],
      },
      fallback: { kind: "static" },
    };
    const target = resolveTarget(
      route,
      mockRequest("/", { "x-a": "wrong", "x-b": "2" }),
    );
    expect(target?.kind).toBe("compute");
  });

  it("evaluates OR condition (all false)", () => {
    const route: RouteConfiguration = {
      source: "^/.*$",
      target: { kind: "compute", computeName: "default" },
      condition: {
        or: [
          { operationType: "Header", key: "x-a", value: "1", operation: "Eq" },
          { operationType: "Header", key: "x-b", value: "2", operation: "Eq" },
        ],
      },
      fallback: { kind: "static" },
    };
    const target = resolveTarget(
      route,
      mockRequest("/", { "x-a": "wrong", "x-b": "wrong" }),
    );
    expect(target?.kind).toBe("static");
  });
});

describe("resolveTarget with redirect and rewrite routes", () => {
  it("resolves redirect target", () => {
    const route: RouteConfiguration = {
      source: "^/old-page$",
      target: { kind: "redirect", statusCode: 301, targetUri: "/new-page" },
      fallback: { kind: "static" },
    };
    const target = resolveTarget(route, mockRequest("/old-page"));
    expect(target?.kind).toBe("redirect");
    if (target?.kind === "redirect") {
      expect(target.statusCode).toBe(301);
      expect(target.targetUri).toBe("/new-page");
    }
  });

  it("resolves temporary redirect (302)", () => {
    const route: RouteConfiguration = {
      source: "^/temp$",
      target: { kind: "redirect", statusCode: 302, targetUri: "/destination" },
      fallback: { kind: "static" },
    };
    const target = resolveTarget(route, mockRequest("/temp"));
    expect(target?.kind).toBe("redirect");
    if (target?.kind === "redirect") {
      expect(target.statusCode).toBe(302);
    }
  });

  it("falls back from static to compute (rewrite behavior)", () => {
    const route: RouteConfiguration = {
      source: "^/ssr-page$",
      target: { kind: "static" },
      fallback: { kind: "compute", computeName: "default" },
    };
    // When condition is absent, target is returned
    const target = resolveTarget(route, mockRequest("/ssr-page"));
    expect(target?.kind).toBe("static");
    // The fallback would be used by handleTarget when the static file is not found
    expect(route.fallback!.kind).toBe("compute");
  });

  it("conditional redirect based on header", () => {
    const route: RouteConfiguration = {
      source: "^/maybe-redirect$",
      target: { kind: "redirect", statusCode: 308, targetUri: "/moved" },
      condition: {
        operationType: "Header",
        key: "x-redirect",
        value: "true",
        operation: "Eq",
      },
      fallback: { kind: "static" },
    };

    const withHeader = resolveTarget(
      route,
      mockRequest("/maybe-redirect", { "x-redirect": "true" }),
    );
    expect(withHeader?.kind).toBe("redirect");

    const withoutHeader = resolveTarget(route, mockRequest("/maybe-redirect"));
    expect(withoutHeader?.kind).toBe("static");
  });
});

describe("findMatchingRoute with methods", () => {
  it("route without methods matches any method", () => {
    const routes: RouteConfiguration[] = [
      { source: "^/.*$", target: { kind: "static" } },
    ];
    for (const method of [
      "GET",
      "POST",
      "PUT",
      "DELETE",
      "PATCH",
      "HEAD",
      "OPTIONS",
    ]) {
      const route = findMatchingRoute(routes, "/page", method);
      expect(route).toBeDefined();
    }
  });

  it("GET/HEAD static rule is skipped for POST which matches later compute rule", () => {
    const routes: RouteConfiguration[] = [
      {
        source: "^/.*$",
        methods: ["GET", "HEAD"],
        target: { kind: "static" },
      },
      {
        source: "^/.*$",
        methods: ["POST"],
        target: { kind: "compute", computeName: "default" },
      },
    ];

    const getRoute = findMatchingRoute(routes, "/page", "GET");
    expect(getRoute).toBeDefined();
    expect(getRoute!.target!.kind).toBe("static");

    const headRoute = findMatchingRoute(routes, "/page", "HEAD");
    expect(headRoute).toBeDefined();
    expect(headRoute!.target!.kind).toBe("static");

    const postRoute = findMatchingRoute(routes, "/page", "POST");
    expect(postRoute).toBeDefined();
    expect(postRoute!.target!.kind).toBe("compute");
  });

  it("method matching is case-insensitive", () => {
    const routes: RouteConfiguration[] = [
      {
        source: "^/api/.*$",
        methods: ["POST"],
        target: { kind: "compute", computeName: "default" },
      },
    ];

    expect(findMatchingRoute(routes, "/api/action", "post")).toBeDefined();
    expect(findMatchingRoute(routes, "/api/action", "Post")).toBeDefined();
    expect(findMatchingRoute(routes, "/api/action", "POST")).toBeDefined();
  });

  it("falls through to default when no rule matches the method", () => {
    const routes: RouteConfiguration[] = [
      {
        source: "^/.*$",
        methods: ["POST"],
        target: { kind: "compute", computeName: "default" },
      },
    ];

    const route = findMatchingRoute(routes, "/page", "GET");
    expect(route).toBeUndefined();
  });

  it("empty methods array matches nothing", () => {
    const routes: RouteConfiguration[] = [
      {
        source: "^/.*$",
        methods: [],
        target: { kind: "static" },
      },
    ];

    const route = findMatchingRoute(routes, "/page", "GET");
    expect(route).toBeUndefined();
  });

  it("falls through method-constrained route to unconstrained catch-all", () => {
    const routes: RouteConfiguration[] = [
      {
        source: "^/.*$",
        methods: ["GET", "HEAD"],
        target: { kind: "static" },
      },
      {
        source: "^/.*$",
        target: { kind: "compute", computeName: "default" },
      },
    ];

    const putRoute = findMatchingRoute(routes, "/page", "PUT");
    expect(putRoute).toBeDefined();
    expect(putRoute!.target!.kind).toBe("compute");
  });

  it("omitting method parameter skips routes with methods constraint", () => {
    const routes: RouteConfiguration[] = [
      {
        source: "^/.*$",
        methods: ["GET"],
        target: { kind: "static" },
      },
      {
        source: "^/.*$",
        target: { kind: "compute", computeName: "default" },
      },
    ];

    const route = findMatchingRoute(routes, "/page");
    expect(route).toBeDefined();
    expect(route!.target!.kind).toBe("compute");
  });
});
