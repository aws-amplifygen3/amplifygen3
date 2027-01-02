---
"@aws-amplifygen3/adapter-nextjs": patch
---

Fix Next.js 15 builds failing with "`rule` is not configured correctly. field requires stopBy: neighbor".

`@ast-grep/napi` 0.51.5 rejects rules that the OpenNext patches use, and the adapter's version range installed it as soon as it was published. The adapter now depends on exactly 0.51.4.
