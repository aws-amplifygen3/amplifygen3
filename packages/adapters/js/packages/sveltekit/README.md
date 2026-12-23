# @aws-amplifygen3/adapter-sveltekit

SvelteKit adapter for AWS Amplify hosting. Running `vite build` with this
adapter emits a deployable `.amplify/` bundle: a deployment manifest, the SSR
compute server, and static assets.

## Install

```bash
npm install -D @aws-amplifygen3/adapter-sveltekit
```

Requires `@sveltejs/kit` 2 or 3.

## Usage

SvelteKit 3 (what `npx sv create` scaffolds) has no `svelte.config.js`; pass
the adapter to the `sveltekit()` Vite plugin, in place of `adapter-auto`:

```js
// vite.config.js
import adapter from "@aws-amplifygen3/adapter-sveltekit";
import { sveltekit } from "@sveltejs/kit/vite";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [sveltekit({ adapter: adapter() })],
});
```

SvelteKit 2 reads the adapter from `svelte.config.js`:

```js
// svelte.config.js
import adapter from "@aws-amplifygen3/adapter-sveltekit";

export default {
  kit: {
    adapter: adapter(),
  },
};
```

Then run `vite build`. Output lands in `.amplify/`:

- `deployment-manifest.json` — routes, compute configuration, static assets
- `static/` — prerendered pages and client assets
- `compute/default/` — the SSR server bundle

## Options

```js
adapter({
  computeName: "default",
  outputDir: ".amplify",
});
```

- `computeName` — name of the compute in the manifest. Lowercase letters,
  digits, and hyphens; defaults to `default`.
- `outputDir` — where the bundle is written. Defaults to `.amplify`.

## How routing works

SvelteKit resolves SSR, redirects, and `setHeaders` inside its server at
request time, so the manifest contains static routes for prerendered pages and
assets plus a compute catch-all. Cache headers set with `setHeaders` (for
example `s-maxage`) are honored by the edge cache.

## Streaming responses

When the compute connection closes before a response finishes, the adapter
aborts the endpoint's `request.signal` and cancels its response stream. Use
those notifications to release timers, subscriptions and upstream work.
Normal response completion does not abort the request.

## Package contents

The published package is compiled JavaScript with type declarations. The
`.ts` file under `dist/runtime/` is a build-time template: the adapter bundles
it into your app's compute output with esbuild during `vite build`. esbuild
itself is a declared dependency, not vendored: its native binary is
platform-specific, so your `npm install` provides the one for your platform.

## Development

```bash
npm run build   # compile and bundle
npm test
```

## Prerendered redirects

Redirects recorded for a fully prerendered route (`prerender = true`) use a
Hosting redirect with the original status and destination. Their HTML stubs
are not published. Redirects recorded from routes marked `prerender = "auto"` or `false`, and
unknown routes, still go to compute so authentication hooks run per request.
Parameter-matcher routes also keep the existing compute behavior: the builder
exposes route patterns but not the matcher functions needed to safely identify
the matched route. Only paths recorded during prerendering get exact redirect
rules; other paths keep their existing routing.
