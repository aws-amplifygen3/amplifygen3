import { describe, expect, it } from "vitest";
import { ManifestGenerator } from "../src/adapter/manifest_generator";
import type {
  AstroBuildOutput,
  TrailingSlashMode,
} from "../src/types/astro_types";

function routes(
  base: string,
  slash: TrailingSlashMode,
  pattern: boolean,
  type: "page" | "endpoint" = "page",
) {
  const output: AstroBuildOutput = {
    buildMode: "hybrid",
    pages: {},
    ssrRoutes: {
      "/": {
        path: "/",
        type,
        isDynamic: false,
        entrypoint: "server/entry.mjs",
        ...(pattern ? { patternRegex: "^\\/$" } : {}),
      },
    },
    staticAssets: [],
    clientScripts: [],
    astroVersion: "7.4.14",
    basePath: base,
  };
  return new ManifestGenerator("default").generate(
    output,
    [],
    [],
    [],
    slash,
    false,
    base,
  ).routes;
}
describe("SSR index at a configured base", () => {
  for (const slash of ["ignore", "always", "never"] as const) {
    for (const base of ["/docs", "/v1.0"]) {
      for (const pattern of [false, true]) {
        it.each(["page", "endpoint"] as const)(
          `${slash}, ${base}, compiled pattern=${pattern}: routes both index spellings for %s`,
          (type) => {
            const generated = routes(base, slash, pattern, type);
            for (const path of [base, base + "/"]) {
              const first = generated.find((route) =>
                new RegExp(route.source).test(path),
              );
              expect(first?.target).toEqual({
                kind: "compute",
                computeName: "default",
              });
            }
            for (const path of [
              "/",
              base + "-other",
              base.replace(".", "X") + "-other",
            ]) {
              expect(
                generated.some((route) => new RegExp(route.source).test(path)),
              ).toBe(false);
            }
            if (base.includes("."))
              expect(
                generated.some((route) =>
                  new RegExp(route.source).test("/v1X0"),
                ),
              ).toBe(false);
          },
        );
      }
    }
    it(`keeps the unbased root unchanged for ${slash}`, () => {
      const generated = routes("", slash, true);
      expect(
        generated.find((route) => new RegExp(route.source).test("/"))?.source,
      ).toBe("^\\/$");
    });
  }
});
