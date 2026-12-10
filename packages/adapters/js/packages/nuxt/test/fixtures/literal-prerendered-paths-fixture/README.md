# Literal prerendered paths

A prerendered URL is one path, even when it contains `*` or `**`. This fixture
prerenders `/stars/file*.html`, `/cors-stars/file*.html` (under a `cors` rule)
and `/wild/**`, next to ordinary files in `public/`.

Copy this fixture to a temporary Nuxt 3 or 4 app. Install Nuxt and the adapter's
locally packed tarball, then run `nuxt build`. Serve `.amplify` with the hosting
emulator.

Expect each prerendered URL to answer HTTP 200 with its prerendered HTML from a
static route that carries `Cache-Control: public, max-age=3600`. The files next
to them (`/stars/file-extra.html`, `/cors-stars/file-extra.html`,
`/wild/other.txt`, `/wild/sub/deep.txt`) must answer with their own bytes and
no `Cache-Control`, the same as the control files that match no pattern.

Before the fix, the prerendered URLs were compiled as globs: `file*.html` also
matched `file-extra.html`, and `/wild/**` matched everything under `/wild`, so
those files were served with the one-hour prerender cache policy.

The `literal-prerendered-paths` job in `nuxt-integration.yml` builds this
fixture with the packed adapter and runs
`scripts/output-tests/nuxt-literal-prerendered-paths.mjs`. The job archives the
output as a tar file because artifact uploads reject `*` in file names. The
fixture install uses `--legacy-peer-deps`, like the other Nuxt fixtures.
