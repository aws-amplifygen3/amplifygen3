---
"@aws-amplifygen3/adapter-nuxt": patch
---

Honor `swr: false` and `isr: false` under a broader caching rule. Nitro merges every route rule that matches a path, so an excluded route inherited the `s-maxage` directive the adapter stamps on a broader `swr` or `isr` rule, and the broad rule's manifest route also set it at the edge.

- An exclusion that a caching rule overlaps now sends `Cache-Control: private` from the compute, unless it sets its own. Exclusions no caching rule overlaps are left as written, and static files and prerendered pages under an exclusion are served as before.
- Compute routes made from `swr`/`isr` rules no longer carry `cache-control` in the deployment manifest, so the compute's merged value applies, including a more specific `swr` rule under a broader one. A `cache-control` that a page handler sets itself on such a route now reaches the viewer; before, the manifest value replaced it. Prerendered pages served as static files keep the directive.
- A computed `swr`/`isr` directive replaces a developer's own `cache-control` in any letter case, as the manifest did before. A headers-only `Cache-Control` that meets a caching rule merges under the same lowercase key.
- The build warns when a caching rule with a parameter or `*` segment outranks an overlapping `swr: false`/`isr: false` rule in Nitro's route matching, since those pages would still be cached.
