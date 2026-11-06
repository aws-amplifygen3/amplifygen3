import type { ImageSettings } from "@aws-amplifygen3/deployment-manifest";
import type { AstroImageConfigView } from "./types/astro_types.js";

/**
 * Astro's `DEFAULT_RESOLUTIONS` (`astro/dist/assets/layout.js`) — the widths its
 * responsive images request when `image.breakpoints` is not set.
 *
 * Copied rather than imported: Astro's package exports expose `./assets` but not
 * the layout module, so there is no public specifier for this list. The copy is
 * pinned against the installed Astro by a drift test, which fails loudly if an
 * upgrade changes the list — silence there would mean srcset widths the optimizer
 * rejects.
 */
const ASTRO_DEFAULT_BREAKPOINTS = [
  640, 750, 828, 960, 1080, 1280, 1668, 1920, 2048, 2560, 3200, 3840, 4480,
  5120, 6016,
] as const;

/**
 * The width allowlist for this app: what the optimizer will accept, and what the
 * Amplify image service snaps requested widths onto.
 *
 * The optimizer enforces the list exactly, rejecting any width absent from it, so it
 * has to cover the widths Astro asks for. It previously carried Next's `deviceSizes`,
 * which omits 960, 1280, 1668, 2560, 3200, 4480, 5120 and 6016: verified on a
 * deployment, every srcset entry at one of those widths came back 400.
 *
 * Both halves of that contract call this — `extractImageSettings` for what the
 * manifest advertises, the service patch for what the URL generator snaps to — so
 * they cannot drift apart.
 */
export function resolveImageSizes(config: AstroImageConfigView): number[] {
  const configured = config?.image?.breakpoints;
  const source: readonly number[] = Array.isArray(configured)
    ? configured
    : ASTRO_DEFAULT_BREAKPOINTS;

  const sizes = [
    ...new Set(
      source.filter(
        (width) => Number.isInteger(width) && (width as number) > 0,
      ) as number[],
    ),
  ].sort((a, b) => a - b);

  // An app that configured `breakpoints: []` (or only invalid entries) would
  // otherwise advertise an empty allowlist, which rejects every width.
  return sizes.length > 0 ? sizes : [...ASTRO_DEFAULT_BREAKPOINTS];
}

/**
 * Extracts image optimization settings from Astro's config.image.
 *
 * Astro exposes image configuration via `config.image` which includes:
 * - service: the image service (sharp, squoosh, etc.)
 * - domains: allowed remote image domains
 * - remotePatterns: patterns for allowed remote images
 *
 * Returns undefined if image optimization is not configured or is using
 * a passthrough/no-op service.
 */
export function extractImageSettings(config: any): ImageSettings | undefined {
  const image = config?.image;
  if (!image) return undefined;

  // If the service is explicitly set to passthroughImageService or noop, skip
  const serviceName =
    typeof image.service === "string"
      ? image.service
      : (image.service?.entrypoint ?? "");
  if (serviceName.includes("passthrough") || serviceName.includes("noop")) {
    return undefined;
  }

  return {
    sizes: resolveImageSizes(config),
    domains: image.domains ?? [],
    remotePatterns: (image.remotePatterns ?? []).map(
      (p: {
        protocol?: string;
        hostname: string;
        port?: string;
        pathname?: string;
      }) => ({
        ...(p.protocol && { protocol: p.protocol }),
        hostname: p.hostname,
        ...(p.port && { port: p.port }),
        ...(p.pathname && { pathname: p.pathname }),
      }),
    ),
    formats: image.formats ?? ["image/webp"],
    minimumCacheTTL: image.minimumCacheTTL ?? 60,
    dangerouslyAllowSVG: image.dangerouslyAllowSVG ?? false,
  };
}
