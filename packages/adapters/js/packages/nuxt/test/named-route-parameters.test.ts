import { describe, it, expect } from "vitest";
import { assertValidRegex } from "@aws-amplifygen3/deployment-manifest/regex";
import { RouteRuleParser } from "../src/route-rule-parser.js";
import {
  routePatternToRegex,
  withoutCatchAllName,
} from "../src/glob-to-regex.js";

describe("named Nitro route-rule segments", () => {
  it.each([
    ["/products/:id", "/products/42", true],
    ["/products/:id", "/products/42/", true],
    ["/products/:id/", "/products/42", true],
    ["/products/:id", "/products/", false],
    ["/products/:id", "/products/42/extra", false],
    ["/teams/:team/items/:id", "/teams/red/items/7", true],
    ["/teams/:team/items/:id", "/teams/red/items", false],
    ["/docs/:section/**", "/docs/guide/a/b", true],
    ["/docs/:section/**", "/docs/guide", true],
    ["/files/:id.json", "/files/report", false],
    ["/release:2026/:id", "/release:2026/42", true],
    ["/release:2026/:id", "/releaseX2026/42", false],
  ])("matches %s against %s: %s", (pattern, path, expected) => {
    for (const base of ["/", "/app/", "/:mount/"]) {
      const parser = new RouteRuleParser(base, "default");
      const [route] = parser.parseAll({
        [pattern]: { headers: { "x-rule": "applied" } },
      });
      expect(() => assertValidRegex(route.source)).not.toThrow();
      const prefix = base === "/" ? "" : base.slice(0, -1);
      expect(new RegExp(route.source).test(prefix + path)).toBe(expected);
      if (base === "/:mount/") {
        expect(new RegExp(route.source).test("/other" + path)).toBe(false);
      }
    }
  });

  it.each([
    { redirect: { to: "/destination", statusCode: 302 } },
    { isr: 60 },
    { swr: 30 },
    { cors: true },
    { ssr: false },
  ])("uses named segments for rule %j", (rule) => {
    const [route] = new RouteRuleParser("/", "default").parseAll({
      "/products/:id": rule,
    });
    expect(new RegExp(route.source).test("/products/42")).toBe(true);
    expect(new RegExp(route.source).test("/products/")).toBe(false);
  });
});

describe("named catch-all server handler routes", () => {
  it.each([
    ["/api/named/**:slug", "/api/named/**"],
    ["/docs/:section/**:rest", "/docs/:section/**"],
    ["/api/auth/**:all-paths", "/api/auth/**"],
    ["/**:path", "/**"],
    // Only a trailing `**:name` is a catch-all to Nitro's router.
    ["/api/**:slug/details", "/api/**:slug/details"],
    ["/api/named/**", "/api/named/**"],
    ["/api/items/:id", "/api/items/:id"],
    ["/api/v1:beta/**", "/api/v1:beta/**"],
  ])("reads %s as %s", (route, expected) => {
    expect(withoutCatchAllName(route)).toBe(expected);
  });

  it.each([
    ["/api/named/**:slug", "/api/named/a", true],
    ["/api/named/**:slug", "/api/named/a/b", true],
    ["/api/named/**:slug", "/api/named/a/", true],
    ["/api/named/**:slug", "/api/namedx", false],
    ["/api/named/**:slug", "/api/named:slug", false],
    ["/docs/:section/**:rest", "/docs/guide/a/b", true],
    ["/docs/:section/**:rest", "/docs/guide/a/b/", true],
    ["/docs/:section/**:rest", "/docs", false],
    ["/docs/:section/**:rest", "/docsx/guide/a", false],
  ])("matches %s against %s: %s", (route, path, expected) => {
    for (const base of ["/", "/app/"]) {
      const source = routePatternToRegex(withoutCatchAllName(route), base);
      expect(() => assertValidRegex(source)).not.toThrow();
      const prefix = base === "/" ? "" : base.slice(0, -1);
      expect(new RegExp(source).test(prefix + path)).toBe(expected);
      expect(new RegExp(source).test("/other" + path)).toBe(false);
    }
  });

  it("leaves a `**:name` route-rule key alone: Nitro does not apply such a rule", () => {
    for (const rule of [
      { headers: { "x-rule": "applied" } },
      { redirect: { to: "/destination", statusCode: 302 } },
      { isr: 60 },
      { cors: true },
    ]) {
      const [route] = new RouteRuleParser("/", "default").parseAll({
        "/docs/**:path": rule,
      });
      expect(() => assertValidRegex(route.source)).not.toThrow();
      for (const path of ["/docs", "/docs/a", "/docs/a/b"]) {
        expect(new RegExp(route.source).test(path)).toBe(false);
      }
    }
  });
});
