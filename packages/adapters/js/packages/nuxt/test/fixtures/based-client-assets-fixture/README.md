# Based client assets

Build with the locally packed adapter and Nuxt 3 or 4, then run:

```sh
TEST_BASE=/app/ node /path/to/adapters/js/scripts/output-tests/nuxt-based-client-assets.mjs .amplify
```

Use the same `TEST_BASE` at build and check time. CI builds both majors at the
root and under `/app/`. The checker fetches the HTML's actual client entry and
every emitted JavaScript, CSS and JSON client asset, checking file bytes, MIME
type, immutable caching and HEAD. It also checks a missing asset and an
outside-base request. These are local hosting-emulator checks, not AWS results.

The scope is the default `/_nuxt` client asset route. Other public/prerendered
base-path behavior, custom `buildAssetsDir` and CDN routing are not changed.
