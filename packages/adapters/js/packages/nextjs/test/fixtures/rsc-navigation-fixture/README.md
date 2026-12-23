# rsc-navigation-fixture (Next.js >= 16.2)

A small App Router app of fully static pages, built with the published adapter
like `../integration-test-fixture`. A client-side navigation fetches the target
page's URL with an `RSC: 1` header and only accepts a flight payload
(`text/x-component`); an HTML answer makes the browser reload the page.
`scripts/output-tests/nextjs-rsc-navigation.mjs` serves the emitted `.amplify/`
with the hosting emulator and checks that navigations, segment prefetches and
document requests to the same URLs each get the right response.

The pages cover the shapes whose routes or payload names differ: the root page,
a page with its own layout, and a `generateStaticParams` page. `/isr` revalidates,
so the compute answers its RSC requests, as before.

The nextjs-integration workflow builds it a second time with
`RSC_FIXTURE_BASE_PATH=/docs` and `RSC_FIXTURE_TRAILING_SLASH=true`.
