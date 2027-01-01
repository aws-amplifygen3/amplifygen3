---
"@aws-amplifygen3/adapter-nodejs": patch
---

The dependency trace now packages relative ES module imports that carry a query, fragment or percent-escape (`./sales%20tax.mjs`), files that Vite's CommonJS server output reads through its interop code, and project files that short string literals name in your own JavaScript and TypeScript sources outside `node_modules`, which covers asset reads in minified code. Only a file that cannot parse as a module stops the trace, so a module whose only imports are top-level `await import()` no longer fails the build.
