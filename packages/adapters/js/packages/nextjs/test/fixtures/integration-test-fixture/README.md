# integration-test-fixture (Next.js >= 16.2)

A self-contained Next.js App Router app that exercises the Amplify hosting
capabilities of the **published** `@aws-amplifygen3/adapter-nextjs`. It depends on the adapter as a normal npm package rather than on the in-repo
source; the integration workflow packs the adapter and installs the tarball, wired via `adapterPath` in `next.config.js`. Building the app runs the
real adapter integration (`next build` -> adapter `onBuildComplete`) and emits a
`.amplify/` deployment bundle (`deployment-manifest.json`, `static/`,
`compute/default/`).

## Build

```bash
npm install && npx next build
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
