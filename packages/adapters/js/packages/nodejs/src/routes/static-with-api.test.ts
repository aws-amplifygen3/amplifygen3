import { assertValidRegex } from "@aws-amplifygen3/deployment-manifest/regex";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { findMatchingRoute } from "../../../deployment-manifest/src/emulator/route-evaluator.js";
import type { NormalizedServer } from "../types.js";
import {
  RoutePrefixError,
  buildApiPrefixRoutes,
  buildStaticWithApiRoutes,
  listStaticShadowingPrefixes,
} from "./static-with-api.js";

function server(
  computeName: string,
  routePrefixes: string[],
): NormalizedServer {
  return { computeName, entrypoint: "api/server.js", routePrefixes };
}

const singleSegment = fc
  .stringMatching(/^[a-z][a-z0-9-]{0,10}$/)
  .filter((segment) => segment.length > 0);

describe("buildStaticWithApiRoutes", () => {
  it("emits every compute route before the static catch-all", () => {
    const routes = buildStaticWithApiRoutes(
      server("api", ["/api", "/health"]),
      "static",
    );

    expect(routes).toEqual([
      {
        source: "^/api(?:/.*)?$",
        target: { kind: "compute", computeName: "api" },
        fallback: { kind: "compute", computeName: "api" },
      },
      {
        source: "^/health(?:/.*)?$",
        target: { kind: "compute", computeName: "api" },
        fallback: { kind: "compute", computeName: "api" },
      },
      {
        source: "^/.*$",
        target: {
          kind: "static",
          cacheControl: "public, max-age=0, s-maxage=3600",
        },
        fallback: { kind: "static" },
      },
    ]);
  });

  it("matches the complete static-plus-API route snapshot", () => {
    expect(
      buildStaticWithApiRoutes(server("api", ["/api", "/graphql/"]), "dist"),
    ).toMatchSnapshot();
  });

  it("preserves the input compute name in both target and fallback", () => {
    fc.assert(
      fc.property(fc.string({ minLength: 1 }), (computeName) => {
        const routes = buildStaticWithApiRoutes(
          server(computeName, ["/api"]),
          "static",
        );

        expect(routes[0]?.target).toEqual({ kind: "compute", computeName });
        expect(routes[0]?.fallback).toEqual({ kind: "compute", computeName });
      }),
    );
  });

  it("never emits a rewrite target or alters the request path", () => {
    const routes = buildStaticWithApiRoutes(
      server("api", ["/api", "/internal/metrics"]),
      "static",
    );

    for (const route of routes) {
      expect(route.target?.kind).not.toBe("rewrite");
      expect(route.fallback.kind).not.toBe("rewrite");
      expect(route).not.toHaveProperty("target.targetUri");
      expect(route).not.toHaveProperty("fallback.targetUri");
      expect(JSON.stringify(route)).not.toContain("targetUri");
    }
  });

  it("emits only gateway-compatible route sources", () => {
    const routes = buildStaticWithApiRoutes(
      server("api", ["/api", "/v1.0"]),
      "static",
    );

    for (const route of routes) {
      expect(() => assertValidRegex(route.source)).not.toThrow();
    }
  });

  it("escapes regex metacharacters so a prefix stays a literal path", () => {
    const [apiRoute] = buildStaticWithApiRoutes(
      server("api", ["/v1.0"]),
      "static",
    );

    const source = apiRoute?.source ?? "";

    expect(source).toBe("^/v1\\.0(?:/.*)?$");
    expect(new RegExp(source).test("/v1.0/items")).toBe(true);
    expect(new RegExp(source).test("/v1x0/items")).toBe(false);
  });

  it("treats a bare root prefix as a full-tree compute catch-all", () => {
    const routes = buildStaticWithApiRoutes(server("api", ["/"]), "static");

    expect(routes[0]).toEqual({
      source: "^/.*$",
      target: { kind: "compute", computeName: "api" },
      fallback: { kind: "compute", computeName: "api" },
    });
    expect(routes[routes.length - 1]?.target?.kind).toBe("static");
  });

  it("does not require the static assets directory to exist", () => {
    expect(() =>
      buildStaticWithApiRoutes(
        server("api", ["/api"]),
        "definitely-not-on-disk-9f3c",
      ),
    ).not.toThrow();
  });

  it("rejects an empty static assets directory", () => {
    expect(() => buildStaticWithApiRoutes(server("api", ["/api"]), "")).toThrow(
      RoutePrefixError,
    );
  });

  it("keeps every compute index below every static index for arbitrary prefixes", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(singleSegment, { minLength: 1, maxLength: 5 }),
        (segments) => {
          const routes = buildStaticWithApiRoutes(
            server(
              "api",
              segments.map((segment) => `/${segment}`),
            ),
            "static",
          );

          const computeIndices = routes
            .map((route, index) => ({ route, index }))
            .filter(({ route }) => route.target?.kind === "compute")
            .map(({ index }) => index);
          const staticIndices = routes
            .map((route, index) => ({ route, index }))
            .filter(({ route }) => route.target?.kind === "static")
            .map(({ index }) => index);

          expect(computeIndices).toHaveLength(segments.length);
          expect(staticIndices).toHaveLength(1);
          expect(Math.max(...computeIndices)).toBeLessThan(
            Math.min(...staticIndices),
          );
        },
      ),
    );
  });
});

describe("buildStaticWithApiRoutes prefix conflicts", () => {
  it("rejects duplicate prefixes naming both values", () => {
    expect(() =>
      buildStaticWithApiRoutes(server("api", ["/api", "/api"]), "static"),
    ).toThrow(/"\/api".*"\/api"/);
  });

  it("rejects prefixes that differ only by a trailing slash", () => {
    try {
      buildStaticWithApiRoutes(server("api", ["/api", "/api/"]), "static");
      expect.unreachable("expected a duplicate prefix error");
    } catch (error) {
      expect(error).toBeInstanceOf(RoutePrefixError);
      expect((error as Error).message).toContain('"/api"');
      expect((error as Error).message).toContain('"/api/"');
    }
  });

  it("rejects a nested prefix declared after its ancestor", () => {
    try {
      buildStaticWithApiRoutes(server("api", ["/api", "/api/v1"]), "static");
      expect.unreachable("expected a nested prefix error");
    } catch (error) {
      expect(error).toBeInstanceOf(RoutePrefixError);
      expect((error as Error).message).toContain('"/api"');
      expect((error as Error).message).toContain('"/api/v1"');
    }
  });

  it("rejects a nested prefix declared before its ancestor", () => {
    try {
      buildStaticWithApiRoutes(server("api", ["/api/v1", "/api"]), "static");
      expect.unreachable("expected a nested prefix error");
    } catch (error) {
      expect(error).toBeInstanceOf(RoutePrefixError);
      expect((error as Error).message).toContain('"/api"');
      expect((error as Error).message).toContain('"/api/v1"');
    }
  });

  it("rejects a root prefix combined with any other prefix", () => {
    expect(() =>
      buildStaticWithApiRoutes(server("api", ["/api", "/"]), "static"),
    ).toThrow(/"\/".*"\/api"|"\/api".*"\/"/);
  });

  it("lets a root route compose with prefixes when the caller owns the static plan", () => {
    // A contributing caller interposes its static plan: prefixes go ahead of
    // it, the root route behind it, so both are reachable.
    const routes = buildApiPrefixRoutes(server("api", ["/api", "/"]), {
      rootComposesWithPrefixes: true,
    });
    expect(routes.map((route) => route.source)).toEqual([
      "^/api(?:/.*)?$",
      "^/.*$",
    ]);
    for (const route of routes) {
      expect(route.target).toEqual({ kind: "compute", computeName: "api" });
    }

    // Nested non-root prefixes stay conflicts: nothing is evaluated between
    // them, static plan or not.
    expect(() =>
      buildApiPrefixRoutes(server("api", ["/api", "/api/v1"]), {
        rootComposesWithPrefixes: true,
      }),
    ).toThrow(RoutePrefixError);
  });

  it("accepts sibling prefixes that share a textual prefix", () => {
    expect(() =>
      buildStaticWithApiRoutes(server("api", ["/api", "/apixyz"]), "static"),
    ).not.toThrow();
  });

  it("rejects prefixes that are not rooted literal paths", () => {
    for (const invalid of ["api", "", "/api?x=1", "/api/*", "/api /v1"]) {
      expect(() =>
        buildStaticWithApiRoutes(server("api", [invalid]), "static"),
      ).toThrow(RoutePrefixError);
    }
  });

  it("rejects relative and empty path segments", () => {
    for (const invalid of ["/api//v1", "/api/../admin", "/api/."]) {
      expect(() =>
        buildStaticWithApiRoutes(server("api", [invalid]), "static"),
      ).toThrow(RoutePrefixError);
    }
  });
});

describe("buildStaticWithApiRoutes under the real route evaluator", () => {
  const routes = buildStaticWithApiRoutes(server("api", ["/api"]), "static");

  it("selects compute for the prefix and its whole subtree", () => {
    for (const path of ["/api", "/api/users", "/api/users/1"]) {
      expect(findMatchingRoute(routes, path)?.target).toEqual({
        kind: "compute",
        computeName: "api",
      });
    }
  });

  it("selects static for non-API paths", () => {
    for (const path of ["/", "/index.html", "/assets/app.css"]) {
      expect(findMatchingRoute(routes, path)?.target).toEqual({
        kind: "static",
        cacheControl: "public, max-age=0, s-maxage=3600",
      });
    }
  });

  it("does not select compute for a path that merely starts with the prefix text", () => {
    const matched = findMatchingRoute(routes, "/apixyz");

    expect(matched?.target).toEqual({
      kind: "static",
      cacheControl: "public, max-age=0, s-maxage=3600",
    });
    expect(matched?.target?.kind).not.toBe("compute");
  });
});

describe("listStaticShadowingPrefixes", () => {
  it("reports every prefix that shadows static paths", () => {
    expect(
      listStaticShadowingPrefixes(server("api", ["/api", "/graphql/"])),
    ).toEqual([
      {
        declaredPrefix: "/api",
        prefix: "/api",
        source: "^/api(?:/.*)?$",
        shadowsEntireStaticTree: false,
      },
      {
        declaredPrefix: "/graphql/",
        prefix: "/graphql",
        source: "^/graphql(?:/.*)?$",
        shadowsEntireStaticTree: false,
      },
    ]);
  });

  it("flags a root prefix as shadowing the entire static tree", () => {
    expect(listStaticShadowingPrefixes(server("api", ["/"]))).toEqual([
      {
        declaredPrefix: "/",
        prefix: "/",
        source: "^/.*$",
        shadowsEntireStaticTree: true,
      },
    ]);
  });

  it("applies the same conflict detection as route composition", () => {
    expect(() =>
      listStaticShadowingPrefixes(server("api", ["/api", "/api/v1"])),
    ).toThrow(RoutePrefixError);
  });

  it("agrees with the emitted compute route sources", () => {
    const declared = ["/api", "/health/", "/v1.0"];
    const shadowing = listStaticShadowingPrefixes(server("api", declared));
    const routes = buildStaticWithApiRoutes(server("api", declared), "static");

    expect(shadowing.map((entry) => entry.source)).toEqual(
      routes.slice(0, -1).map((route) => route.source),
    );
  });
});
