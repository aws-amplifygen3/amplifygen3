---
"@aws-amplifygen3/adapter-nextjs": patch
---

Serve an ISR page's build-time prerender, or the last successful render on the same instance, when its render fails on an edge cache miss, instead of returning a 500. The fallback response keeps the page's cache tags, is cached at the edge for at most 30 seconds, and carries an `amplify-isr-fallback` header. Successful renders are unchanged.
