# kit3-fixture (SvelteKit 3)

A self-contained SvelteKit app that exercises the Amplify hosting capabilities of
the **published** `@aws-amplifygen3/adapter-sveltekit`. It depends on the adapter as a normal npm package rather than on the in-repo
source; the integration workflow packs the adapter and installs the tarball,
wired as `sveltekit({ adapter: adapter() })` in `vite.config.js`, since SvelteKit 3 has no `svelte.config.js`. Building the app (`vite build`)
runs the adapter's `adapt` hook and emits a `.amplify/` deployment bundle
(`deployment-manifest.json`, `static/`, `compute/default/`).

## Build

```bash
npm install && npx vite build
cat .amplify/deployment-manifest.json
```

## Capabilities exercised

| Capability       | Where                                    |
| ---------------- | ---------------------------------------- |
| Static page      | `/about` (`prerender = true`)            |
| SSR page         | `/ssr` (`prerender = false`)             |
| ISR              | `/products/[id]` (`setHeaders` s-maxage) |
| Redirects        | `/old-home` (308, `redirect()`)          |
| Custom headers   | via `setHeaders`                         |
| Server API route | `/api/hello`                             |

SvelteKit surfaces SSR/ISR/redirects through the compute server at runtime
rather than as per-route manifest entries; the manifest emits static,
prerendered, and compute catch-all routes.

The `.amplify/` bundle can be served with the deployment-manifest package's hosting
emulator (`hosting-emulator.js --output-dir .amplify`) to verify each capability
at the HTTP layer.

The `/cases/[slug]` route prerenders fixed values containing parentheses, an
asterisk and brackets. The shared `scripts/output-tests/sveltekit.mjs` checks
that each URL returns its own page, including encoded brackets, and that similar
but unlisted URLs return 404.

CI uploads the output inside `amplify-output.tar` to preserve the literal `*`
in prerendered filenames. Extract the tar file to inspect the `.amplify/` bundle.

## Custom application directory

Build with `TEST_APP_DIR=custom-assets npm run build` (or
`TEST_APP_DIR=internal/app npm run build`) to exercise a non-default `appDir`.
Serve the output with the hosting emulator and check that the JavaScript and CSS
URLs referenced by the home page return 200 from static assets.

CI builds both `_app` and `custom-assets`. The shared output test receives the
same `TEST_APP_DIR` as the build and checks every generated immutable JavaScript
asset over HTTP: status 200, immutable cache header and the exact built content.
Each matrix combination uploads a separately named artifact.
