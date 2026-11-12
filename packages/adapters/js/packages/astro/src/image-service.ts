import sharpService from "astro/assets/services/sharp";
import { isESMImportedImage, isRemoteAllowed } from "astro/assets/utils";
import type { ImageTransform, LocalImageService } from "astro";

/**
 * Astro's image service, re-shaped to the query contract the image optimizer speaks.
 *
 * Astro's built-in service builds `/_image?href=<src>&w=&h=&q=&f=...`, while the
 * optimizer requires `url` and `w`|`width` and reads the output format from `format`,
 * never `f`. So an app that configures nothing deploys green and then fails every
 * optimizer request. The mapping: `href` -> `url`, `f` -> `format`, `w`/`h`/`q` kept
 * (each also accepted as `width`/`height`/`quality`), `fit`/`position`/`background`
 * unchanged.
 *
 * It stays a LOCAL service — sharp's `transform` is kept — so prerendered pages are
 * still optimized at build time and `astro dev` keeps serving `/_image` itself.
 * Registering an external service instead would push every image, prerendered ones
 * included, through the optimizer at request time.
 */

/**
 * Astro spells one format differently from sharp and the optimizer, which both
 * use `jpeg`. Every other Astro format name (`avif`, `webp`, `png`, `gif`) is
 * already what the optimizer expects, so it is passed through untouched rather
 * than filtered against a list that would silently drop a format Astro adds
 * later.
 */
function toOptimizerFormat(format: string): string {
  return format === "jpg" ? "jpeg" : format;
}

/**
 * The site's base path, threaded through the service's own config by the integration
 * (see image-service-setup.ts).
 *
 * `baseService` reads `import.meta.env.BASE_URL`, which Vite inlines inside Astro's
 * own runtime. This module ships in a separate package that an SSR build
 * externalizes, so that reference would survive unreplaced and resolve to "/" —
 * emitting URLs the manifest's base-prefixed image route never matches.
 */
function serviceBase(imageConfig: unknown): string {
  const base = (
    imageConfig as { service?: { config?: { base?: unknown } } } | undefined
  )?.service?.config?.base;
  return typeof base === "string" ? base : "/";
}

function joinBase(base: string, route: string): string {
  let end = base.length;
  while (end > 0 && base[end - 1] === "/") end--;
  const trimmed = base.slice(0, end);
  return trimmed === "" ? route : `${trimmed}${route}`;
}

/** The width allowlist, threaded through service config by the integration. */
function serviceSizes(imageConfig: unknown): number[] {
  const sizes = (
    imageConfig as { service?: { config?: { sizes?: unknown } } } | undefined
  )?.service?.config?.sizes;
  return Array.isArray(sizes)
    ? sizes.filter((w): w is number => Number.isInteger(w) && w > 0)
    : [];
}

/**
 * Rounds a requested width up onto the allowlist the optimizer enforces.
 *
 * Astro does not constrain the widths it asks for: `constrained` and `fixed` layouts
 * request the author's literal `width` and its double, so `<Image width={400} />`
 * asks for 400 and 800, and the optimizer rejects any width outside its configured
 * sizes — a deployment returned exactly that. Next's loader snaps onto `deviceSizes`
 * for the same reason.
 *
 * Rounds UP, so the served image is never blurrier than asked for, and falls back to
 * the largest allowed width when the request exceeds every entry.
 */
function snapWidth(requested: number, allowed: readonly number[]): number {
  if (allowed.length === 0) return requested;
  for (const width of allowed) {
    if (width >= requested) return width;
  }
  return allowed[allowed.length - 1];
}

/**
 * Resolves the `src` an optimizer request should carry, or `undefined` when the
 * image must not be routed through the optimizer at all.
 *
 * Mirrors `baseService.getURL`: an ESM-imported image contributes its emitted
 * path, a remote image contributes its URL only when the app's `domains` /
 * `remotePatterns` allow it, and a disallowed remote image is left alone — Astro
 * renders it unoptimized, and the optimizer would refuse it anyway.
 */
function resolveOptimizerSrc(
  src: ImageTransform["src"],
  imageConfig: Parameters<NonNullable<LocalImageService["getURL"]>>[1],
): string | undefined {
  if (isESMImportedImage(src)) return src.src;
  return isRemoteAllowed(src, imageConfig) ? src : undefined;
}

const amplifyImageService: LocalImageService = {
  ...sharpService,

  getURL(options, imageConfig) {
    const src = resolveOptimizerSrc(options.src, imageConfig);
    if (src === undefined) return options.src as string;

    // The optimizer REQUIRES a width and errors without one. Astro resolves a
    // width for an ESM import from its metadata and demands one explicitly for
    // remote images, so this is nearly unreachable — but emitting a URL that is
    // guaranteed to fail is worse than serving the image unoptimized.
    if (!options.width) return src;

    const width = snapWidth(options.width, serviceSizes(imageConfig));

    const params = new URLSearchParams();
    params.append("url", src);
    params.append("w", width.toString());
    if (options.height) {
      // Scaled by the same factor as the width, so snapping cannot change the
      // aspect ratio: asking for 400x300 at an allowed width of 640 must fetch
      // 640x480, not a squashed 640x300.
      const height =
        width === options.width
          ? options.height
          : Math.max(1, Math.round((options.height * width) / options.width));
      params.append("h", height.toString());
    }
    if (options.quality) params.append("q", options.quality.toString());
    if (options.format) {
      params.append("format", toOptimizerFormat(options.format));
    }
    if (options.fit) params.append("fit", options.fit);
    if (options.position) params.append("position", options.position);
    if (options.background) params.append("background", options.background);

    let url = `${joinBase(serviceBase(imageConfig), imageConfig.endpoint.route)}?${params}`;

    // Content-layer assets carry query params that must survive the rewrite, the
    // same way `baseService.getURL` forwards them.
    const assetQueryParams = (
      imageConfig as { assetQueryParams?: URLSearchParams }
    ).assetQueryParams;
    const assetQueryString = assetQueryParams?.toString();
    if (assetQueryString) url += `&${assetQueryString}`;

    return url;
  },

  /**
   * Reads back what `getURL` wrote. Only this service produces these URLs, so it
   * parses only this shape; `href` is deliberately not accepted, since a request
   * carrying it came from neither this service nor the optimizer's contract.
   */
  parseURL(url) {
    const params = url.searchParams;
    const src = params.get("url");
    if (src === null) return undefined;

    const width = params.get("w");
    const height = params.get("h");
    return {
      src,
      width: width === null ? undefined : parseInt(width, 10),
      height: height === null ? undefined : parseInt(height, 10),
      format: params.get("format") ?? undefined,
      quality: params.get("q"),
      fit: params.get("fit") ?? undefined,
      position: params.get("position") ?? undefined,
      background: params.get("background") ?? undefined,
    };
  },
};

export default amplifyImageService;
