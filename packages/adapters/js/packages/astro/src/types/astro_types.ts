export type TrailingSlashMode = "always" | "never" | "ignore";

/**
 * The slice of Astro's config the image decisions read.
 *
 * A structural view rather than Astro's own `AstroConfig`: the hooks hand these
 * functions an untyped object, and unit tests describe one field at a time, so the
 * shape is stated here instead of asserted at every call site.
 */
export interface AstroImageConfigView {
  base?: unknown;
  image?: {
    endpoint?: { entrypoint?: unknown; route?: unknown };
    service?: unknown;
    breakpoints?: unknown;
  };
}

export interface AstroBuildOutput {
  /**
   * The shape of the `dist` tree Astro produced, NOT whether the app ships a
   * server. Because the adapter sets `adapterFeatures.buildOutput: "server"`,
   * Astro emits the server layout (pre-rendered HTML and public files under
   * `dist/client/`) even for a fully static app, so this stays "hybrid" there and
   * the asset copy keeps looking in the right place.
   */
  buildMode: "static" | "hybrid";
  /**
   * True when the app declared `output: "static"` — it ships no compute, no
   * image-optimization route and no middleware section.
   *
   * Separate from `buildMode` on purpose: the two used to be the same field, and
   * flipping `buildMode` to express "no server" silently skipped
   * `copyClientAssets`, dropping every `public/` file from the deployment.
   */
  staticOutput?: boolean;
  pages: Record<string, PageInfo>;
  ssrRoutes: Record<string, SSRRouteInfo>;
  staticAssets: string[];
  /**
   * URL paths that must resolve to the static output AHEAD of any compute route.
   *
   * Two sources, both files the server cannot produce:
   *
   *   - `public/` assets whose path an on-demand route also matches; Astro resolves
   *     that in favour of the asset (`App.match()` returns undefined for anything in
   *     `manifest.assets`), so the compute refuses the path.
   *   - Prerendered ENDPOINT output, whose page function Astro strips from the SSR
   *     bundle.
   *
   * Emitting these explicitly, rather than leaning on the catch-all, is what makes
   * it safe to ALSO keep a template's compute route for params the server renders.
   */
  staticFirstPaths?: string[];
  /**
   * URL paths of every non-HTML file the build emitted outside `_astro/`: `public/`
   * assets and prerendered endpoint output.
   *
   * Ground truth for "this URL is answered by a static file", which narrowed middleware
   * coverage needs in order to skip asset requests without also skipping URLs that
   * merely look like files. Absent when the caller has no view of the output tree, in
   * which case shape is the only available proxy.
   */
  staticFilePaths?: string[];
  clientScripts: string[];
  astroVersion: string;
  trailingSlash?: TrailingSlashMode;
  basePath: string;
}

export interface PageInfo {
  path: string;
  isStatic: boolean;
  isDynamic: boolean;
  htmlPath: string;
}

export interface SSRRouteInfo {
  path: string;
  isDynamic: boolean;
  entrypoint: string;
  patternRegex?: string;
  type?: "page" | "endpoint" | "redirect" | "fallback";
  /**
   * True when this entry is a dynamic template registered only as a safety net —
   * `getStaticPaths` already prerendered concrete pages for it, and the template
   * is kept so params it did not cover can still resolve at runtime.
   *
   * It is NOT evidence that the app needs a server: an `output: "static"` app with
   * `getStaticPaths` produces one of these for every dynamic route. Deciding
   * "ships no compute" from the raw presence of SSR routes would therefore always
   * say "needs a server", which is why this distinction exists.
   */
  prerenderedFallback?: boolean;
}
