# Public output under an app base

Build this fixture with the locally packed adapter and Nuxt 3 or 4, then run:

```sh
TEST_BASE=/app/ npm run build
TEST_BASE=/app/ TEST_BUILD_COMMAND=build node /path/to/adapters/js/scripts/output-tests/nuxt-based-client-assets.mjs .amplify
```

For static output, use `npm run generate` and `TEST_BUILD_COMMAND=generate`.
Use the same `TEST_BASE` at build and check time. CI covers both majors, both
commands, and `/`, `/app/`, `/a/b/`.

Public output is stored at `static/<base>/`: assets, prerendered pages,
payloads and public files. The manifest keeps ordinary static targets. The
checker verifies the physical layout, the HTML's actual client entry, every
emitted JavaScript/CSS/JSON asset's bytes, MIME and immutable caching, repeated
GET and HEAD requests, and ten concurrent requests across the client files.
It also checks page/payload/public bytes, missing assets, outside-base URLs,
and a non-prerendered SSR page for `build`. `generate` must not declare compute.

The script measures local hosting output. Any AWS validation is recorded
separately in the PR; CI does not deploy resources. Custom `buildAssetsDir`
and CDN behavior are not added or claimed by this fixture.
