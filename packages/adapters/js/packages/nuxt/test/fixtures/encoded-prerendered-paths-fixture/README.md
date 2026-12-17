# Encoded prerendered paths

Build this fixture with the locally packed adapter and Nuxt 3 or 4, then run:

```sh
node /path/to/adapters/js/scripts/output-tests/nuxt-encoded-prerendered-paths.mjs .amplify
```

The checker verifies emitted file bytes, first-route selection, cache policy,
CORS, decoded-path rules and HEAD. A configured encoded URL verifies
that the configured route is decoded once, like Nitro's prerenderer.
The neighbouring public file must not acquire the prerender cache policy.
`REPRO_PRESET=node-server` builds the native comparison; `TEST_BASE` selects
the app base for local boundary checks.

The adapter recognises characters escaped by `encodeURI`, per-segment
`encodeURIComponent` and RFC 3986 component encoding, including mixed-case
escapes and partially encoded paths. It rewrites them to the emitted filename;
route-rule keys remain patterns. Aliases carry the existing decoded path's
hosting policy. This does not change how conflicting encoded/decoded rule keys
are resolved.

These are local hosting-emulator checks, not an AWS deployment test. The CI
job uses tar output to preserve literal `*` filenames, retaining the existing
Nuxt fixture installation workaround.

CI uses the root base. Local `/app/` comparisons also exercise the encoded
aliases, but the checker's raw-path controls expose an existing base-prefix
cache miss. Those unchanged raw-path results are reported separately in the PR.

The configured `/blog/100%-real` route intentionally causes a recoverable
Nitro prerender error (`failOnError: false`). The adapter must not turn that
into a fatal extraction error after the server has built. The build succeeds,
and raw and percent-encoded requests still reach the SSR fallback. This does
not claim that Nitro emits a prerendered file for the malformed URI.
