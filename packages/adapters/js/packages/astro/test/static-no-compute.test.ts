import { describe, it, expect } from "vitest";
import { ManifestGenerator } from "../src/adapter/manifest_generator";
import { validateHostingManifest } from "@aws-amplifygen3/deployment-manifest";
import type { AstroBuildOutput } from "../src/types/astro_types";
import type { ImageSettings } from "@aws-amplifygen3/deployment-manifest";

/**
 * `output: "static"` is the app declaring it ships no server, so the deployment
 * must not carry one.
 *
 * This used to be unreachable: the adapter sets
 * `adapterFeatures.buildOutput: "server"`, which makes Astro report every route as
 * non-prerendered, so the route-derived SSR signal was always true. A static app was
 * handed a compute and an imageOptimization route it can never request — confirmed on
 * a deployment before the fix.
 *
 * KNOWN LIMITATION, verified on a deployment: with no compute, an unmatched path
 * returns a generic 404 rather than the app's prerendered `404.html`, which is only
 * reachable at its literal path. Neither a static nor a rewrite fallback to it is
 * honoured, so there is no manifest-level way to serve a branded 404 without a
 * compute; the Next adapter's static export has the same gap.
 */

const imageSettings: ImageSettings = {
  sizes: [640, 1080],
  domains: [],
  remotePatterns: [],
  formats: ["image/webp"],
  minimumCacheTTL: 60,
  dangerouslyAllowSVG: false,
};

function staticBuild(): AstroBuildOutput {
  return {
    // The shape a real `output: "static"` build produces: Astro still emits the
    // SERVER layout because the adapter sets `buildOutput: "server"`, so
    // buildMode stays "hybrid" and only `staticOutput` says "no server". Getting
    // this wrong once already dropped every `public/` file from the deployment,
    // because the `dist/client/` copy is keyed on buildMode.
    buildMode: "hybrid",
    staticOutput: true,
    pages: {
      "/": {
        path: "/",
        isStatic: true,
        isDynamic: false,
        htmlPath: "index.html",
      },
    },
    // Astro injects its image endpoint even for a static build, and reports it
    // as an SSR route. It must not resurrect a compute.
    ssrRoutes: {
      "/_image": {
        path: "/_image",
        isDynamic: false,
        entrypoint: "server/entry.mjs",
        type: "endpoint",
      },
    } as AstroBuildOutput["ssrRoutes"],
    staticAssets: ["_astro/chunk.abc123.js"],
    clientScripts: [],
    astroVersion: "5.17.3",
  };
}

function generate(hasMiddleware = false) {
  return new ManifestGenerator("default").generate(
    staticBuild(),
    [{ sourcePath: "404.html", destFilename: "404.html", statusCode: 404 }],
    [],
    [],
    "ignore",
    hasMiddleware,
    "",
    imageSettings,
  );
}

describe("static output with on-demand routes keeps its compute", () => {
  // Astro 5 lets an otherwise-static app opt individual pages into on-demand
  // rendering with `export const prerender = false`. Gating the no-compute
  // decision on `output: "static"` alone dropped both the compute AND the route
  // for such a page, so it 404'd silently — caught on a real deployment.
  function mixedBuild(): AstroBuildOutput {
    return {
      ...staticBuild(),
      staticOutput: false,
      ssrRoutes: {
        "/live": {
          path: "/live",
          isDynamic: false,
          entrypoint: "server/entry.mjs",
          type: "page",
        },
      } as AstroBuildOutput["ssrRoutes"],
    };
  }

  it("declares a compute and routes the on-demand page to it", () => {
    const manifest = new ManifestGenerator("default").generate(
      mixedBuild(),
      [],
      [],
      [],
      "ignore",
      false,
      "",
      imageSettings,
    );

    expect(Object.keys(manifest.compute)).toEqual(["default"]);
    const live = manifest.routes.find((r) => /live/.test(r.source));
    expect(live?.target).toEqual({ kind: "compute", computeName: "default" });
  });
});

describe("layout flag is not proof that no server is needed", () => {
  // `buildMode` describes which dist layout Astro emitted; `staticOutput` describes
  // whether the app ships a server. An `output: "server"` app whose pages are all
  // prerendered but which HAS middleware arrives as buildMode "static" with
  // staticOutput false — OR-ing the two dropped its compute AND its middleware
  // section, so the middleware silently never ran.
  it("keeps compute and middleware for buildMode static + staticOutput false", () => {
    const manifest = new ManifestGenerator("default").generate(
      {
        ...staticBuild(),
        buildMode: "static",
        staticOutput: false,
        ssrRoutes: {} as AstroBuildOutput["ssrRoutes"],
      },
      [],
      [],
      [],
      "ignore",
      true, // hasMiddleware
      "",
      imageSettings,
    );

    expect(Object.keys(manifest.compute)).toContain("default");
    expect(manifest.compute["middleware"]).toBeDefined();
    expect(manifest.middleware).toBeDefined();
  });

  it("still honours buildMode for callers that set no staticOutput", () => {
    // The hook-data path and older tests describe the layout only.
    const layoutOnly = { ...staticBuild(), buildMode: "static" as const };
    delete (layoutOnly as { staticOutput?: boolean }).staticOutput;

    const manifest = new ManifestGenerator("default").generate(
      layoutOnly,
      [],
      [],
      [],
      "ignore",
      false,
      "",
      imageSettings,
    );

    expect(manifest.compute).toEqual({});
  });
});

describe("static output ships no compute", () => {
  it("keeps the server dist layout, so public/ files are still copied", () => {
    // buildMode drives the dist/client copy; only staticOutput may express
    // "no server".
    expect(staticBuild().buildMode).toBe("hybrid");
    expect(staticBuild().staticOutput).toBe(true);
  });

  it("declares no compute at all", () => {
    expect(generate().compute).toEqual({});
  });

  it("leaves no route pointing at a compute", () => {
    const manifest = generate();

    for (const route of manifest.routes) {
      expect(route.target?.kind, `target of ${route.source}`).not.toBe(
        "compute",
      );
      expect(route.fallback?.kind, `fallback of ${route.source}`).not.toBe(
        "compute",
      );
    }
  });

  it("emits no image optimization route, since nothing requests one", () => {
    // Every image in a static build is transformed at build time into an
    // `_astro/*` asset, so the endpoint would never be hit.
    const manifest = generate();

    expect(
      manifest.routes.filter((r) => r.target?.kind === "imageOptimization"),
    ).toEqual([]);
  });

  it("declares the middleware compute it names, and nothing else", () => {
    // A static app that opted into `middlewareMode: "edge"` wants request-time
    // interception on its prerendered pages: no server for the app, one compute for
    // middleware. What must never happen is a section naming a compute the manifest
    // does not declare — the reason this used to be dropped outright.
    const manifest = generate(true);

    expect(manifest.middleware).toBeDefined();
    expect(Object.keys(manifest.compute)).toEqual(["middleware"]);
    expect(manifest.middleware?.preCache?.computeName).toBe("middleware");
  });

  it("still ships no compute at all when middleware stays in the render", () => {
    // Classic mode, or no middleware: the static build is server-free.
    const manifest = generate();

    expect(manifest.middleware).toBeUndefined();
    expect(manifest.compute).toEqual({});
  });

  it("passes manifest validation, which rejects dangling compute references", () => {
    // The real guard: validateHostingManifest throws if any target, fallback or
    // middleware names a compute absent from `compute`.
    expect(() => validateHostingManifest(generate())).not.toThrow();
    expect(() => validateHostingManifest(generate(true))).not.toThrow();
  });
});
