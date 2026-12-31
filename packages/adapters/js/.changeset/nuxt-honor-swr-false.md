---
"@aws-amplifygen3/adapter-nuxt": patch
---

Honor `swr: false` and `isr: false` under a broader caching rule. Nitro merges every route rule that matches a path, so an excluded route inherited the `s-maxage` directive the adapter stamps on a broader `swr` or `isr` rule and was cached anyway. Excluded routes now send `Cache-Control: private, no-store` unless they set their own, and are listed before caching routes in the deployment manifest.
