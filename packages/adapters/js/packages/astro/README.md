# @aws-amplifygen3/adapter-astro

Astro adapter for AWS Amplify hosting. Running `astro build` with this adapter
emits a deployable `.amplify/` bundle: a deployment manifest, the SSR compute
server, and static assets.

## Install

```bash
npm install @aws-amplifygen3/adapter-astro
```

Requires Astro 5 or later.

## Usage

```js
// astro.config.mjs
import { defineConfig } from "astro/config";
import amplify from "@aws-amplifygen3/adapter-astro";

export default defineConfig({
  output: "server",
  adapter: amplify(),
});
```

Then run `astro build`. Output lands in `.amplify/`:

- `deployment-manifest.json` — routes, compute configuration, static assets, image settings
- `static/` — prerendered pages and client assets
- `compute/default/` — the SSR server bundle

Static-only projects (`output: "static"`) work too; the adapter emits no compute
unless a page opts into on-demand rendering.

## Options

```js
adapter: amplify({
  computeName: "default",
  middlewareMode: "classic", // or "edge"
  middlewareMatch: "all", // or "routes"; only with middlewareMode: "edge"
});
```

- `computeName` — name of the compute in the manifest. Defaults to `default`.
- `middlewareMode` — where Astro middleware runs. `classic` (default) keeps it
  inside the server bundle. `edge` deploys it as its own compute that runs
  before routing, so it also intercepts requests for static assets.
- `middlewareMatch` — with `middlewareMode: "edge"`, which requests reach the
  middleware compute. `all` (default) covers every request including assets;
  `routes` covers the app's routes and unclaimed paths only.

## Features

- SSR, prerendering, and hybrid output
- Config-level and middleware redirects and rewrites
- Image optimization through Astro's image service
- On Astro 7+, a cache provider so `Astro.cache.set()` emits edge cache
  headers and `cache.invalidate()` purges the edge cache

### Trailing slashes

On stable Astro 5.2 and later in classic mode, SSR pages delegate trailing-slash normalization
to Astro, preserving the query and HTTP method. When the alternate slash
spelling reaches Astro, it chooses the redirect status (301 for GET, 308 for
other methods). Prerendered pages and configured redirects retain their
hosting routes. Astro 5.0/5.1 (or an undetected/prerelease version) retain
the existing hosting 308 redirect, which does not preserve the query.

On AWS in classic mode, hosting can remove the trailing slash before passing the request to
compute. With `trailingSlash: "never"`, both `/search` and `/search/` can then
return 200 with the query values preserved, rather than redirecting the
alternate spelling. If your pages need a canonical URL, include an explicit
`<link rel="canonical">` pointing to the preferred page URL; do not rely on
this redirect alone to establish it.

With `middlewareMode: "edge"`, the adapter keeps the hosting 308 redirect and
its existing query loss for the alternate spelling. Edge middleware runs before
routing, so it can still observe that spelling before the redirect; keeping a
hosting redirect does not limit middleware to canonical URLs.

This change does not resolve host-level trailing-slash loops with `always`.

## Package contents

The published package is compiled JavaScript with type declarations. The
`.ts` files under `dist/bundle/runtime/` are build-time templates: the adapter
bundles them into your app's compute output with esbuild during `astro build`.
esbuild itself is a declared dependency, not vendored: its native binary is
platform-specific, so your `npm install` provides the one for your platform.

## Development

```bash
npm run build             # compile and bundle
npm test                  # unit and property tests
npm run test:integration  # scaffolds real Astro apps; needs network access
```
