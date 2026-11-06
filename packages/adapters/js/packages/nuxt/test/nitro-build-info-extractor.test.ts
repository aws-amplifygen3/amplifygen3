import { describe, it, expect } from "vitest";
import { NitroBuildInfoExtractor } from "../src/nitro-build-info-extractor.js";

function createNitro(options: Record<string, unknown>) {
  return {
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
