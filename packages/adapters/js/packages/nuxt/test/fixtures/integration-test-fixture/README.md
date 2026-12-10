# integration-test-fixture (Nuxt)

A self-contained Nuxt app that exercises the Amplify hosting capabilities of the
**published** `@aws-amplifygen3/adapter-nuxt`. It depends on the adapter as a normal npm package rather than on the in-repo
source; the integration workflow packs the adapter and installs the tarball, wired via
`nitro.preset` in `nuxt.config.ts`. Building the app runs the real adapter
preset and emits a `.amplify/` deployment bundle (`deployment-manifest.json`,
`static/`, `compute/default/`).

## Build

```bash
npm install --legacy-peer-deps && npx nuxt build
cat .amplify/deployment-manifest.json
```

## Capabilities exercised

| Capability       | Where                               |
| ---------------- | ----------------------------------- |
| Static page      | `/about` (`nitro.prerender.routes`) |
| SSR page         | `/` (default SSR)                   |
| ISR              | `/products/**` (`routeRules isr`)   |
| SWR              | `/blog` (`routeRules swr`)          |
| Redirects        | `/old-home` (307), `/promo` (301)   |
| Custom headers   | `/headers` (`x-fixture-header`)     |
| Server API route | `/api/hello`                        |
| Named catch-all  | `/api/named/**` (`[...slug]` file)  |

On-demand revalidation is not applicable to the Nuxt adapter (caching is edge
ISR/SWR only).

The `.amplify/` bundle can be served with the deployment-manifest package's hosting
emulator (`hosting-emulator.js --output-dir .amplify`) to verify each capability
at the HTTP layer.

The shared output checks also serve the built bundle and verify that wildcard
redirects preserve their status, expanded destination and query string. Redirect
requests are not followed, so both the 301 internal and 307 external response
are checked directly.

`/api/named/**` is a `[...slug]` handler under an `/api/**` header rule. The
output checks request it through the emulator and expect the handler's own
`x-route-origin` header, its `slug` parameter and the query string, which
requires the handler's route to reach the compute directly.

The integration workflow uses `--legacy-peer-deps` for this fixture to avoid an
npm 10 Arborist peer-resolution crash during installation.
