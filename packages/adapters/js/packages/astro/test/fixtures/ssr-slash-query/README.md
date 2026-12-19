# SSR slash query preservation

Build with the locally packed adapter, matching `TEST_SLASH` and `TEST_BASE`
at build and check time, then run:

```sh
TEST_SLASH=always TEST_BASE=/ node /path/to/adapters/js/scripts/output-tests/astro-ssr-slash-query.mjs .amplify
```

The checker covers both SSR spellings with GET, HEAD and POST, repeated and
encoded query values, an empty query, POST body preservation, and a middleware
response header. Static pages, an explicit 302, a public file and an endpoint
are controls. Based runs also check the outside-base boundary.

When testing Astro 5.0/5.1, also set `TEST_LEGACY_REDIRECT=true` at check
time: the hosting 308 (including its query loss) is intentionally retained.
For Astro 5.0/5.1/5.2, set `TEST_EARLY_ASTRO=true` at check time so the endpoint
control uses the slash spelling required by those versions. HEAD and JSON POST
use a JSON content type to avoid the early framework's form CSRF check.

These are local emulator checks. Static slash redirects and the AWS path
normalization limitation are outside this SSR fix; this fixture does not
claim AWS verification or fix bare based-index routing.

Set `TEST_MIDDLEWARE_MODE=edge` at both build and check time to exercise the
hosting 308 retained for edge middleware, including its existing query loss.
The default is `classic`. The checker inspects `x-query-middleware-path` and
`x-query-render-path`: classic redirects before user middleware, while edge
middleware still observes the alternate spelling before the hosting redirect.
Following that redirect reaches middleware and rendering at the canonical path.
The `ignore` policy keeps both spellings as compute routes in either mode.
