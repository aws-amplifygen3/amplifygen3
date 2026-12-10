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

### Client address

SSR pages, endpoints and middleware can read Astro's `clientAddress`. In Amplify Gen 3 managed compute, the adapter uses the `CloudFront-Viewer-Address` supplied by the hosting ingress, stripping the source port. The managed ingress replaces viewer-supplied values of this header. Outside managed compute, or when this header is absent or invalid, the adapter uses the HTTP socket peer. It does not infer a client address from `X-Forwarded-For`, `Forwarded` or `X-Real-IP`.

This assumes Gen 3's managed CloudFront ingress; exposing the compute server through another ingress requires that ingress to enforce the same header trust boundary. A proxy in front of CloudFront is the viewer from CloudFront's perspective. Local emulator requests report the local connection peer.
