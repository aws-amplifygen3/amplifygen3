# integration-test-fixture (Astro)

A self-contained Astro app that exercises the Amplify hosting capabilities of the
**published** `@aws-amplifygen3/adapter-astro`. It depends on the adapter as a normal npm package rather than on the in-repo
source; the integration workflow packs the adapter and installs the tarball, wired via
`amplifyAdapter()` in `astro.config.mjs`. Building the app runs the real adapter
integration and emits a `.amplify/` deployment bundle (`deployment-manifest.json`,
`static/`, `compute/default/`).

## Build

```bash
npm install && npx astro build
cat .amplify/deployment-manifest.json
```

## Capabilities exercised

| Capability             | Where                                    |
| ---------------------- | ---------------------------------------- |
| Static page            | `/` (`prerender = true`)                 |
| SSR page               | `/ssr` (`prerender = false`)             |
| ISR                    | `/products/[id]` (`Astro.cache.set`)     |
| On-demand revalidation | `/api/revalidate?tags=&path=`            |
| Redirects              | `/old-home`, `/promo` (config redirects) |
| Rewrites               | `/rewritten` -> internal (middleware)    |
| Image optimization     | `/_image` route                          |
| Server API route       | `/api/revalidate`                        |

The `.amplify/` bundle can be served with the deployment-manifest package's hosting
emulator (`hosting-emulator.js --output-dir .amplify`) to verify each capability
at the HTTP layer.
