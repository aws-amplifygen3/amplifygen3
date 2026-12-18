---
"@aws-amplifygen3/adapter-nuxt": patch
---

Route named catch-all server handlers (`server/api/files/[...path].ts`, Nitro route `/api/files/**:path`) directly to the server. The emitted route kept the parameter name as literal text and never matched, so requests reached the handler through a later route's fallback, and a `headers` route rule covering the path replaced headers the handler had set. A root-level named catch-all is still left to the catch-all route, so static files and prerendered pages are served first.
