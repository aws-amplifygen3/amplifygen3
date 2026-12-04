# Nested header-only rules

Copy this fixture to a temporary Nuxt 3 or 4 app. Install Nuxt and the adapter's
locally packed tarball, then run `nuxt build`. Serve `.amplify` with the hosting
emulator. `TEST_BASE=/app/` exercises an app base (default: `/`).

For both `/catalog/special` and `/reverse/special`, with the base prefixed when
configured, expect HTTP 200, `x-parent: parent`, `x-child: child`, and
`x-shared: child`. Check the trailing-slash spellings too. The two rule pairs
deliberately use opposite insertion orders. A non-prerendered path such as
`/catalog/ssr` should still inherit just the parent headers.

Before the fix, the catalog child headers are lost; reversing insertion order
keeps the child but loses the parent. The fix flattens fixed-prefix `/**`
header-only ancestors into their descendants and orders children first.

The `header-inheritance` job in `nuxt-integration.yml` now builds this fixture
at the root base with the packed adapter. The dedicated output test checks
both slash spellings of both pages: first matching static route, merged
headers, direct HTTP 200, and bytes identical to the prerendered HTML.
The fixture install uses `--legacy-peer-deps` to avoid npm's `edgesOut` failure
while resolving the Nuxt 3 peer dependency tree. The standard Nuxt fixture job
uses the same flag; other adapters are unchanged.
