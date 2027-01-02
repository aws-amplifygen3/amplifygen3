---
"@aws-amplifygen3/adapter-nextjs": patch
---

Pin `@ast-grep/napi` to 0.51.4. The dependency was a range, so `npx @aws-amplifygen3/adapter-nextjs` installed 0.51.5 as soon as it was published. That version rejects rules the bundled OpenNext patches use, and builds of Next.js 15 apps failed with "`rule` is not configured correctly".
