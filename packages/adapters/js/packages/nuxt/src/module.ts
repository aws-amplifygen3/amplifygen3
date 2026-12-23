import { defineNuxtModule, installModule, createResolver } from "@nuxt/kit";
import { prependBaseURL } from "./fs-utils.js";

/**
 * Nuxt module that wires `@nuxt/image` to Amplify's image optimizer.
 *
 * A Nitro preset (the package's default export) plugs in after Nuxt has
 * resolved its config, so it cannot change `image.provider`. This module runs
 * during config resolution, installs `@nuxt/image` with the `amplify` provider
 * as the default, and stamps a marker onto the Nitro config that the preset's
 * build-info extractor reads to emit the `/_ipx` image optimization route and
 * `imageSettings` into the Amplify hosting manifest.
 *
 * Usage (nuxt.config):
 *   modules: ["@aws-amplifygen3/adapter-nuxt/module"],
 *   nitro: { preset: "@aws-amplifygen3/adapter-nuxt" }
 *
 * Customer overrides (all optional):
 *   amplify: { enabled: false }           // opt out; keep the app's own optimizer
 *   amplify: { baseURL: "/images" }       // point the optimizer at a custom endpoint
 *   image: { ipx: { baseURL: "/img" } } // endpoint picked up from @nuxt/image too
 *
 * The default endpoint is derived from the app base URL (`app.baseURL`), so an
 * app served under `/docs` emits `/docs/_ipx?...` — matching the base-prefixed
 * optimization route the manifest publishes.
 */

const AMPLIFY_PROVIDER_NAME = "amplify";
const DEFAULT_BASE_URL = "/_ipx";
const DEFAULT_SIZES = [320, 640, 768, 1024, 1280, 1536];
const SUPPORTED_FORMATS = ["webp", "avif", "jpeg", "png", "gif"];

// Built-in providers that route through Nitro's IPX handler, which does not
// work on Amplify. Anything else is treated as a customer-supplied optimizer.
const ADAPTABLE_PROVIDERS = new Set(["auto", "ipx", "ipxStatic"]);

interface ImageProviderOptions {
  baseURL?: string;
}

interface RemoteImagePattern {
  protocol?: string;
  hostname: string;
  port?: string;
  pathname?: string;
}

interface NuxtImageOptions {
  provider?: string;
  providers?: Record<string, { options?: ImageProviderOptions } | undefined>;
  screens?: Record<string, number>;
  /** Allowlist of hostnames the optimizer may fetch remote originals from. */
  domains?: string[];
  remotePatterns?: RemoteImagePattern[];
  [key: string]: unknown;
}

export interface AmplifyImageModuleOptions {
  /**
   * Endpoint the optimizer serves image requests from. When omitted, the
   * module reuses an endpoint the app already configured on its `@nuxt/image`
   * provider (e.g. `image.ipx.baseURL`) and otherwise falls back to `/_ipx`
   * under the app base URL (e.g. `/docs/_ipx`).
   */
  baseURL?: string;
  /**
   * Set to `false` to opt out of Amplify image adaptation entirely and leave the
   * app's own `@nuxt/image` provider / optimizer configuration untouched.
   */
  enabled?: boolean;
}

export default defineNuxtModule<AmplifyImageModuleOptions>({
  meta: {
    name: "@aws-amplifygen3/adapter-nuxt",
    configKey: "amplify",
  },
  defaults: {
    enabled: true,
  },
  async setup(options, nuxt) {
    // Respect a customer who explicitly opted out of Amplify image handling.
    if (options.enabled === false) {
      return;
    }

    const image = (nuxt.options.image ?? {}) as NuxtImageOptions;
    const currentProvider = image.provider;

    // Respect a customer who brought their own optimizer: only adapt the
    // built-in providers that would otherwise route through Nitro's IPX
    // handler, which does not work on Amplify.
    const shouldAdapt =
      !currentProvider || ADAPTABLE_PROVIDERS.has(currentProvider);
    if (!shouldAdapt) {
      return;
    }

    const appBaseURL =
      (nuxt.options.app as { baseURL?: string } | undefined)?.baseURL ?? "/";
    const baseURL = resolveBaseURL(options.baseURL, image, appBaseURL);

    const resolver = createResolver(import.meta.url);
    const providerPath = resolver.resolve("./runtime/image-provider");

    let sizes = resolveSizes(image.screens);

    await installModule("@nuxt/image", {
      ...image,
      provider: AMPLIFY_PROVIDER_NAME,
      providers: {
        ...(image.providers ?? {}),
        [AMPLIFY_PROVIDER_NAME]: {
          setup: (_provider: unknown, resolvedImage: NuxtImageOptions) => {
            // Nuxt Image merges its defaults into the screens used at runtime.
            sizes = Array.from(
              new Set([...sizes, ...resolveSizes(resolvedImage.screens)]),
            ).sort((a, b) => a - b);
          },
          name: AMPLIFY_PROVIDER_NAME,
          provider: providerPath,
          options: { baseURL },
        },
      },
    });

    // Propagate the app's remote-source allowlist so the optimizer may fetch
    // originals hosted on another service (S3, a CDN, etc.).
    const domains = image.domains ?? [];
    const remotePatterns = image.remotePatterns ?? [];

    nuxt.hook("nitro:config", (...args: unknown[]) => {
      const nitroConfig = args[0] as Record<string, unknown>;
      const existing = (nitroConfig.amplify ?? {}) as Record<string, unknown>;
      nitroConfig.amplify = {
        ...existing,
        image: {
          provider: AMPLIFY_PROVIDER_NAME,
          baseURL,
          sizes,
          formats: SUPPORTED_FORMATS,
          domains,
          remotePatterns,
        },
      };
    });
  },
});

/**
 * Resolves the endpoint the optimizer serves from. An explicit `amplify.baseURL`
 * wins; otherwise reuse an endpoint the app already set on its `@nuxt/image`
 * provider (both the top-level provider key and the `providers` registry are
 * checked). The final fallback is `/_ipx` joined with the app base URL, so the
 * URL the provider emits matches the base-prefixed route the manifest publishes
 * (mirrors stock `@nuxt/image`, which joins its default with `app.baseURL`).
 *
 * A customer-supplied endpoint is used verbatim and is not base-prefixed, which
 * also mirrors stock `@nuxt/image` behavior for an explicit `baseURL`.
 */
function resolveBaseURL(
  explicit: string | undefined,
  image: NuxtImageOptions,
  appBaseURL: string,
): string {
  if (explicit) {
    return explicit;
  }

  const providerKey =
    !image.provider || image.provider === "auto" ? "ipx" : image.provider;

  const fromProviderKey = (
    image[providerKey] as ImageProviderOptions | undefined
  )?.baseURL;
  const fromRegistry = image.providers?.[providerKey]?.options?.baseURL;

  return (
    fromProviderKey ??
    fromRegistry ??
    prependBaseURL(DEFAULT_BASE_URL, appBaseURL)
  );
}

function resolveSizes(screens?: Record<string, number>): number[] {
  if (screens && Object.keys(screens).length > 0) {
    return Array.from(new Set(Object.values(screens))).sort((a, b) => a - b);
  }
  return DEFAULT_SIZES;
}
