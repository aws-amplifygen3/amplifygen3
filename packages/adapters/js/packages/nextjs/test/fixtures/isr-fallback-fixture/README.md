# Next.js ISR fallback integration fixture

An App Router app whose ISR pages render at build time and throw at runtime,
as when an upstream they read is down (issue #153). On a cache miss the
adapter must serve the build-time page instead of a 500.

Built in CI with the packed adapter (`npm run build` → `next build` with
`adapterPath`), then `scripts/output-tests/nextjs-isr-fallback.mjs` serves the
`.amplify` bundle through the hosting emulator and checks the failing ISR
pages answer 200 with the build-time page, while a healthy ISR page and a
failing dynamic page behave as before.
