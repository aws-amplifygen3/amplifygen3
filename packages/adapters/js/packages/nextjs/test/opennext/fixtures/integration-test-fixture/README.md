# integration-test-fixture (Next.js via OpenNext)

A self-contained Next.js App Router app that exercises the Amplify hosting
capabilities of the **published** `@aws-amplifygen3/adapter-nextjs`. It depends on the adapter as a normal npm package rather than on the in-repo
source; the integration workflow packs the adapter and installs the tarball. The OpenNext adapter is a **post-build CLI**: `adapter-nextjs build`
runs `next build` itself, then transforms the standalone output into a `.amplify/`
deployment bundle (`deployment-manifest.json`, `static/`, `compute/default/`).

The app's own `build` script is `next build` (what the adapter invokes
internally); the adapter is run via the separate `build:amplify` script — keep
these distinct or the build recurses.

## Build

```bash
npm install && npm run build:amplify
cat .amplify/deployment-manifest.json
```

## Capabilities exercised

| Capability             | Where                                |
| ---------------------- | ------------------------------------ |
| Static page            | `/` (build-time prerender)           |
| SSR page               | `/ssr`, `/dynamic` (`force-dynamic`) |
| ISR                    | `/isr` (`revalidate = 30`)           |
| On-demand revalidation | `/api/revalidate?tag=&path=`         |
| Redirects              | `/old-home` (308), `/promo` (307)    |
| Rewrites               | `/rewritten-ssr` -> `/ssr`           |
| Image optimization     | `/_next/image` route                 |
| Server API route       | `/api/revalidate`                    |

The `.amplify/` bundle can be served with the deployment-manifest package's hosting
emulator (`hosting-emulator.js --output-dir .amplify`) to verify each capability
at the HTTP layer.
