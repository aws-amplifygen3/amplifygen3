import { describe, it, expect } from "vitest";
import { ManifestGenerator } from "../src/adapter/manifest_generator";
import type { AstroBuildOutput } from "../src/types/astro_types";
import type { ImageSettings } from "@aws-amplifygen3/deployment-manifest";

/**
 * Who answers Astro's image endpoint.
 *
 * Astro mounts `/_image` as an SSR route, so before this was handled the built
 * manifest carried BOTH `^/_image$` -> imageOptimization and
 * `^/_image(?:\/)?$` -> compute. Only route order kept images on the optimizer,
 * and `/_image/` reached the compute instead. The endpoint has exactly one owner:
 * the optimizer when the Amplify image service generates image URLs (signalled by
 * `imageSettings` being present), the compute when the app kept its own service.
 */

const imageSettings: ImageSettings = {
  sizes: [640, 1080],
  domains: [],
  remotePatterns: [],
  formats: ["image/webp"],
  minimumCacheTTL: 60,
  dangerouslyAllowSVG: false,
};

function buildOutput(
  buildMode: "hybrid" | "static" = "hybrid",
  endpointRoute = "/_image",
): AstroBuildOutput {
  return {
    buildMode,
    pages: {},
    // Astro injects its image endpoint into the SSR route set, exactly as it
    // appears in a real build's `entry.mjs` page map.
    ssrRoutes: {
      [endpointRoute]: {
        path: endpointRoute,
        isDynamic: false,
        entrypoint: "server/entry.mjs",
        type: "endpoint",
      },
      "/": {
        path: "/",
        isDynamic: false,
        entrypoint: "server/entry.mjs",
        type: "page",
      },
    } as AstroBuildOutput["ssrRoutes"],
    staticAssets: ["_astro/chunk.abc123.js"],
    clientScripts: [],
    astroVersion: "5.17.3",
  };
}

function routesFor(
  settings: ImageSettings | undefined,
  trailingSlash: "ignore" | "always" | "never" = "ignore",
  basePath = "",
) {
  const manifest = new ManifestGenerator("default").generate(
    buildOutput(),
    [],
    [],
    [],
    trailingSlash,
    false,
    basePath,
    settings,
  );
  return manifest.routes;
}

/**
 * The route that actually serves `path`. The router resolves first match wins, so
 * the catch-all at the end matches everything and only the first hit matters.
 */
function servingRoute(routes: any[], path = "/_image") {
  return routes.find((route) => new RegExp(route.source).test(path));
}

/** Routes written specifically for the image endpoint, catch-alls excluded. */
function imageSpecificRoutes(routes: any[]) {
  return routes.filter((route) => route.source.includes("_image"));
}

describe("image endpoint ownership", () => {
  it("gives the endpoint to the optimizer, with no compute route shadowing it", () => {
    const routes = routesFor(imageSettings);

    // Exactly one image-specific route, so ordering is not what saves us.
    expect(imageSpecificRoutes(routes)).toHaveLength(1);
    const serving = servingRoute(routes);
    expect(serving.target.kind).toBe("imageOptimization");
    // The compute fallback stays: it is what answers if the optimizer cannot.
    expect(serving.fallback).toEqual({
      kind: "compute",
      computeName: "default",
    });
  });

  it("routes the slashed spelling to the optimizer too", () => {
    // A redirect or a hand-written link can produce `/_image/`; it must not land
    // on the compute while `/_image` goes to the optimizer.
    expect(servingRoute(routesFor(imageSettings), "/_image/").target.kind).toBe(
      "imageOptimization",
    );
  });

  it("keeps the unslashed spelling matching under trailingSlash: always", () => {
    // The image service always emits `/_image?...`. Applying the app's
    // trailingSlash mode here would anchor the route on `\/$` and every image
    // request would miss it.
    for (const mode of ["always", "never", "ignore"] as const) {
      expect(
        servingRoute(routesFor(imageSettings, mode), "/_image").target.kind,
        `trailingSlash: ${mode}`,
      ).toBe("imageOptimization");
    }
  });

  it("leaves the endpoint to the compute when the app owns image handling", () => {
    // `imageSettings` absent means the Amplify image service was not registered, so
    // the app's own service answers `/_image` inside the compute. Removing that
    // route would 404 every image it serves.
    const routes = routesFor(undefined);

    expect(imageSpecificRoutes(routes)).toHaveLength(1);
    expect(servingRoute(routes).target).toEqual({
      kind: "compute",
      computeName: "default",
    });
  });

  it("prepends the base path to the optimizer route", () => {
    const routes = routesFor(imageSettings, "ignore", "/docs");

    expect(imageSpecificRoutes(routes)).toHaveLength(1);
    expect(servingRoute(routes, "/docs/_image").target.kind).toBe(
      "imageOptimization",
    );
  });
});

describe("custom image.endpoint.route", () => {
  function routesForEndpoint(route: string) {
    return new ManifestGenerator("default").generate(
      buildOutput("hybrid", route),
      [],
      [],
      [],
      "ignore",
      false,
      "",
      imageSettings,
      route,
    ).routes;
  }

  it("puts the optimizer on the route Astro actually mounts", () => {
    // The Amplify image service emits URLs for `imageConfig.endpoint.route`, so an
    // app that moves the endpoint must still reach the optimizer. Hardcoding
    // /_image sent those requests to the compute, which optimizes in-Lambda at
    // best and 500s at worst.
    const routes = routesForEndpoint("/_my_image");

    const serving = servingRoute(routes, "/_my_image");
    expect(serving.target.kind).toBe("imageOptimization");
    expect(servingRoute(routes, "/_my_image/").target.kind).toBe(
      "imageOptimization",
    );
  });

  it("does not leave a compute route shadowing the moved endpoint", () => {
    const routes = routesForEndpoint("/_my_image");

    // Only one route mentions the endpoint, and no /_image route is invented.
    expect(routes.filter((r) => r.source.includes("_my_image"))).toHaveLength(
      1,
    );
    expect(routes.filter((r) => /\^\/_image/.test(r.source))).toEqual([]);
  });
});

describe("regex-unsafe image endpoint routes", () => {
  function sourceFor(route: string): string {
    const routes = new ManifestGenerator("default").generate(
      buildOutput("hybrid", route),
      [],
      [],
      [],
      "ignore",
      false,
      "",
      imageSettings,
      route,
    ).routes;
    return routes.find((r) => r.target.kind === "imageOptimization")!.source;
  }

  it("escapes metacharacters instead of interpolating them raw", () => {
    // `/images/v2.0` as a raw pattern matches `/images/v2X0`, and `/img+opt`
    // either overmatches or is rejected by the regex engine outright.
    const dotted = sourceFor("/images/v2.0");
    expect(new RegExp(dotted).test("/images/v2.0")).toBe(true);
    expect(new RegExp(dotted).test("/images/v2X0")).toBe(false);

    const plus = sourceFor("/img+opt");
    expect(new RegExp(plus).test("/img+opt")).toBe(true);
    expect(new RegExp(plus).test("/imggggopt")).toBe(false);
  });

  it("produces a pattern the data-plane regex engine accepts", () => {
    // generate() runs validateRouteRegex, so an unescaped `(` would throw here.
    expect(() => sourceFor("/img(v2)")).not.toThrow();
    expect(new RegExp(sourceFor("/img(v2)")).test("/img(v2)")).toBe(true);
  });
});

describe("base path index route", () => {
  it("answers both /docs and /docs/", () => {
    // `^/$` prefixed with the base yields `^/docs/$`, leaving the bare base
    // matching nothing — the catch-all `^/docs/.*$` needs a character after the
    // slash — so `/docs` reached no route at all and 404'd on a real deployment.
    const manifest = new ManifestGenerator("default").generate(
      {
        ...buildOutput(),
        pages: {
          "/": {
            path: "/",
            isStatic: true,
            isDynamic: false,
            htmlPath: "index.html",
          },
        },
      },
      [],
      [],
      [],
      "ignore",
      false,
      "/docs",
      imageSettings,
    );

    const serving = (p: string) =>
      manifest.routes.find((r) => new RegExp(r.source).test(p));
    expect(serving("/docs")?.target.kind).toBe("static");
    expect(serving("/docs/")?.target.kind).toBe("static");
  });
});
