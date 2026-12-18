import { describe, expect, it } from "vitest";
import { assertValidRegex } from "@aws-amplifygen3/deployment-manifest/regex";
import { ManifestGenerator } from "../src/manifest-generator.js";
import { NitroBuildInfoExtractor } from "../src/nitro-build-info-extractor.js";
import type { NuxtBuildInfo } from "../src/types.js";

function generate(
  path: string,
  rules: NuxtBuildInfo["nitroConfig"]["routeRules"] = {},
  baseURL = "/",
  htmlPath = `${path.slice(1)}/index.html`,
  hasSSR = true,
  publicDir = "/app/.amplify/static",
) {
  return new ManifestGenerator({
    outputDir: "/app/.amplify",
    publicDir,
    serverDir: "/app/.amplify/compute/default",
    hasSSR,
    nuxtVersion: "4.7.1",
    nitroConfig: {
      routeRules: rules,
      baseURL,
      publicAssets: [],
      preset: "node-server",
    },
    prerenderedPages: [{ routePath: path, htmlPath }],
    prerenderedPaths: [path],
    serverRoutes: [],
    hasIPXImageOptimization: false,
  }).generate();
}
function first(manifest: ReturnType<typeof generate>, path: string) {
  for (const route of manifest.routes)
    expect(() => assertValidRegex(route.source)).not.toThrow();
  return manifest.routes.find((route) => new RegExp(route.source).test(path));
}

describe("encoded prerendered paths", () => {
  it("keeps error pages out of ordinary cached aliases", () => {
    const manifest = generate("/404", {}, "/café/", "404.html");
    expect(first(manifest, "/caf%C3%A9/404")?.target.kind).not.toBe("rewrite");
    expect(manifest.routes.some((route) => route.statusCode === 404)).toBe(
      true,
    );
  });
  it("keeps static-only output free of compute references", () => {
    const manifest = generate("/area/[tag]", {}, "/", undefined, false);
    expect(first(manifest, "/area/%5Btag%5D")?.fallback).toEqual({
      kind: "static",
    });
    expect(manifest.compute).toEqual({});
  });
  it("preserves header-only delivery rather than inventing a cache policy", () => {
    const manifest = generate("/area/[tag]", {
      "/area/**": { headers: { "x-rule": "header-only" } },
    });
    const route = first(manifest, "/area/%5Btag%5D");
    expect(route?.target).toEqual({
      kind: "rewrite",
      targetUri: "/area/[tag]",
    });
    expect(route?.headers).toEqual({ "x-rule": "header-only" });
  });

  it("keeps fixed redirects and delegates wildcard destinations to Nitro", () => {
    for (const destination of ["/new", "/new/**"]) {
      const manifest = generate("/area/[tag]", {
        "/area/**": { redirect: { to: destination, statusCode: 307 } },
      });
      const route = first(manifest, "/area/%5Btag%5D");
      expect(route?.target.kind).toBe(
        destination.endsWith("/**") ? "compute" : "redirect",
      );
      if (route?.target.kind === "redirect")
        expect(route.target.statusCode).toBe(307);
    }
  });
  it.each([
    ["/area/[tag]", "/area/%5Btag%5D"],
    ["/area/[tag]", "/area/%5btag%5d"],
    ["/area/[tag]", "/area/%5btag%5D"],
    ["/area/[tag]", "/area/%5Btag]"],
    ["/area/[tag]", "/area/[tag%5D"],
    ["/area/café", "/area/caf%C3%A9"],
    ["/area/café", "/area/caf%c3%a9"],
    ["/area/café", "/area/caf%c3%A9"],
    ["/area/space name", "/area/space%20name"],
    ["/area/file*.html", "/area/file%2A.html"],
    ["/area/plus+name", "/area/plus%2Bname"],
    ["/area/100%", "/area/100%25"],
    ["/area/literal%5Btag%5D", "/area/literal%255Btag%255D"],
    ["/area/$1", "/area/%241"],
  ])("routes %s at %s to its emitted file", (path, request) => {
    for (const base of ["/", "/app/"]) {
      const prefix = base === "/" ? "" : "/app";
      for (const rule of [
        undefined,
        { cors: true },
        { isr: 60 },
        { swr: 30 },
      ]) {
        const manifest = generate(path, rule ? { "/area/**": rule } : {}, base);
        const route = first(manifest, prefix + request);
        expect(route?.target.kind).toBe("rewrite");
        expect(route?.target).toMatchObject({ targetUri: path });
      }
    }
  });

  it("keeps the decoded path's hosting policy across aliases", () => {
    const manifest = generate("/area/[tag]", {
      "/area/[tag]": { cors: true, headers: { "x-rule": "raw" } },
      "/area/%5Btag%5D": { cors: true, headers: { "x-rule": "encoded" } },
    });
    expect(first(manifest, "/area/[tag]")?.headers?.["x-rule"]).toBe("raw");
    expect(first(manifest, "/area/%5Btag%5D")?.headers?.["x-rule"]).toBe("raw");
    expect(first(manifest, "/area/%5btag%5d")?.headers?.["x-rule"]).toBe("raw");
  });

  it("keeps neighbours, encoded separators and double encoding distinct", () => {
    const manifest = generate("/area/[tag]", { "/area/**": { cors: true } });
    for (const path of [
      "/area/tag",
      "/area/%255Btag%255D",
      "/area%2F%5Btag%5D",
      "/area/%5Bother%5D",
    ]) {
      expect(first(manifest, path)?.target.kind).not.toBe("rewrite");
    }
    const percent = generate("/area/literal%5Btag%5D", {
      "/area/**": { cors: true },
    });
    expect(first(percent, "/area/literal%5Btag%5D")?.target.kind).not.toBe(
      "static",
    );
  });

  it("normalizes configured routes once, but not already-decoded Nitro metadata", async () => {
    const nitro = {
      options: {
        output: {
          dir: "/app",
          publicDir: "/app/static",
          serverDir: "/app/missing",
        },
        baseURL: "/",
        preset: "node-server",
        routeRules: {},
        publicAssets: [],
        prerender: { routes: ["/area/caf%C3%A9", "/area/literal%2520"] },
      },
      _prerenderedRoutes: [
        { route: "/area/café" },
        { route: "/area/literal%20" },
      ],
    } as unknown as ConstructorParameters<typeof NitroBuildInfoExtractor>[0];
    const info = await new NitroBuildInfoExtractor(nitro).extract();
    expect(info.prerenderedPaths).toEqual(["/area/café", "/area/literal%20"]);
    expect(info.prerenderedPages.map((page) => page.routePath)).toEqual([
      "/area/café",
      "/area/literal%20",
    ]);
  });
});

describe("encoded alias physical output layout", () => {
  it.each([
    ["/app/.amplify/static", "/app/", ""],
    ["/app/.amplify/static/", "/a/b/", ""],
    ["/app/.amplify/static/app/", "/app/", "/app"],
    ["/app/.amplify/static/a/b", "/a/b/", "/a/b"],
    ["/app/.amplify/static/storage", "/app/", "/storage"],
    ["/app/.amplify/static/..cache", "/app/", "/..cache"],
  ])("uses physical output %s for URL base %s", (publicDir, base, physical) => {
    const ruleSets: NuxtBuildInfo["nitroConfig"]["routeRules"][] = [
      {},
      { "/area/**": { cors: true } },
      { "/area/**": { headers: { "x-test": "kept" } } },
    ];
    for (const rules of ruleSets) {
      const manifest = generate(
        "/area/[tag]",
        rules,
        base,
        undefined,
        true,
        publicDir,
      );
      for (const spelling of ["/area/%5Btag%5D", "/area/%5btag%5d"]) {
        const route = first(manifest, base.replace(/\/$/, "") + spelling);
        expect(route?.target).toMatchObject({
          kind: "rewrite",
          targetUri: physical + "/area/[tag]",
        });
        if (rules["/area/**"]?.headers)
          expect(route?.headers?.["x-test"]).toBe("kept");
      }
    }
  });
  it.each(["/app/.amplify/public", "/app/.amplify/static-other", "/outside"])(
    "rejects a public directory outside manifest static assets: %s",
    (publicDir) => {
      expect(() =>
        generate("/area/[tag]", {}, "/app/", undefined, true, publicDir),
      ).toThrow(/publicDir.*static/);
    },
  );
});
