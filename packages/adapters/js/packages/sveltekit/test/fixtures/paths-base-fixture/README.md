# paths.base reproduction (SvelteKit 3)

Copy this fixture to a temporary app, install SvelteKit 3, Svelte 5, Vite and
the matching Svelte Vite plugin, and install the adapter's locally packed tarball.
Run `vite build`, then serve `.amplify` with the deployment-manifest emulator.
Set `TEST_BASE=/nested/app` to exercise a nested base (default: `/app`).
Set `TEST_APP_DIR=custom-assets` to exercise a custom asset directory
(default: `_app`); an explicitly empty `TEST_BASE` exercises the root.

Under that base, check the SSR page, its JavaScript and CSS, `robots.txt`,
`about` (prerendered page) and `sitemap.xml` (prerendered endpoint). The counter
must hydrate and increment. Static files should live under `.amplify/static/app/`
for the default base; the about route rewrites to `/app/about.html`.

Before the fix the SSR and about pages return 200, but their client files,
`robots.txt` and `sitemap.xml` return 404 because the files were written without
the base prefix.

The `paths-base` job in `sveltekit-integration.yml` builds this SvelteKit 3
fixture with `TEST_BASE=/app` and both `_app` and `custom-assets`, using the
packed adapter and local dependencies.
`scripts/output-tests/sveltekit-paths-base.mjs` serves the generated output and
checks every client file's bytes, immutable caching, robots.txt, sitemap.xml,
the prerendered about page, literal and URL-encoded special-character pages,
near-miss 404s, and a 404 for unprefixed `/robots.txt`.
Output artifacts are tar archives so literal `*` and `[]` filenames survive
upload and download.
The standard SvelteKit 2 and 3 jobs continue to cover the empty base.
