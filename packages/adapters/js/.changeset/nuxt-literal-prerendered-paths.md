---
"@aws-amplifygen3/adapter-nuxt": patch
---

Match a prerendered URL that contains `*` or `**` literally. Concrete prerendered paths were compiled as glob patterns, so the static route for a page such as `/stars/file*.html` or `/docs/**` also captured the paths next to it or below it, and files there were served with the one-hour prerender cache policy. This applies to prerendered page routes and to the static routes emitted for prerendered files under `isr`, `swr` and `cors` rules. Route-rule keys keep their glob meaning.
