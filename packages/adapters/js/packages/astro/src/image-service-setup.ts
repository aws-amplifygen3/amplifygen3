import { fileURLToPath } from "node:url";

import { resolveImageSizes } from "./image-settings.js";
import type { AstroImageConfigView } from "./types/astro_types.js";

/**
 * Absolute path to the image service module, resolved relative to THIS module the
 * same way `SERVER_ENTRYPOINT` is (see integration.ts).
 *
 * Not a bare specifier: a literal `@aws-amplifygen3/adapter-astro/image-service`
 * only resolves where the package is installed under exactly that name (not, for
 * example, under an npm alias), whereas a path resolves however it is installed.
 */
export const AMPLIFY_IMAGE_SERVICE_ENTRYPOINT = fileURLToPath(
  new URL("./image-service.js", import.meta.url),
);

/**
 * The bare-specifier form of the same module.
 *
 * An app may point `image.service.entrypoint` at the published package by hand;
 * matching on the specifier keeps that recognised as the adapter's own
 * service, rather than a custom one for which the manifest omits the
 * optimizer route.
 */
const AMPLIFY_IMAGE_SERVICE_SPECIFIER =
  "@aws-amplifygen3/adapter-astro/image-service";

/**
 * True when the app supplies its own image endpoint module.
 *
 * Its handler owns that route, so Amplify must claim neither the route nor the
 * service — this is the one condition that outranks every other signal.
 */
function appOwnsImageEndpoint(config: AstroImageConfigView): boolean {
  return typeof config?.image?.endpoint?.entrypoint === "string";
}

/** True when `entrypoint` names this adapter's image service, however spelled. */
function isAmplifyImageService(entrypoint: string): boolean {
  return (
    entrypoint === AMPLIFY_IMAGE_SERVICE_ENTRYPOINT ||
    entrypoint.endsWith(AMPLIFY_IMAGE_SERVICE_SPECIFIER)
  );
}

/**
 * Astro ships its services under this prefix (`sharp`, and `noop` behind
 * `passthroughImageService()`); `squoosh` lived here before Astro 5. Anything
 * outside it was written or chosen by the app.
 */
const ASTRO_SERVICE_PREFIX = "astro/assets/services/";

/** The built-in services that mean "do not optimize". */
const OPT_OUT_SERVICE_PATTERNS = ["noop", "passthrough"];

export type ImageServiceDecision =
  { adapt: true } | { adapt: false; reason: string };

function entrypointOf(service: unknown): string {
  if (typeof service === "string") return service;
  if (typeof service === "object" && service !== null) {
    const entrypoint = (service as { entrypoint?: unknown }).entrypoint;
    if (typeof entrypoint === "string") return entrypoint;
  }
  return "";
}

/**
 * Decides whether the Amplify image service should replace Astro's default.
 *
 * Only an app that leaves image handling entirely to Astro is adapted. Anything the
 * app configured on purpose is left alone: a custom service owns its own URL
 * contract, a custom endpoint owns the route Amplify would otherwise point at the
 * optimizer, and the passthrough/noop service is an explicit opt-out of optimization.
 */
export function decideImageServiceAdaptation(
  config: AstroImageConfigView,
): ImageServiceDecision {
  const image = config?.image;
  const entrypoint = entrypointOf(image?.service);

  // Checked FIRST, before anything about the service: an app that ships its own
  // endpoint module owns the route Amplify would otherwise claim, whatever service
  // generates the URLs. Ordering this after the service checks meant an app with a
  // custom endpoint AND the Amplify service got an imageOptimization route on its own
  // endpoint path, and no compute route — every request went to the optimizer
  // instead of the app's handler.
  if (appOwnsImageEndpoint(config)) {
    return {
      adapt: false,
      reason: `image.endpoint.entrypoint is set ("${image?.endpoint?.entrypoint}")`,
    };
  }

  // An app that names the Amplify service itself is ADAPTED, not skipped. The patch
  // is what supplies the service's runtime config — the site `base` and the width
  // allowlist — and it is idempotent, so re-applying it over an identical
  // entrypoint costs nothing. Returning early here left those apps with base "/"
  // and an empty allowlist: a based app emitted `/_image` instead of
  // `/<base>/_image` (missing its own route), and unsnapped widths hit an
  // optimizer that rejects anything outside the advertised sizes.
  if (isAmplifyImageService(entrypoint)) {
    return { adapt: true };
  }
  if (
    OPT_OUT_SERVICE_PATTERNS.some((pattern) => entrypoint.includes(pattern))
  ) {
    return {
      adapt: false,
      reason: `image.service is "${entrypoint}", which disables optimization`,
    };
  }
  if (entrypoint !== "" && !entrypoint.startsWith(ASTRO_SERVICE_PREFIX)) {
    return {
      adapt: false,
      reason: `image.service is a custom service ("${entrypoint}")`,
    };
  }
  return { adapt: true };
}

/**
 * The `image` patch to hand `updateConfig`.
 *
 * Sharp options the app set (e.g. `limitInputPixels`) are carried over, since the
 * Amplify service delegates `transform` to sharp and Astro passes this object
 * through as `imageConfig.service.config`.
 *
 * `base` and `sizes` are always (re)written, even if the app set them by hand.
 * `sizes` is one half of a contract whose other half is the manifest's
 * `imageSettings`, so a hand-set list that disagreed would make the service snap to
 * widths the optimizer rejects — `image.breakpoints` is the supported way to change
 * them. `base` rides along because it is the only channel that reaches the service at
 * runtime, and without it an app served under a base emits image URLs that miss its
 * own base-prefixed image route.
 */
export function amplifyImageServicePatch(config: AstroImageConfigView): {
  image: { service: { entrypoint: string; config: Record<string, unknown> } };
} {
  const existing = config?.image?.service;
  const serviceConfig =
    typeof existing === "object" && existing !== null
      ? ((existing as { config?: Record<string, unknown> }).config ?? {})
      : {};
  return {
    image: {
      service: {
        entrypoint: AMPLIFY_IMAGE_SERVICE_ENTRYPOINT,
        config: {
          ...serviceConfig,
          base: normalizeBase(config?.base),
          // The width allowlist the optimizer will enforce. The service snaps
          // every requested width onto it, so both sides read the same list.
          sizes: resolveImageSizes(config),
        },
      },
    },
  };
}

/** Astro normalizes `base` to a leading-slash path; anything else means "root". */
function normalizeBase(base: unknown): string {
  return typeof base === "string" && base.startsWith("/") ? base : "/";
}

/**
 * True when the Amplify image service is the one generating image URLs, i.e. the
 * optimizer is what answers the image endpoint.
 *
 * This is the gate for emitting an imageOptimization route and `imageSettings`.
 * Without it, an app that brought its own image service still gets the endpoint
 * pointed at the optimizer — which either hijacks the path that app's own
 * service owns, or leaves a route the app never requests. Called after
 * `astro:config:setup`, so it reflects whether the adaptation was applied.
 */
export function amplifyServesImages(config: AstroImageConfigView): boolean {
  // Both halves matter, and they are checked in one place because these two
  // predicates have drifted apart before: the service must be ours AND the app must
  // not own the endpoint. Miss the second and the manifest points the app's own
  // endpoint route at the optimizer.
  return (
    isAmplifyImageService(entrypointOf(config?.image?.service)) &&
    !appOwnsImageEndpoint(config)
  );
}
