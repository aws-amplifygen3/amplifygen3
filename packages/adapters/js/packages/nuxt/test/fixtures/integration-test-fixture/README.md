# integration-test-fixture (Nuxt)

A self-contained Nuxt app that exercises the Amplify hosting capabilities of the
**published** `@aws-amplifygen3/adapter-nuxt`. It depends on the adapter as a normal npm package rather than on the in-repo
source; the integration workflow packs the adapter and installs the tarball, wired via
`nitro.preset` in `nuxt.config.ts`. Building the app runs the real adapter
preset and emits a `.amplify/` deployment bundle (`deployment-manifest.json`,
`static/`, `compute/default/`).

## Build

```bash
npm install && npx nuxt build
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

On-demand revalidation is not applicable to the Nuxt adapter (caching is edge
ISR/SWR only).

The `.amplify/` bundle can be served with the deployment-manifest package's hosting
emulator (`hosting-emulator.js --output-dir .amplify`) to verify each capability
at the HTTP layer.
