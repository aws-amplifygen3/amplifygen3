# @aws-amplifygen3/adapter-nuxt

Nuxt adapter for AWS Amplify hosting, delivered as a Nitro preset. Running
`nuxt build` with the preset emits a deployable `.amplify/` bundle: a
deployment manifest, the server compute, and static assets.

## Install

```bash
npm install -D @aws-amplifygen3/adapter-nuxt
```

Requires `@nuxt/kit` 4.

## Usage

```ts
// nuxt.config.ts
export default defineNuxtConfig({
  nitro: {
    preset: "@aws-amplifygen3/adapter-nuxt/nitro.config",
  },
});
```

Then run `nuxt build`. Output lands in `.amplify/`:

- `deployment-manifest.json` — routes, compute configuration, static assets
- `static/` — prerendered pages and client assets
- `compute/default/` — the Nitro server

### Public output under an app base

With `app.baseURL: "/app/"`, Nitro writes public output under
`static/app/`. Client URLs such as `/app/_nuxt/entry.js` use the existing
static route and immutable cache policy. Prerendered pages, payloads and
`public/` files share that base-prefixed layout for both `nuxt build` and
`nuxt generate`. Root-base output stays under `static/`.

## Route rules

Nitro route rules map onto the manifest:

| `routeRules` entry             | Result                                     |
| ------------------------------ | ------------------------------------------ |
| `{ isr: 60 }` / `{ swr: 300 }` | Edge cache headers on the compute response |
| `{ redirect: "/target" }`      | Redirect route (307, or the given status)  |
| `{ headers: { ... } }`         | Response headers on the route              |
| `nitro.prerender.routes`       | Static routes                              |

Prerendering is driven by `nitro.prerender.routes`; `routeRules.*.prerender` is
not honored.

## Image optimization

The package also ships a Nuxt module that points `@nuxt/image` at Amplify's
image optimizer for the built-in providers. Add it if your app uses
`@nuxt/image`:

```ts
export default defineNuxtConfig({
  modules: ["@aws-amplifygen3/adapter-nuxt/module"],
  amplify: {
    // baseURL: "/_ipx",   // optional: endpoint the optimizer serves from
    // enabled: false,     // opt out and keep your own provider
  },
});
```

Apps that configure their own image provider are left untouched.

## Logging

Nitro's error handler logs only errors it considers unhandled or fatal. A page
whose setup code throws during server-side rendering is turned into an ordinary
500 before it gets there, so the visitor sees an error page and the server log
stays empty. The preset adds a Nitro plugin that logs every such 5xx from the
Nitro `error` hook as `[render error] [GET] /path -> 500` followed by the
error, so the failure shows up in the runtime log. Errors Nitro already logs
(`[request error]`) are not logged twice.

## Package contents

The published package is compiled JavaScript with type declarations, plus the
TypeScript sources under `src/runtime/`. Those are shipped on purpose: the
Nitro preset points its `entry` at `src/runtime/proxy-entrypoint.ts` and its
`plugins` at `src/runtime/render-error-logger.ts`, and Nitro's own rollup build
compiles them into your app's server output. They are
written in plain JavaScript syntax so that build needs no TypeScript transform.

## Development

```bash
npm run build
npm test
npm run test:integration  # scaffolds a real Nuxt app; needs network access
```

The integration workflow also serves the packed fixture with the hosting emulator.
It checks that `/parameters/42` and `/parameters/42/` select a static route,
carry `x-parameter-rule: applied`, and return the prerendered HTML bytes;
`/parameters/42/extra` must not match the named rule. The fixture installation
uses `--legacy-peer-deps` to avoid npm's `edgesOut` failure resolving the Nuxt 3
peer dependency tree.

Manifest generation validates every emitted route source with the hosting
platform's fancy-regex engine, so invalid patterns fail the build before deployment.

## Static image generation

For `nuxt generate` or `nitro.static: true`, the module keeps Nuxt Image's
native static provider flow. Images rendered during prerendering are optimized
at build time and deployed alongside the generated pages; no runtime image
optimization route or compute server is required. SSR builds keep using the
Amplify image optimizer.

Nuxt Image options such as `image.screens` and `image.ipx.baseURL` are retained.
`amplify.baseURL` configures the runtime optimizer and does not replace the
static provider's endpoint. Nuxt Image's normal prerendering requirements still
apply: images that are not rendered while generating the site need explicit
prerender configuration, particularly with `ssr: false`.
