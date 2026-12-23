/**
 * Custom `@nuxt/image` provider for Amplify hosting.
 *
 * `@nuxt/image`'s built-in `ipx` provider emits path-embedded modifiers
 * (`/_ipx/w_640,f_webp/path`). Amplify's image optimizer only understands the
 * query-string grammar (`/_ipx?url=<src>&w=<width>&format=<fmt>`), so those
 * IPX-style requests are rejected with a 400. This provider emits URLs on the
 * optimizer's contract instead, mirroring how `@nuxt/image`'s `vercel`
 * provider targets `/_vercel/image`.
 *
 * The file ships as runtime source and is imported by the consumer's
 * `@nuxt/image` at their build time, so it must be isomorphic (it may run on
 * either the server or the client). It exposes both a named `getImage` export
 * (used by `@nuxt/image` v1) and a default `defineProvider` thunk (used by v2).
 */

const DEFAULT_BASE_URL = "/_ipx";

/**
 * Fallback width allowlist used when the runtime does not supply configured
 * screens. Kept in sync with the `sizes` advertised by the Nuxt module and the
 * manifest extractor so the optimizer always receives an allowed width.
 */
const DEFAULT_SIZES = [320, 640, 768, 1024, 1280, 1536];

interface ImageModifiers {
  width?: number | string;
  height?: number | string;
  format?: string;
  quality?: number | string;
  fit?: string;
  [key: string]: unknown;
}

interface GetImageParams {
  modifiers?: ImageModifiers;
  baseURL?: string;
  appBaseURL?: string;
}

interface ImageContext {
  options?: {
    screens?: Record<string, number>;
  };
}

interface ResolvedImage {
  url: string;
}

type ProviderGetImage = (
  src: string,
  params?: GetImageParams,
  ctx?: ImageContext,
) => ResolvedImage;

export const getImage: ProviderGetImage = (src, params = {}, ctx = {}) => {
  const { modifiers = {}, baseURL = DEFAULT_BASE_URL } = params;

  // In dev there is no Amplify optimizer to serve `/_ipx`, so hand back the
  // original source and let the framework render the unoptimized image.
  if (isDevelopment()) {
    return { url: src };
  }

  const width = snapWidth(Number(modifiers.width) || 0, ctx.options?.screens);

  const query = new URLSearchParams();
  query.set("url", resolveSource(src, params.appBaseURL));
  query.set("w", String(width));

  const format = normalizeFormat(modifiers.format);
  if (format) {
    query.set("format", format);
  }

  const height = Number(modifiers.height) || 0;
  if (height) {
    query.set("h", String(height));
  }

  if (isPresent(modifiers.quality)) {
    query.set("q", String(modifiers.quality));
  }

  if (modifiers.fit) {
    query.set("fit", String(modifiers.fit));
  }

  return { url: `${baseURL}?${query.toString()}` };
};

export const validateDomains = false;

export default defineProvider({ getImage, validateDomains });

/**
 * Snaps the requested width onto the configured screen widths, rounding up to
 * the next allowed size. The Amplify optimizer only serves widths on its `sizes`
 * allowlist, and the module derives that list from the same screens.
 */
function snapWidth(
  requested: number,
  screens?: Record<string, number>,
): number {
  const sizes =
    screens && Object.keys(screens).length > 0
      ? Array.from(new Set(Object.values(screens))).sort((a, b) => a - b)
      : DEFAULT_SIZES;

  const largest = sizes[sizes.length - 1] ?? requested;

  if (!requested) {
    return largest;
  }
  if (sizes.includes(requested)) {
    return requested;
  }
  return sizes.find((size) => size >= requested) ?? largest;
}

/** Local originals live under the app base, independently of the optimizer. */
function resolveSource(src: string, appBaseURL = "/"): string {
  if (
    !appBaseURL ||
    appBaseURL === "/" ||
    /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(src)
  ) {
    return src;
  }
  const base = `/${appBaseURL.replace(/^\/+|\/+$/g, "")}`;
  if (src === base || src.startsWith(`${base}/`)) {
    return src;
  }
  return `${base}/${src.replace(/^\//, "")}`;
}

function normalizeFormat(format?: string): string | undefined {
  if (!format) {
    return undefined;
  }
  const normalized = format.toLowerCase();
  return normalized === "jpg" ? "jpeg" : normalized;
}

function isPresent(value: unknown): boolean {
  return value !== undefined && value !== null && `${value}` !== "";
}

function isDevelopment(): boolean {
  return Boolean((import.meta as unknown as { dev?: boolean }).dev);
}

/**
 * Local reimplementation of `@nuxt/image`'s `defineProvider` helper (a memoized
 * setup thunk). Reimplemented rather than imported so this file compiles
 * without `@nuxt/image` present in this package's build.
 */
function defineProvider(provider: {
  getImage: ProviderGetImage;
  validateDomains?: boolean;
}): () => typeof provider {
  let resolved: typeof provider | undefined;
  return () => {
    if (!resolved) {
      resolved = provider;
    }
    return resolved;
  };
}
