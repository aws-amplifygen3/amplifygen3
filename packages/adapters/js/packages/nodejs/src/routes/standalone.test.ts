import { assertValidRegex } from "@aws-amplifygen3/deployment-manifest/regex";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import type { NormalizedServer } from "../types.js";
import { buildStandaloneRoutes } from "./standalone.js";

function serverWithComputeName(computeName: string): NormalizedServer {
  return { computeName, entrypoint: "server.js", routePrefixes: ["/"] };
}

describe("buildStandaloneRoutes", () => {
  it("returns one compute-primary catch-all route with compute fallback", () => {
    expect(buildStandaloneRoutes(serverWithComputeName("default"))).toEqual([
      {
        source: "^/.*$",
        target: { kind: "compute", computeName: "default" },
        fallback: { kind: "compute", computeName: "default" },
      },
    ]);
  });

  it("matches the complete standalone route snapshot", () => {
    expect(
      buildStandaloneRoutes(serverWithComputeName("standalone-server")),
    ).toMatchSnapshot();
  });

  it("emits only gateway-compatible route sources", () => {
    const routes = buildStandaloneRoutes(serverWithComputeName("api"));

    for (const route of routes) {
      expect(() => assertValidRegex(route.source)).not.toThrow();
    }
  });

  it("never emits static, rewrite, or image optimization targets", () => {
    const routes = buildStandaloneRoutes(serverWithComputeName("api"));

    for (const route of routes) {
      expect(route.target?.kind).toBe("compute");
      expect(route.fallback.kind).toBe("compute");
    }
  });

  it("preserves every input compute name in each target and fallback", () => {
    fc.assert(
      fc.property(fc.string(), (computeName) => {
        const routes = buildStandaloneRoutes(
          serverWithComputeName(computeName),
        );

        expect(routes).toHaveLength(1);
        for (const route of routes) {
          expect(route.fallback).toBeDefined();
          expect(route.target).toEqual({ kind: "compute", computeName });
          expect(route.fallback).toEqual({ kind: "compute", computeName });
        }
      }),
    );
  });
});
