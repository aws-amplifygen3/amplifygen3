import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import amplifyImageService from "../src/image-service.js";
import { amplifyAdapter } from "../src/integration.js";
import { extractImageSettings } from "../src/image-settings.js";
import {
  AMPLIFY_IMAGE_SERVICE_ENTRYPOINT,
  decideImageServiceAdaptation,
  amplifyImageServicePatch,
  amplifyServesImages,
} from "../src/image-service-setup.js";

/**
 * The contract these tests pin is the query shape the Amplify image optimizer parses:
 *
 *   - `url` is REQUIRED
 *   - `w` or `width` is REQUIRED
 *   - `h`/`height` and `q`/`quality` are accepted in either spelling
 *   - the output format is read from `format`; `f` is never read
 *
 * Astro's built-in service emits `href` and `f`, which is why an app that
 * configures nothing deploys green and then fails every image request.
 */

const LOCAL_IMAGE = {
  src: "/_astro/photo.abc123.png",
  width: 1600,
  height: 900,
  format: "png" as const,
};

function imageConfig(overrides: Record<string, any> = {}) {
  return {
    endpoint: { route: "/_image" },
    domains: ["images.example.com"],
    remotePatterns: [{ protocol: "https", hostname: "**.cdn.example.com" }],
    service: {
      entrypoint: AMPLIFY_IMAGE_SERVICE_ENTRYPOINT,
      config: { sizes: [640, 750, 828, 960, 1080, 1280] },
    },
    ...overrides,
  } as any;
}

function query(url: string): URLSearchParams {
  return new URLSearchParams(url.slice(url.indexOf("?") + 1));
}

describe("amplify image service — getURL", () => {
  it("emits `url` and `w`, the two params the optimizer requires", async () => {
    const url = await amplifyImageService.getURL(
      { src: LOCAL_IMAGE, width: 640 } as any,
      imageConfig(),
    );

    expect(url.startsWith("/_image?")).toBe(true);
    const params = query(url);
    expect(params.get("url")).toBe("/_astro/photo.abc123.png");
    expect(params.get("w")).toBe("640");
    // Astro's own spellings must not survive: `href` is not read by the
    // optimizer at all, so its presence would mean the request still fails.
    expect(params.has("href")).toBe(false);
  });

  it("sends the output format as `format`, not `f`", async () => {
    const url = await amplifyImageService.getURL(
      { src: LOCAL_IMAGE, width: 640, format: "webp" } as any,
      imageConfig(),
    );

    const params = query(url);
    expect(params.get("format")).toBe("webp");
    expect(params.has("f")).toBe(false);
  });

  it("spells jpg the way sharp and the optimizer do", async () => {
    const url = await amplifyImageService.getURL(
      { src: LOCAL_IMAGE, width: 640, format: "jpg" } as any,
      imageConfig(),
    );

    expect(query(url).get("format")).toBe("jpeg");
  });

  it("passes height, quality, fit, position and background through", async () => {
    const url = await amplifyImageService.getURL(
      {
        src: LOCAL_IMAGE,
        width: 640,
        height: 360,
        quality: 80,
        fit: "cover",
        position: "center",
        background: "#ffffff",
      } as any,
      imageConfig(),
    );

    const params = query(url);
    expect(params.get("h")).toBe("360");
    expect(params.get("q")).toBe("80");
    expect(params.get("fit")).toBe("cover");
    expect(params.get("position")).toBe("center");
    expect(params.get("background")).toBe("#ffffff");
  });

  it("optimizes a remote image the app allows", async () => {
    const url = await amplifyImageService.getURL(
      { src: "https://images.example.com/a.png", width: 640 } as any,
      imageConfig(),
    );

    expect(query(url).get("url")).toBe("https://images.example.com/a.png");
  });

  it("leaves a remote image the app does not allow untouched", async () => {
    // Astro renders these unoptimized, and the optimizer would refuse the host
    // anyway, so routing it through /_image would only turn an image into a 500.
    const src = "https://not-allowed.example.net/a.png";

    const url = await amplifyImageService.getURL(
      { src, width: 640 } as any,
      imageConfig(),
    );

    expect(url).toBe(src);
  });

  it("serves unoptimized rather than emit a URL with no width", async () => {
    // The optimizer rejects a request without a width. Astro resolves one from
    // ESM metadata and requires it for remote images, so this is close to
    // unreachable — but a guaranteed-failing URL is worse than an unoptimized
    // image.
    const url = await amplifyImageService.getURL(
      { src: LOCAL_IMAGE } as any,
      imageConfig(),
    );

    expect(url).toBe("/_astro/photo.abc123.png");
  });

  it("prefixes the site base so the manifest's image route matches", async () => {
    // The base-prefixed route the adapter emits is `^/docs/_image$`, so a URL
    // without the base would fall through to the catch-all instead.
    const url = await amplifyImageService.getURL(
      { src: LOCAL_IMAGE, width: 640 } as any,
      imageConfig({
        service: {
          entrypoint: AMPLIFY_IMAGE_SERVICE_ENTRYPOINT,
          config: { base: "/docs", sizes: [640] },
        },
      }),
    );

    expect(url.startsWith("/docs/_image?")).toBe(true);
  });

  it("honours a custom endpoint route", async () => {
    const url = await amplifyImageService.getURL(
      { src: LOCAL_IMAGE, width: 640 } as any,
      imageConfig({ endpoint: { route: "/_custom_image" } }),
    );

    expect(url.startsWith("/_custom_image?")).toBe(true);
  });

  it("forwards content-layer asset query params", async () => {
    const url = await amplifyImageService.getURL(
      { src: LOCAL_IMAGE, width: 640 } as any,
      imageConfig({ assetQueryParams: new URLSearchParams({ origin: "cms" }) }),
    );

    expect(query(url).get("origin")).toBe("cms");
    expect(query(url).get("url")).toBe("/_astro/photo.abc123.png");
  });
});

describe("amplify image service — width snapping", () => {
  it("rounds an off-list width up to the nearest allowed width", async () => {
    // `<Image width={400} />` asks Astro for 400, which the optimizer rejects
    // outright: verified on a real deployment as
    // `width 400 is not a valid size for this image`.
    const url = await amplifyImageService.getURL(
      { src: LOCAL_IMAGE, width: 400 } as any,
      imageConfig(),
    );

    expect(query(url).get("w")).toBe("640");
  });

  it("scales height by the same factor, preserving aspect ratio", async () => {
    const url = await amplifyImageService.getURL(
      { src: LOCAL_IMAGE, width: 400, height: 300 } as any,
      imageConfig(),
    );

    const params = query(url);
    expect(params.get("w")).toBe("640");
    // 300 * 640/400 = 480, not a squashed 300.
    expect(params.get("h")).toBe("480");
  });

  it("leaves an allowed width and its height untouched", async () => {
    const url = await amplifyImageService.getURL(
      { src: LOCAL_IMAGE, width: 960, height: 540 } as any,
      imageConfig(),
    );

    const params = query(url);
    expect(params.get("w")).toBe("960");
    expect(params.get("h")).toBe("540");
  });

  it("clamps a width above every allowed size to the largest", async () => {
    const url = await amplifyImageService.getURL(
      { src: LOCAL_IMAGE, width: 9000 } as any,
      imageConfig(),
    );

    expect(query(url).get("w")).toBe("1280");
  });

  it("passes the width through when no allowlist was threaded", async () => {
    // Defensive: an old service config without `sizes` must not start emitting
    // a snapped width derived from an empty list.
    const url = await amplifyImageService.getURL(
      { src: LOCAL_IMAGE, width: 400 } as any,
      imageConfig({
        service: { entrypoint: AMPLIFY_IMAGE_SERVICE_ENTRYPOINT, config: {} },
      }),
    );

    expect(query(url).get("w")).toBe("400");
  });
});

describe("amplify image service — parseURL", () => {
  it("round-trips what getURL wrote, so astro dev still serves /_image", async () => {
    const url = await amplifyImageService.getURL(
      {
        src: LOCAL_IMAGE,
        width: 640,
        height: 360,
        quality: 80,
        format: "webp",
        fit: "cover",
      } as any,
      imageConfig(),
    );

    const parsed = await amplifyImageService.parseURL(
      new URL(`https://app.example.com${url}`),
      imageConfig(),
    );

    expect(parsed).toMatchObject({
      src: "/_astro/photo.abc123.png",
      width: 640,
      height: 360,
      format: "webp",
      quality: "80",
      fit: "cover",
    });
  });

  it("declines a request with no `url`", async () => {
    // Includes Astro's own `href` shape: nothing in this bundle produces it, so
    // treating it as parseable would mask a stale client.
    const parsed = await amplifyImageService.parseURL(
      new URL("https://app.example.com/_image?href=/a.png&w=640"),
      imageConfig(),
    );

    expect(parsed).toBeUndefined();
  });
});

describe("decideImageServiceAdaptation", () => {
  it("adapts an app that configures nothing", () => {
    const decision = decideImageServiceAdaptation({
      image: { service: { entrypoint: "astro/assets/services/sharp" } },
    });

    expect(decision.adapt).toBe(true);
  });

  it("leaves a custom service alone", () => {
    const decision = decideImageServiceAdaptation({
      image: { service: { entrypoint: "my-app/my-image-service" } },
    });

    expect(decision.adapt).toBe(false);
    expect(decision.adapt === false && decision.reason).toContain(
      "my-app/my-image-service",
    );
  });

  it("leaves an explicit opt-out alone", () => {
    for (const entrypoint of [
      "astro/assets/services/noop",
      "astro/assets/services/passthrough",
    ]) {
      const decision = decideImageServiceAdaptation({
        image: { service: { entrypoint } },
      });
      expect(decision.adapt).toBe(false);
    }
  });

  it("leaves a custom image endpoint alone", () => {
    // Their endpoint owns the route Amplify would otherwise send to the optimizer.
    const decision = decideImageServiceAdaptation({
      image: {
        service: { entrypoint: "astro/assets/services/sharp" },
        endpoint: { entrypoint: "./src/my-endpoint.ts" },
      },
    });

    expect(decision.adapt).toBe(false);
    expect(decision.adapt === false && decision.reason).toContain(
      "./src/my-endpoint.ts",
    );
  });

  it("re-applies over its own entrypoint rather than skipping", () => {
    // The patch is what supplies the service's runtime config (base + width
    // allowlist), so treating "already ours" as "nothing to do" starved apps that
    // set the entrypoint by hand: base fell back to "/" and the allowlist to
    // empty, breaking based URLs and width snapping. Re-applying is idempotent.
    const decision = decideImageServiceAdaptation({
      image: { service: { entrypoint: AMPLIFY_IMAGE_SERVICE_ENTRYPOINT } },
    });

    expect(decision.adapt).toBe(true);
  });
});

describe("amplifyAdapter() — astro:config:setup wiring", () => {
  function runSetup(config: any) {
    const integration = amplifyAdapter();
    const hook = integration.hooks["astro:config:setup"] as Function;
    const updateConfig = vi.fn();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      hook({ config, updateConfig, command: "build" });
    } finally {
      log.mockRestore();
    }
    return updateConfig;
  }

  it("registers the Amplify service for an app that configures nothing", () => {
    const updateConfig = runSetup({
      base: "/",
      image: {
        service: { entrypoint: "astro/assets/services/sharp", config: {} },
      },
    });

    expect(updateConfig).toHaveBeenCalledTimes(1);
    expect(updateConfig.mock.calls[0][0].image.service.entrypoint).toBe(
      AMPLIFY_IMAGE_SERVICE_ENTRYPOINT,
    );
  });

  it("touches nothing when the app configured its own service", () => {
    const updateConfig = runSetup({
      base: "/",
      image: { service: { entrypoint: "my-app/service", config: {} } },
    });

    expect(updateConfig).not.toHaveBeenCalled();
  });
});

describe("amplifyImageServicePatch", () => {
  it("keeps the app's sharp options and threads the base through", () => {
    const patch = amplifyImageServicePatch({
      base: "/docs",
      image: {
        service: {
          entrypoint: "astro/assets/services/sharp",
          config: { limitInputPixels: 1000 },
        },
      },
    });

    expect(patch.image.service.entrypoint).toBe(
      AMPLIFY_IMAGE_SERVICE_ENTRYPOINT,
    );
    expect(patch.image.service.config).toMatchObject({
      limitInputPixels: 1000,
      base: "/docs",
    });
    // The allowlist the optimizer enforces rides along, so the URL generator and
    // the manifest cannot disagree about which widths are servable.
    expect(patch.image.service.config.sizes).toContain(960);
  });

  it("normalizes an absent or relative base to root", () => {
    expect(amplifyImageServicePatch({}).image.service.config.base).toBe("/");
    expect(
      amplifyImageServicePatch({ base: "docs" }).image.service.config.base,
    ).toBe("/");
  });
});

/**
 * Astro's resolution lists, read from the installed package by PATH.
 *
 * `astro/dist/assets/layout.js` is not in Astro's exports map, so it cannot be
 * imported by specifier — Vite rejects it. A file URL sidesteps the map, which is
 * the point: this is deliberately reaching at Astro's internals to keep the copy
 * in image-settings.ts honest.
 */
async function astroResolutions(): Promise<{
  DEFAULT_RESOLUTIONS: number[];
  LIMITED_RESOLUTIONS: number[];
}> {
  let dir = path.resolve(__dirname);
  for (;;) {
    const candidate = path.join(
      dir,
      "node_modules",
      "astro",
      "dist",
      "assets",
      "layout.js",
    );
    if (fs.existsSync(candidate)) {
      return await import(pathToFileURL(candidate).href);
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      throw new Error(
        "astro/dist/assets/layout.js not found. If Astro moved its resolution " +
          "lists, update this test AND the copy in image-settings.ts together.",
      );
    }
    dir = parent;
  }
}

describe("Astro breakpoint drift", () => {
  it("matches DEFAULT_RESOLUTIONS in the installed Astro", async () => {
    // The optimizer enforces `imageSettings.sizes` exactly, so if an Astro
    // upgrade adds or moves a resolution, every srcset entry at the new width
    // starts returning 400. Astro exposes no public specifier for this list, so
    // image-settings.ts carries a copy — this reads the real one to keep the copy
    // honest, and fails loudly instead of silently drifting.
    const { DEFAULT_RESOLUTIONS } = await astroResolutions();
    const settings = extractImageSettings({
      image: { service: { entrypoint: "astro/assets/services/sharp" } },
    });

    expect(settings!.sizes).toEqual(
      [...DEFAULT_RESOLUTIONS].sort((a, b) => a - b),
    );
  });

  it("covers every width Astro's limited resolution set can request", async () => {
    const { LIMITED_RESOLUTIONS } = await astroResolutions();
    const settings = extractImageSettings({
      image: { service: { entrypoint: "astro/assets/services/sharp" } },
    });

    for (const width of LIMITED_RESOLUTIONS) {
      expect(settings!.sizes, `width ${width}`).toContain(width);
    }
  });
});

describe("image service entrypoint resolution", () => {
  it("is a module path, not a bare specifier tied to a package name", async () => {
    // A literal `<package-name>/image-service` specifier only resolves where the
    // package is installed under that exact name, so Astro could fail to
    // resolve the service at build time. Same reasoning as SERVER_ENTRYPOINT in
    // integration.ts.
    expect(path.isAbsolute(AMPLIFY_IMAGE_SERVICE_ENTRYPOINT)).toBe(true);
    expect(AMPLIFY_IMAGE_SERVICE_ENTRYPOINT).toMatch(/image-service\.(js|ts)$/);
    expect(AMPLIFY_IMAGE_SERVICE_ENTRYPOINT).not.toContain("@aws-amplifygen3/");
  });

  it("recognises the service by package specifier or module path", () => {
    // An app may point image.service.entrypoint at the published package by
    // hand. Treating that as a custom service made the manifest omit the
    // optimizer route; skipping the patch for it starved the running service of
    // the config it reads.
    for (const entrypoint of [
      "@aws-amplifygen3/adapter-astro/image-service",
      AMPLIFY_IMAGE_SERVICE_ENTRYPOINT,
    ]) {
      const config = { base: "/docs", image: { service: { entrypoint } } };

      expect(amplifyServesImages(config), entrypoint).toBe(true);
      expect(decideImageServiceAdaptation(config).adapt, entrypoint).toBe(true);

      // The patch is the only channel that reaches the runtime service.
      const patch = amplifyImageServicePatch(config);
      expect(patch.image.service.config.base, entrypoint).toBe("/docs");
      expect(patch.image.service.config.sizes, entrypoint).toContain(640);
    }
  });

  it("overrides a hand-set sizes list, which the manifest must agree with", () => {
    // `imageSettings.sizes` is the other half of this contract; a service snapping
    // onto a different list would emit widths the optimizer rejects.
    const patch = amplifyImageServicePatch({
      image: {
        service: {
          entrypoint: AMPLIFY_IMAGE_SERVICE_ENTRYPOINT,
          config: { sizes: [1, 2, 3] },
        },
        breakpoints: [320, 640],
      },
    });

    expect(patch.image.service.config.sizes).toEqual([320, 640]);
  });

  it("never claims the endpoint when the app ships its own handler", () => {
    // The app's endpoint module owns that route whatever service generates the
    // URLs. Missing this pointed an imageOptimization route at the app's own
    // endpoint path and dropped its compute route, so every request reached the
    // optimizer instead of the handler.
    for (const entrypoint of [
      AMPLIFY_IMAGE_SERVICE_ENTRYPOINT,
      "@aws-amplifygen3/adapter-astro/image-service",
      "astro/assets/services/sharp",
    ]) {
      const config = {
        image: {
          service: { entrypoint },
          endpoint: { entrypoint: "./src/my-endpoint.ts" },
        },
      };

      expect(amplifyServesImages(config), entrypoint).toBe(false);
      const decision = decideImageServiceAdaptation(config);
      expect(decision.adapt, entrypoint).toBe(false);
      expect(decision.adapt === false && decision.reason).toContain(
        "./src/my-endpoint.ts",
      );
    }
  });

  it("still treats an unrelated service as custom", () => {
    const config = { image: { service: { entrypoint: "my-app/service" } } };

    expect(amplifyServesImages(config)).toBe(false);
    expect(decideImageServiceAdaptation(config).adapt).toBe(false);
  });
});

describe("app-owned image endpoints are real runtime routes", () => {
  /**
   * The optimizer only owns the image endpoint when the Amplify service generates the
   * URLs. An app that kept its own service or endpoint owns that route, so it must
   * count as on-demand — discounting it unconditionally left an `output: "static"`
   * app with a custom image endpoint with NO compute at all, and every generated
   * image URL 404'd at runtime.
   */
  it("reports the optimizer as owner only for the Amplify service", () => {
    const amplifyOwned = {
      image: { service: { entrypoint: AMPLIFY_IMAGE_SERVICE_ENTRYPOINT } },
    };
    const customService = {
      image: { service: { entrypoint: "my-app/service" } },
    };
    const customEndpoint = {
      image: {
        service: { entrypoint: AMPLIFY_IMAGE_SERVICE_ENTRYPOINT },
        endpoint: { entrypoint: "./src/my-endpoint.ts" },
      },
    };

    expect(amplifyServesImages(amplifyOwned)).toBe(true);
    expect(amplifyServesImages(customService)).toBe(false);
    expect(amplifyServesImages(customEndpoint)).toBe(false);
  });
});
