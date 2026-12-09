import { describe, expect, it } from "vitest";
import { ManifestGenerator } from "../src/adapter/manifest_generator.js";
import type {
  AstroBuildOutput,
  TrailingSlashMode,
} from "../src/types/astro_types.js";

function generate(mode: TrailingSlashMode, base: string, compiled: boolean) {
  const output: AstroBuildOutput = {
    buildMode: "hybrid",
    pages: {
      "/static": {
        path: "/static",
        htmlPath: "static/index.html",
        isStatic: true,
        isDynamic: false,
      },
    },
    ssrRoutes: {
      "/search": {
        path: "/search",
        entrypoint: "search.astro",
        type: "page",
        isDynamic: false,
        ...(compiled
          ? {
              patternRegex:
                mode === "always"
                  ? "^/search\\/$"
                  : mode === "never"
                    ? "^/search$"
                    : "^/search\\/?$",
            }
          : {}),
      },
      "/api.json": {
        path: "/api.json",
        entrypoint: "api.json.ts",
        type: "endpoint",
        isDynamic: false,
        patternRegex: "^/api\\.json/?$",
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
    [{ source: "/legacy", destination: "/new", statusCode: 302 }],
    [],
    mode,
    false,
    base,
  );
}

const cases = (["always", "never", "ignore"] as const).flatMap((mode) =>
  ["", "/docs", "/v1.0"].flatMap((base) =>
    [false, true].map((compiled) => ({ mode, base, compiled })),
  ),
);

describe("SSR slash normalization", () => {
  it.each(cases)(
    "delegates both spellings: $mode / $base / compiled=$compiled",
    ({ mode, base, compiled }) => {
      const manifest = generate(mode, base, compiled);
      for (const spelling of ["/search", "/search/"]) {
        const route = manifest.routes.find((route) =>
          new RegExp(route.source).test(base + spelling),
        );
        expect(route?.target).toEqual({
          kind: "compute",
          computeName: "default",
        });
        expect(route?.fallback).toEqual({
          kind: "compute",
          computeName: "default",
        });
      }
      expect(
        manifest.routes.some(
          (route) =>
            route.target.kind === "redirect" &&
            new RegExp(route.source).test(base + "/search"),
        ),
      ).toBe(false);
    },
  );

  it.each(["always", "never", "ignore"] as const)(
    "keeps static, explicit redirect and endpoint boundaries under %s",
    (mode) => {
      const manifest = generate(mode, "/docs", true);
      const first = (url: string) =>
        manifest.routes.find((route) => new RegExp(route.source).test(url));
      const staticPath = mode === "always" ? "/static/" : "/static";
      expect(first("/docs" + staticPath)?.target.kind).toBe("static");
      if (mode !== "ignore") {
        const alternate = mode === "always" ? "/static" : "/static/";
        expect(first("/docs" + alternate)?.target).toEqual({
          kind: "redirect",
          statusCode: 308,
          targetUri: "/docs" + staticPath,
        });
      }
      expect(first("/docs/legacy")?.target).toEqual({
        kind: "redirect",
        statusCode: 302,
        targetUri: "/new",
      });
      expect(first("/docs/api.json")?.target.kind).toBe("compute");
      expect(first("/docs-other/search")).toBeUndefined();
    },
  );
});
