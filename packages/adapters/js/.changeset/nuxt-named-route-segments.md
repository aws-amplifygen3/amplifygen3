---
"@aws-amplifygen3/adapter-nuxt": patch
---

Match named Nitro route segments in route rules and server-handler routes while keeping concrete prerendered URLs literal.

Keep normalized trailing-slash requests for matched prerendered files on static routes instead of sending them to compute.

Validate every emitted Nuxt route source with the hosting platform's regex engine during manifest generation.
