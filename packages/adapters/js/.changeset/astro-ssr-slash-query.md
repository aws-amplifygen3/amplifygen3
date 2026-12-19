---
"@aws-amplifygen3/adapter-astro": patch
---

On Astro 5.2+ in classic middleware mode, delegate SSR trailing-slash normalization to Astro, preserving the request query and its method-specific redirect status instead of a fixed query-dropping 308.

Keep the existing hosting 308 on Astro 5.0/5.1 and undetected/prerelease versions, whose runtime cannot be assumed to normalize slash spellings.

With edge middleware, keep the hosting 308 and its existing query loss. Edge middleware still runs before routing, so retaining the redirect does not make it see only the canonical URL.
