# trailing-slash-fixture (OpenNext path, Next.js < 16.2)

A minimal App Router app with `trailingSlash: true`, built with the published
adapter CLI like `../integration-test-fixture`. The platform router forwards
`/about/` to the compute as `/about`, so the trailing-slash redirect must exist
only in the deployment manifest; a copy in the compute would redirect `/about`
back to `/about/` forever. `scripts/output-tests/nextjs-trailing-slash.mjs`
checks the emitted `.amplify/` for that.
