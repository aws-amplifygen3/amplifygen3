---
"@aws-amplifygen3/adapter-astro": patch
---

On Astro 5.2+, delegate SSR trailing-slash normalization to Astro, preserving the request query and its method-specific redirect status instead of a fixed query-dropping 308.

Keep the existing hosting 308 on Astro 5.0/5.1 and undetected/prerelease versions, whose runtime cannot be assumed to normalize slash spellings.
