---
"@aws-amplifygen3/adapter-astro": patch
---

Delegate SSR trailing-slash normalization to Astro, preserving the request query and its method-specific redirect status instead of a fixed query-dropping 308.
