# Next.js PPR integration fixture

A Next.js 16 app with `cacheComponents: true`, the default `create-next-app`
produces. Every page is partially prerendered: a static shell built at build
time, with dynamic holes (`headers()`, `cookies()`) resumed on each request
from the page's postponed state.

Built in CI with the packed adapter (`npm run build` → `next build` with
`adapterPath`), then `scripts/output-tests/nextjs-ppr.mjs` serves the
`.amplify` bundle through the hosting emulator and asserts the PPR pages
render with 200 and carry both the shell and the resumed hole.
