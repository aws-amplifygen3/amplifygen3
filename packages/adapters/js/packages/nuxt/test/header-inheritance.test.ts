import { describe, expect, it } from "vitest";
import { assertValidRegex } from "@aws-amplifygen3/deployment-manifest/regex";
import { RouteRuleParser } from "../src/route-rule-parser.js";
import type { NitroRouteRule } from "../src/types.js";

describe("nested header-only route rules", () => {
  it.each(["/standalone", "/standalone/"])(
    "keeps both URL spellings for a standalone literal rule %s",
    (pattern) => {
      const routes = new RouteRuleParser("/", "default").parseAll({
        [pattern]: { headers: { standalone: "yes" } },
      });
      for (const path of ["/standalone", "/standalone/"]) {
        expect(new RegExp(routes[0].source).test(path)).toBe(true);
      }
      expect(new RegExp(routes[0].source).test("/standalone/extra")).toBe(
        false,
      );
      assertValidRegex(routes[0].source);
    },
  );
  it.each([
    ["/", false],
    ["/", true],
    ["/app/", false],
    ["/app/", true],
  ] as const)("inherits headers at base %s, reversed=%s", (base, reverse) => {
    const entries: [string, NitroRouteRule][] = [
      ["/catalog/**", { headers: { "x-parent": "parent", shared: "parent" } }],
      [
        "/catalog/special",
        { headers: { "x-child": "child", shared: "child" } },
      ],
    ];
    if (reverse) entries.reverse();
    const input = Object.fromEntries(entries);
    const original = JSON.stringify(input);
    const routes = new RouteRuleParser(base, "default").parseAll(input);
    for (const route of routes) assertValidRegex(route.source);
    const prefix = base === "/" ? "" : "/app";
    const routeFor = (path: string) =>
      routes.find((r) => new RegExp(r.source).test(prefix + path));
    for (const path of ["/catalog/special", "/catalog/special/"]) {
      expect(routeFor(path)?.headers).toEqual({
        "x-child": "child",
        shared: "child",
        "x-parent": "parent",
      });
      expect(routeFor(path)?.target).toEqual({ kind: "static" });
      expect(routeFor(path)?.fallback).toEqual({
        kind: "compute",
        computeName: "default",
      });
    }
    for (const path of [
      "/catalog",
      "/catalog/plain",
      "/catalog/special/extra",
    ]) {
      expect(routeFor(path)?.headers).toEqual({
        "x-parent": "parent",
        shared: "parent",
      });
    }
    expect(routeFor("/catalogue/plain")).toBeUndefined();
    expect(JSON.stringify(input)).toBe(original);
  });

  it.each([
    [0, 1, 2],
    [0, 2, 1],
    [1, 0, 2],
    [1, 2, 0],
    [2, 0, 1],
    [2, 1, 0],
  ])(
    "inherits the closest ancestor regardless of order %s,%s,%s",
    (...order) => {
      const entries: [string, NitroRouteRule][] = [
        ["/**", { headers: { root: "root", shared: "root" } }],
        ["/tree/**", { headers: { branch: "branch", shared: "branch" } }],
        ["/tree/leaf", { headers: { leaf: "leaf" } }],
      ];
      const routes = new RouteRuleParser("/", "default").parseAll(
        Object.fromEntries(order.map((i) => entries[i])),
      );
      const routeFor = (path: string) =>
        routes.find((r) => new RegExp(r.source).test(path));
      expect(routeFor("/tree/leaf")?.headers).toEqual({
        leaf: "leaf",
        branch: "branch",
        shared: "branch",
        root: "root",
      });
      expect(routeFor("/tree/plain")?.headers).toEqual({
        branch: "branch",
        shared: "branch",
        root: "root",
      });
      expect(routeFor("/elsewhere")?.headers).toEqual({
        root: "root",
        shared: "root",
      });
    },
  );

  it("lets child headers override differently cased parent header names", () => {
    const routes = new RouteRuleParser("/", "default").parseAll({
      "/case/**": { headers: { "X-Shared": "parent", parent: "yes" } },
      "/case/child": { headers: { "x-shared": "child" } },
    });
    expect(Object.entries(routes[0].headers!)).toEqual([
      ["x-shared", "child"],
      ["parent", "yes"],
    ]);
  });

  it("uses the last trailing-slash alias instead of merging shadowed rules", () => {
    const routes = new RouteRuleParser("/", "default").parseAll({
      "/alias/**": { headers: { parent: "parent" } },
      "/alias/child": { headers: { first: "first" } },
      "/alias/child/": { headers: { last: "last" } },
    });
    expect(routes).toHaveLength(2);
    expect(routes[0].headers).toEqual({ last: "last", parent: "parent" });
  });

  it("inherits into nested wildcard subtrees without leaking to similarly named paths", () => {
    const routes = new RouteRuleParser("/", "default").parseAll({
      "/tree.v1/**": { headers: { parent: "yes", shared: "parent" } },
      "/tree.v1/branch/**": { headers: { shared: "branch" } },
    });
    expect(routes[0].headers).toEqual({ shared: "branch", parent: "yes" });
    expect(new RegExp(routes[0].source).test("/tree.v1/branch/deep")).toBe(
      true,
    );
    expect(new RegExp(routes[0].source).test("/treeXv1/branch/deep")).toBe(
      false,
    );
  });

  it("drops a previous alias's headers when the last alias has none", () => {
    const routes = new RouteRuleParser("/", "default").parseAll({
      "/alias/**": { headers: { parent: "parent" } },
      "/alias/child": { headers: { stale: "stale" } },
      "/alias/child/": {},
    });
    expect(routes).toHaveLength(1);
    expect(routes[0].headers).toEqual({ parent: "parent" });
  });

  it("does not treat a dynamic prefix as a fixed-prefix ancestor", () => {
    const routes = new RouteRuleParser("/", "default").parseAll({
      "/tree/*/**": { headers: { dynamic: "yes" } },
      "/tree/static": { headers: { literal: "yes" } },
    });
    expect(routes[1].headers).toEqual({ literal: "yes" });
  });
});
