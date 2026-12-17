import { describe, it, expect } from "vitest";
import { ManifestGenerator } from "../src/manifest-generator.js";
import { NitroBuildInfoExtractor } from "../src/nitro-build-info-extractor.js";

function createNitro(
  options: Record<string, unknown>,
  nitroFields: Record<string, unknown> = {},
) {
  return {
    ...nitroFields,
    options: {
      output: {
        dir: "/app/.output",
        publicDir: "/app/.output/public",
        serverDir: "/app/.output/server-does-not-exist",
      },
      baseURL: "/",
      preset: "node-server",
      routeRules: {},
      publicAssets: [],
      prerender: { routes: [] },
      framework: { name: "nuxt", version: "3.14.0" },
      ...options,
    },
  } as unknown as ConstructorParameters<typeof NitroBuildInfoExtractor>[0];
}

describe("NitroBuildInfoExtractor image optimization detection", () => {
  it("detects the amplify provider marker and builds config from it", async () => {
    const extractor = new NitroBuildInfoExtractor(
      createNitro({
        amplify: {
          image: {
            provider: "amplify",
            baseURL: "/_ipx",
            sizes: [640, 768, 1024],
            formats: ["webp", "avif"],
            domains: ["cdn.example.com"],
            remotePatterns: [
              { protocol: "https", hostname: "cdn.example.com" },
            ],
          },
        },
      }),
    );

    const info = await extractor.extract();

    expect(info.hasIPXImageOptimization).toBe(true);
    expect(info.imageConfig).toEqual({
      provider: "amplify",
      baseURL: "/_ipx",
      sizes: [640, 768, 1024],
      formats: ["webp", "avif"],
      domains: ["cdn.example.com"],
      remotePatterns: [{ protocol: "https", hostname: "cdn.example.com" }],
    });
  });

  it("falls back to stock @nuxt/image detection via nitro modules", async () => {
    const extractor = new NitroBuildInfoExtractor(
      createNitro({ modules: ["@nuxt/image"] }),
    );

    const info = await extractor.extract();

    expect(info.hasIPXImageOptimization).toBe(true);
    expect(info.imageConfig?.provider).toBe("ipx");
  });

  it("falls back to stock detection via an _ipx route rule", async () => {
    const extractor = new NitroBuildInfoExtractor(
      createNitro({ routeRules: { "/_ipx/**": { headers: {} } } }),
    );

    const info = await extractor.extract();

    expect(info.hasIPXImageOptimization).toBe(true);
  });

  it("reports no image optimization when nothing is detected", async () => {
    const extractor = new NitroBuildInfoExtractor(createNitro({}));

    const info = await extractor.extract();

    expect(info.hasIPXImageOptimization).toBe(false);
    expect(info.imageConfig).toBeUndefined();
  });
});

describe("NitroBuildInfoExtractor prerendered paths", () => {
  it("lists configured routes and every file the prerenderer wrote", async () => {
    const extractor = new NitroBuildInfoExtractor(
      createNitro(
        { prerender: { routes: ["/about"] } },
        {
          _prerenderedRoutes: [
            { route: "/", fileName: "/index.html" },
            { route: "/news", fileName: "/news/index.html" },
            { route: "/news/_payload.json", fileName: "/news/_payload.json" },
            { route: "/about", fileName: "/about/index.html" },
          ],
        },
      ),
    );

    const info = await extractor.extract();

    expect(info.prerenderedPaths).toEqual([
      "/",
      "/about",
      "/news",
      "/news/_payload.json",
    ]);
    // The page list keeps its contract: configured routes only.
    expect(info.prerenderedPages).toEqual([
      { routePath: "/about", htmlPath: "about/index.html" },
    ]);
  });

  it("leaves out routes the prerenderer skipped or failed on", async () => {
    const extractor = new NitroBuildInfoExtractor(
      createNitro(
        {},
        {
          _prerenderedRoutes: [
            { route: "/ok", fileName: "/ok/index.html" },
            { route: "/skipped", skip: true },
            { route: "/broken", error: new Error("render failed") },
            { route: "" },
          ],
        },
      ),
    );

    const info = await extractor.extract();

    expect(info.prerenderedPaths).toEqual(["/ok"]);
  });

  it("strips the app base from crawled routes so all paths share one form", async () => {
    const extractor = new NitroBuildInfoExtractor(
      createNitro(
        { baseURL: "/app/", prerender: { routes: ["/about"] } },
        {
          _prerenderedRoutes: [
            { route: "/app", fileName: "/index.html" },
            { route: "/app/news", fileName: "/news/index.html" },
            { route: "/about", fileName: "/about/index.html" },
          ],
        },
      ),
    );

    const info = await extractor.extract();

    expect(info.prerenderedPaths).toEqual(["/", "/about", "/news"]);
  });

  it("is empty when nothing was prerendered", async () => {
    const info = await new NitroBuildInfoExtractor(createNitro({})).extract();
    expect(info.prerenderedPaths).toEqual([]);
  });
});

describe("configured prerender route decoding", () => {
  it.each([
    ["/blog/100%-real", "/blog/100%-real"],
    ["/blog/%GG", "/blog/%GG"],
    ["/blog/%E0%A4%A", "/blog/%E0%A4%A"],
    ["/blog/caf%C3%A9%", "/blog/caf%C3%A9%"],
    ["/blog/caf%C3%A9", "/blog/café"],
    ["/blog/100%25-real", "/blog/100%-real"],
    ["/blog/%255Btag%255D", "/blog/%5Btag%5D"],
    ["/blog/a%2Fb", "/blog/a%2Fb"],
  ])("preserves a usable route for %s", async (configured, expected) => {
    const info = await new NitroBuildInfoExtractor(
      createNitro({
        prerender: { routes: [configured] },
      }),
    ).extract();
    expect(info.prerenderedPages).toEqual([
      { routePath: expected, htmlPath: `${expected.slice(1)}/index.html` },
    ]);
    expect(info.prerenderedPaths).toEqual([expected]);
    const manifest = new ManifestGenerator(info).generate();
    const route = manifest.routes.find((route) =>
      new RegExp(route.source).test(expected),
    );
    expect(route?.target.kind).toBe("static");
  });
});
