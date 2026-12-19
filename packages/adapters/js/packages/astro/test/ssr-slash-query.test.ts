import { describe, expect, it } from "vitest";
import { ManifestGenerator } from "../src/adapter/manifest_generator.js";
import type {
  AstroBuildOutput,
  TrailingSlashMode,
} from "../src/types/astro_types.js";

function generate(
  mode: TrailingSlashMode,
  base: string,
  compiled: boolean,
  version = "7.4.14",
  hasMiddleware = false,
) {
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
    astroVersion: version,
    basePath: base,
  };
  return new ManifestGenerator("default").generate(
    output,
    [],
    [{ source: "/legacy", destination: "/new", statusCode: 302 }],
    [],
    mode,
    hasMiddleware,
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

describe("SSR slash normalization compatibility", () => {
  it.each(["5.0.0", "5.1.0", "5.1.9", "unknown", "invalid", "5.2.0-beta.1"])(
    "keeps the hosting redirect for %s",
    (version) => {
      for (const mode of ["always", "never"] as const) {
        const manifest = generate(mode, "/docs", true, version);
        const alternate = mode === "always" ? "/docs/search" : "/docs/search/";
        const route = manifest.routes.find((route) =>
          new RegExp(route.source).test(alternate),
        );
        expect(route?.target).toEqual({
          kind: "redirect",
          statusCode: 308,
          targetUri: mode === "always" ? "/docs/search/" : "/docs/search",
        });
      }
    },
  );
  it.each(["5.2.0", "5.2.0+build.1", "5.18.2", "6.4.8", "7.4.14"])(
    "delegates to Astro for %s",
    (version) => {
      for (const mode of ["always", "never"] as const) {
        const manifest = generate(mode, "", true, version);
        const alternate = mode === "always" ? "/search" : "/search/";
        expect(
          manifest.routes.find((route) =>
            new RegExp(route.source).test(alternate),
          )?.target.kind,
        ).toBe("compute");
      }
    },
  );
});

describe("edge middleware slash routing", () => {
  it.each(cases)(
    "keeps hosting redirects: $mode / $base / compiled=$compiled",
    ({ mode, base, compiled }) => {
      for (const version of ["5.2.0", "5.18.2", "6.4.8", "7.4.14"]) {
        const manifest = generate(mode, base, compiled, version, true);
        expect(manifest.middleware?.preCache?.computeName).toBe("middleware");
        expect(manifest.compute.middleware).toBeDefined();
        const first = (path: string) =>
          manifest.routes.find((route) => new RegExp(route.source).test(path));
        for (const spelling of ["/search", "/search/"]) {
          const alternate =
            (mode === "always" && !spelling.endsWith("/")) ||
            (mode === "never" && spelling.endsWith("/"));
          if (alternate)
            expect(first(base + spelling)?.target).toEqual({
              kind: "redirect",
              statusCode: 308,
              targetUri: base + (mode === "always" ? "/search/" : "/search"),
            });
          else
            expect(first(base + spelling)?.target).toEqual({
              kind: "compute",
              computeName: "default",
            });
        }
        expect(first(base + "/api.json")?.target.kind).toBe("compute");
        expect(first(base + "/legacy")?.target).toEqual({
          kind: "redirect",
          statusCode: 302,
          targetUri: "/new",
        });
      }
    },
  );
});
