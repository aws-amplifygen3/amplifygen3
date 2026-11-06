# edge-middleware-app

A deployable fixture for the `middlewareMode: "edge"` contract. Every behaviour it
exercises is one that only a real deployment can confirm, because it depends on the
router applying middleware directives rather than on adapter code alone.

Build it (`npx astro build`), deploy the resulting `.amplify` bundle to a hosting
project of your own, and check:

| Request                                            | Expected                                                                                                        | What it proves                                                                                                                                                                                                   |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /ssr`                                         | `stamp=[MW-RAN-/ssr]`, `transport=[clean]`, `x-mw-header: applied`, `set-cookie: mw=`, `set-cookie: post-next=` | signed `Astro.locals` crossing to the render, with its transport header stripped before application code sees it; response header ops; cookies from `context.cookies` AND from the response after `await next()` |
| `GET /rewrite-test`                                | renders `TARGET`                                                                                                | `context.rewrite()` reported as a rewrite the router performs                                                                                                                                                    |
| `GET /rewrite-request`                             | `auth=[injected]`                                                                                               | a replacement `Request`'s headers reaching the render                                                                                                                                                            |
| `GET /chain-rewrite`                               | `chain=[/routing-target]`                                                                                       | `sequence()` handing later middleware the REWRITTEN request                                                                                                                                                      |
| `GET /blocked`                                     | `403 BLOCKED-BY-MIDDLEWARE`                                                                                     | an early response, body included                                                                                                                                                                                 |
| `GET /redirect-test`                               | `301` to `/routing-target`                                                                                      | a redirect from middleware                                                                                                                                                                                       |
| `GET /` and `GET /private`                         | 200 with `x-mw-header: applied`                                                                                 | middleware intercepting PRERENDERED pages at request time                                                                                                                                                        |
| `POST /api/echo` with a JSON body                  | `x-mw-body-len` matching the body, `HANDLER-SAW:<body>`                                                         | `includeBody` — the body reaching middleware AND the render                                                                                                                                                      |
| any request with a forged `x-amplify-astro-locals` | `403 Forbidden`                                                                                                 | the signature gate on forwarded locals                                                                                                                                                                           |
| `GET /posts/hello-world`                           | `x-mw-route: /posts/[slug]\|{"slug":"hello-world"}\|false`                                                      | route metadata — pattern, params, prerendered flag — inside edge middleware                                                                                                                                      |
| `GET /api/echo`                                    | `x-mw-header: applied`                                                                                          | a route whose path looks like a file is still matched, by name                                                                                                                                                   |
| `GET /logo.png` and `/_astro/*`                    | 200 with `x-mw-header: applied`                                                                                 | the default coverage reaching assets too — the interception point that sits ahead of the cache                                                                                                                   |

## Coverage

`middlewareMatch` decides which requests reach the middleware compute:

- **`"all"` (default)** — every request, assets and optimized images included. The only
  setting under which authorization holds: `preCache` runs _before_ the cache, so it is
  the one place a private image can be kept from being served from cache to a viewer who
  should not see it. Astro's own Vercel adapter documents the same behaviour for this
  mode ("for all requests, including static assets, prerendered pages, and on-demand
  rendered pages"). Costs a compute hop per asset.
- **`"routes"`** — the app's routes plus paths no route claims; skips `_astro/*`, the
  optimizer's image endpoint, and the `public/` assets the build emitted. Those assets are
  named from the output tree rather than guessed by shape, so an unclaimed URL that looks
  like a file (`/legacy/feed.xml`) still reaches middleware and can be rewritten — the
  same chance classic mode gives it, where the static lookup misses and the request falls
  through to the render. Cheaper, and a blanket redirect will not answer a stylesheet with
  a 302. For middleware that is not doing authorization.

Add `middlewareMatch: "routes"` to the adapter options and rebuild to see the last row
flip: `/logo.png` and `/_astro/*` must then carry **no** `x-mw-header`, while every other
row above stays as it is. `GET /legacy/feed.xml` must still carry `x-mw-header` in both
modes — nothing emitted that file, so middleware owns the URL.

### Under a `base`

Both modes stop at the app's `base` — an app mounted at `/docs` owns that path and
everything below it, and the manifest routes nothing else to it. Add `base: "/docs"` to
the config, rebuild, and check:

| Request              | Expected                                          | What it proves                                                    |
| -------------------- | ------------------------------------------------- | ----------------------------------------------------------------- |
| `GET /docs`          | `x-mw-route: /\|{}\|true`                         | the homepage's route metadata at the bare base, not just `/docs/` |
| `GET /docs/posts/hi` | `x-mw-route: /posts/[slug]\|{"slug":"hi"}\|false` | route patterns matched against the DEPLOYED path                  |
| `GET /`              | no `x-mw-header`                                  | middleware is not consulted for URLs outside the app              |

Classic mode cannot be widened either way: middleware runs inside the render, and a
prerendered page or an asset is answered without invoking a compute, so nothing can
intercept it. The build says so when an app has middleware and prerendered pages.

Also worth checking in classic mode (drop the `middlewareMode` option): `/` carries the
build-time stamp, `/ssr` gets middleware per request, and no `middleware` compute or
`preCache` section appears in `.amplify/deployment-manifest.json`.
