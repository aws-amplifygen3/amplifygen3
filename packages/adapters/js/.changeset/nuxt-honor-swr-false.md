---
"@aws-amplifygen3/adapter-nuxt": patch
---

Honor `swr: false` and `isr: false` under a broader caching rule. Nitro merges every route rule that matches a path, so an excluded route inherited the `s-maxage` directive the adapter stamps on a broader `swr` or `isr` rule, and the broad rule's manifest route also set it at the edge. Excluded routes now send `Cache-Control: private` unless they set their own, and compute routes made from `swr`/`isr` rules no longer carry `cache-control` in the deployment manifest, so the origin's merged value applies. Prerendered pages served as static files keep the directive.
