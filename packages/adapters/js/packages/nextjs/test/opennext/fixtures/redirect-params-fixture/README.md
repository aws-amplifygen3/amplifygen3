# redirect-params-fixture (OpenNext path, Next.js < 16.2)

A minimal Pages Router app with i18n and `redirects()` rules whose
destinations use params, built with the published adapter CLI like
`../integration-test-fixture`. The platform router substitutes only `$N`
capture references, so the adapter rewrites each `:param`, and sends to the
compute what the router cannot reproduce: an absent optional param and a value
taken from `has`. `scripts/output-tests/nextjs-opennext-redirect-params.mjs`
requests each rule through the hosting emulator and checks the status and
`Location` that `next start` gives for the same build.
