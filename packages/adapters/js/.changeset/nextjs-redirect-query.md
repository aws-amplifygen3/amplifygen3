---
"@aws-amplifygen3/adapter-nextjs": patch
---

Keep the request's query string on `next.config` redirects on Next.js 16.2 and later. The router cannot append it to a redirect target, so these rules are now answered by the compute, where Next.js applies them. A rule whose `source` ends in `/` is still answered at the edge.
