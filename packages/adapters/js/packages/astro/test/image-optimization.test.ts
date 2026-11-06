import { describe, it, expect } from "vitest";
import { generateManifest } from "../src/manifest-generator";
import type { ImageSettings } from "@aws-amplifygen3/deployment-manifest";

/**
 * Tests for image optimization support in the Astro adapter.
 *
 * Uses the image-optimization-app fixture as the reference for what a
 * customer project with image optimization looks like:
 * - / (SSR page using <Image> component with local + remote images)
 * - /gallery (SSR page referencing remote images via /_image endpoint)
 *
 * The adapter should:
 * 1. Generate a /_image route with kind: "imageOptimization"
 * 2. Include imageSettings in the deployment manifest
 * 3. Respect basePath for the image route
 * 4. Skip image optimization when no image config is present
 * 5. Skip image optimization for static-only builds (no SSR)
 */
describe("Image optimization — manifest generation", () => {
  function createImageOptRoutes() {
    return [
      {
        pathname: "/",
        patternRegex: /^\/$/,
        isPrerendered: false,
        type: "page",
      },
      {
        pathname: "/gallery",
        patternRegex: /^\/gallery$/,
        isPrerendered: false,
        type: "page",
      },
    ];
  }

  const imageSettings: ImageSettings = {
    sizes: [640, 750, 828, 1080, 1200, 1920, 2048, 3840],
    domains: ["images.example.com"],
    remotePatterns: [
      {
        protocol: "https",
        hostname: "**.cdn.example.com",
      },
    ],
    formats: ["image/webp"],
    minimumCacheTTL: 60,
    dangerouslyAllowSVG: false,
  };

  it("generates imageOptimization route at /_image", () => {
    const manifest = generateManifest({
      routes: createImageOptRoutes(),
      pages: [],
      computeName: "default",
      basePath: "",
      trailingSlash: "ignore",
      hasSSR: true,
      imageSettings,
    });

    const imageRoute = manifest.routes.find(
      (r) => r.target.kind === "imageOptimization",
    );
    expect(imageRoute).toBeDefined();
    expect(imageRoute!.source).toBe("^/_image(?:\\/)?$");
    expect(imageRoute!.target.kind).toBe("imageOptimization");
    expect(imageRoute!.fallback!.kind).toBe("compute");
    expect(imageRoute!.fallback!.computeName).toBe("default");
  });

  it("includes imageSettings in the deployment manifest", () => {
    const manifest = generateManifest({
      routes: createImageOptRoutes(),
      pages: [],
      computeName: "default",
      basePath: "",
      trailingSlash: "ignore",
      hasSSR: true,
      imageSettings,
    });

    expect(manifest.imageSettings).toBeDefined();
    expect(manifest.imageSettings!.sizes).toEqual([
      640, 750, 828, 1080, 1200, 1920, 2048, 3840,
    ]);
    expect(manifest.imageSettings!.domains).toEqual(["images.example.com"]);
    expect(manifest.imageSettings!.remotePatterns).toEqual([
      { protocol: "https", hostname: "**.cdn.example.com" },
    ]);
    expect(manifest.imageSettings!.formats).toEqual(["image/webp"]);
    expect(manifest.imageSettings!.minimumCacheTTL).toBe(60);
    expect(manifest.imageSettings!.dangerouslyAllowSVG).toBe(false);
  });

  it("places imageOptimization route after /_astro assets and before SSR routes", () => {
    const manifest = generateManifest({
      routes: createImageOptRoutes(),
      pages: [],
      computeName: "default",
      basePath: "",
      trailingSlash: "ignore",
      hasSSR: true,
      imageSettings,
    });

    const astroIdx = manifest.routes.findIndex((r) =>
      r.source.includes("_astro"),
    );
    const imageIdx = manifest.routes.findIndex(
      (r) => r.target.kind === "imageOptimization",
    );
    const firstComputeIdx = manifest.routes.findIndex(
      (r) => r.target.kind === "compute",
    );

    expect(astroIdx).toBe(0);
    expect(imageIdx).toBe(1);
    expect(firstComputeIdx).toBeGreaterThan(imageIdx);
  });

  it("prepends basePath to the /_image route", () => {
    const manifest = generateManifest({
      routes: createImageOptRoutes(),
      pages: [],
      computeName: "default",
      basePath: "/myapp",
      trailingSlash: "ignore",
      hasSSR: true,
      imageSettings,
    });

    const imageRoute = manifest.routes.find(
      (r) => r.target.kind === "imageOptimization",
    );
    expect(imageRoute).toBeDefined();
    expect(imageRoute!.source).toBe("^/myapp/_image(?:\\/)?$");
  });

  it("does not generate imageOptimization route when imageSettings is undefined", () => {
    const manifest = generateManifest({
      routes: createImageOptRoutes(),
      pages: [],
      computeName: "default",
      basePath: "",
      trailingSlash: "ignore",
      hasSSR: true,
      // no imageSettings
    });

    const imageRoute = manifest.routes.find(
      (r) => r.target.kind === "imageOptimization",
    );
    expect(imageRoute).toBeUndefined();
    expect(manifest.imageSettings).toBeUndefined();
  });

  it("does not generate imageOptimization route for static-only builds", () => {
    const manifest = generateManifest({
      routes: [
        {
          pathname: "/",
          patternRegex: /^\/$/,
          isPrerendered: true,
          type: "page",
        },
      ],
      pages: [{ pathname: "/" }],
      computeName: "default",
      basePath: "",
      trailingSlash: "ignore",
      hasSSR: false,
      imageSettings,
    });

    const imageRoute = manifest.routes.find(
      (r) => r.target.kind === "imageOptimization",
    );
    expect(imageRoute).toBeUndefined();
  });

  it("uses custom computeName for image route fallback", () => {
    const manifest = generateManifest({
      routes: createImageOptRoutes(),
      pages: [],
      computeName: "ssr-handler",
      basePath: "",
      trailingSlash: "ignore",
      hasSSR: true,
      imageSettings,
    });

    const imageRoute = manifest.routes.find(
      (r) => r.target.kind === "imageOptimization",
    );
    expect(imageRoute!.fallback!.computeName).toBe("ssr-handler");
  });

  it("preserves all imageSettings fields in manifest output", () => {
    const customSettings: ImageSettings = {
      sizes: [320, 640, 1280],
      domains: ["cdn.example.com", "media.example.com"],
      remotePatterns: [
        {
          protocol: "https",
          hostname: "*.cdn.example.com",
          pathname: "/img/*",
        },
        { hostname: "media.example.com", port: "8080" },
      ],
      formats: ["image/webp", "image/avif"],
      minimumCacheTTL: 300,
      dangerouslyAllowSVG: true,
    };

    const manifest = generateManifest({
      routes: createImageOptRoutes(),
      pages: [],
      computeName: "default",
      basePath: "",
      trailingSlash: "ignore",
      hasSSR: true,
      imageSettings: customSettings,
    });

    expect(manifest.imageSettings).toEqual(customSettings);
  });

  it("generates valid manifest structure with image optimization", () => {
    const manifest = generateManifest({
      routes: createImageOptRoutes(),
      pages: [],
      computeName: "default",
      basePath: "",
      trailingSlash: "ignore",
      hasSSR: true,
      imageSettings,
    });

    // Verify overall manifest structure
    expect(manifest.version).toBe(1);
    expect(manifest.staticAssets).toBe("static");
    expect(manifest.compute).toHaveProperty("default");
    expect(manifest.imageSettings).toBeDefined();

    // Verify route ordering: _astro, _image, SSR routes, catch-all
    expect(manifest.routes[0].source).toContain("_astro");
    expect(manifest.routes[1].target.kind).toBe("imageOptimization");
    expect(manifest.routes[manifest.routes.length - 1].source).toBe("^/.*$");
  });
});
