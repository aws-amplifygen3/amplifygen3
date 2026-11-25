---
"@aws-amplifygen3/adapter-nextjs": patch
---

Fix two middleware compute failures that surfaced only at runtime, as a 500 on every matched path after a successful deploy:

- A `proxy.ts` (or a Node-runtime `middleware.ts`) compiled to CommonJS could be parsed as an ES module when the bundler's trace did not include the build output's `package.json`. The compute now declares the CommonJS scope for the build output tree itself.
- In a monorepo, the edge middleware chunks were written beside the middleware compute instead of inside it, so `server.mjs` could not find them. Asset paths that would leave the compute directory are now placed relative to the build output directory, the same layout a single-package app gets.
