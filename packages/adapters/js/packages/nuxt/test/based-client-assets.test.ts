import { describe, expect, it } from "vitest";
import { ManifestGenerator } from "../src/manifest-generator.js";
import type { NuxtBuildInfo } from "../src/types.js";

function generate(baseURL: string, cdnURL?: string, hasSSR = true) {
  const info: NuxtBuildInfo = {
    outputDir: "/app/.amplify",
    publicDir: "/app/.amplify/static",
    serverDir: "/app/.amplify/compute/default",
    hasSSR,
    nuxtVersion: "4.7.1",
    nitroConfig: {
      routeRules: {},
      baseURL,
      cdnURL,
      publicAssets: [],
      preset: "node-server",
    },
    prerenderedPages: [],
    serverRoutes: [],
    hasIPXImageOptimization: false,
  };
  return new ManifestGenerator(info).generate();
}

const immutable = "public, max-age=31536000, immutable";

describe("based client assets", () => {
  it.each(["/app", "/app/", "/docs.v1/", "/docs+v1/"])(
    "maps %s asset requests to the unbased static directory",
    (base) => {
      const route = generate(base).routes[0];
      const prefix = base.replace(/\/$/, "");
      expect(route.target).toEqual({
        kind: "rewrite",
        targetUri: "/_nuxt$1",
        cacheControl: immutable,
      });
      expect(route.fallback).toEqual({ kind: "static" });
      for (const file of [
        "entry.js",
        "nested/app.css",
        "builds/meta/id.json",
      ]) {
        const request = `${prefix}/_nuxt/${file}`;
        expect(request.replace(new RegExp(route.source), "/_nuxt$1")).toBe(
          `/_nuxt/${file}`,
        );
      }
    },
  );

  it.each(["", "/", undefined])("keeps root base %s static", (base) => {
    expect(generate(base ?? "").routes[0].target).toEqual({
      kind: "static",
      cacheControl: immutable,
    });
  });

  it.each(["/", "/app/"])("does not change CDN routing at %s", (base) => {
    const route = generate(base, "https://cdn.example.com/assets/").routes[0];
    expect(route.target).toEqual({ kind: "static", cacheControl: immutable });
    expect(new RegExp(route.source).test("/app/_nuxt/entry.js")).toBe(false);
  });

  it.each([
    "/docsXv1/_nuxt/entry.js",
    "/docs.v1-other/_nuxt/entry.js",
    "/docs.v1/_nuxt-extra/entry.js",
    "/_nuxt/entry.js",
  ])("does not claim neighbouring URL %s", (request) => {
    const route = generate("/docs.v1/").routes[0];
    expect(new RegExp(route.source).test(request)).toBe(false);
  });

  it("keeps static-only output free of compute references", () => {
    const manifest = generate("/app/", undefined, false);
    expect(manifest.routes[0].target.kind).toBe("rewrite");
    expect(manifest.routes[0].fallback).toEqual({ kind: "static" });
    expect(manifest.compute).toEqual({});
  });
});
