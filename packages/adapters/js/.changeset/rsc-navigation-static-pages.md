---
"@aws-amplifygen3/adapter-nextjs": patch
---

Serve App Router client navigations and prefetches to fully static pages from their prerendered flight payloads instead of the page's HTML, so links navigate client-side instead of reloading the page. A request with `RSC: 1` now gets the page's `.rsc` payload as `text/x-component`, and a segment prefetch gets its prerendered segment, with the headers Next.js sends. When these per-page routes would push a large site's routes past the hosting platform's size limit, the build sends segment prefetches, and then all RSC requests, to the compute instead, and logs a warning. On the OpenNext path (Next.js 15) one route sends these requests to the compute. The root page's routes now match its own URL under `basePath` (`/docs`) and with `trailingSlash` (`/`); before, they matched only `/docs/` or `//`.
