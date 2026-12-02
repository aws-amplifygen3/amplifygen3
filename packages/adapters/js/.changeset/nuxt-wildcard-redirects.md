---
"@aws-amplifygen3/adapter-nuxt": patch
---

Let Nitro handle redirects whose destination ends in `/**` so it expands the request path and preserves query strings instead of returning a literal wildcard URL.
