import { describe, it, expect } from "vitest";
import { assertValidRegex } from "@aws-amplifygen3/deployment-manifest/regex";
import { RouteRuleParser } from "../src/route-rule-parser.js";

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
