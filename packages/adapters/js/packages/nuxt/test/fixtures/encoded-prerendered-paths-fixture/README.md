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

Set `TEST_PUBLIC_LAYOUT=legacy` or `based` at both build and check time.
The fixture explicitly writes to `static/` or `static<base>/`, respectively.
CI covers legacy root and based root, `/app/`, `/a/b/` on both majors.
The checker reads expected files from the matching physical layout; it does
not fall back to another directory when a file is missing.

Local legacy `/app/` and `/a/b/` comparisons also exercise every alias, but
three raw-path controls retain a known cache miss. The full checker keeps
reporting those failures; these configurations are measured separately rather
than weakening that assertion to make CI green. Based-layout configurations
pass all controls.

The configured `/blog/100%-real` route intentionally causes a recoverable
Nitro prerender error (`failOnError: false`). The adapter must not turn that
into a fatal extraction error after the server has built. The raw and
percent-encoded spellings reach the SSR fallback in the local emulator only.
This does not claim that Nitro emits a prerendered file for the malformed URI.

On AWS, the CDN rejects the raw malformed escape with 400 before the app runs.
The percent-encoded spelling can return 404: its alias rewrites to a malformed
static key rather than reaching the SSR fallback. The local fallback assertions
are not a guarantee of that behavior on AWS. Skipping aliases for undecodable
configured routes is a separate follow-up; this fixture only requires the
adapter to preserve build success.
