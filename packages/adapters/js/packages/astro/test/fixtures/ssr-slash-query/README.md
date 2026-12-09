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

These are local emulator checks. Static slash redirects and the AWS path
normalization limitation are outside this SSR fix; this fixture does not
claim AWS verification or fix bare based-index routing.
