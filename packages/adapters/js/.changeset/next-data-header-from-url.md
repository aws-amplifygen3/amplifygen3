---
"@aws-amplifygen3/adapter-nextjs": patch
---

Fixed `_next/data` handling in middleware.

- The compute now sets `x-nextjs-data` from the request URL. A page request that sends the header no longer gets its redirect returned as `x-nextjs-redirect`, and a data request that arrives without it (a plain GET of the JSON URL, for example) now does. A path counts as a data request only when `/_next/data/` follows the configured `basePath`.
- On a data request, `x-nextjs-redirect` carries the page path, matching `next start`, instead of the `/_next/data/<build>/....json` path.
- Middleware no longer sees these client-sent headers: `x-middleware-*` (except `x-middleware-prefetch`), `x-matched-path`, `x-now-route-matches`, `x-nextjs-data`, `x-next-resume-state-length` and `next-resume`. That covers the internal headers Next's own server strips. The adapter does not remove them from the request it forwards to the origin.
- The extra catch-all `_next/data` matcher is gone, so middleware runs on data URLs only when the app's own matcher covers them, as in Next.
