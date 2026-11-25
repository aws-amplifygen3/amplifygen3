---
"@aws-amplifygen3/adapter-nuxt": patch
---

Serve prerendered pages from the static output even when an `isr`, `swr` or `cors` route rule matches them. Pages the prerenderer wrote (for example ones reached through `nitro.prerender.crawlLinks`) were routed to the server, which does not serve prerendered files, so those requests failed after a successful deploy. Each such page and its `_payload.json` now gets a static route that carries the rule's cache-control or CORS headers; paths under the rule without a prerendered file still reach the server.
