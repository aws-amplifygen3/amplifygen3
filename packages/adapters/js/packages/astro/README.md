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

### `Astro.locals` with `middlewareMode: "edge"`

Middleware and the page render in different computes, so `locals` travel to the
render in a signed request header.

- Only JSON-serializable values cross: strings, numbers, booleans, `null`,
  arrays and plain objects. Other values (a `Date`, a class instance, a
  function, `undefined`) are dropped by key, and the compute logs which keys.
- The serialized locals can be at most 4,096 bytes (UTF-8). Above that, the
  page renders without forwarded locals and the compute logs the size. Keep
  request context such as a user id in `locals`, and fetch larger data in the
  page.
- A request that skew protection or a phased rollout sends to another
  deployment renders without forwarded locals, because each build signs with
  its own key.

## Features

- SSR, prerendering, and hybrid output
- Config-level and middleware redirects and rewrites
- Image optimization through Astro's image service
- On Astro 7+, a cache provider so `Astro.cache.set()` emits edge cache
  headers and `cache.invalidate()` purges the edge cache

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
