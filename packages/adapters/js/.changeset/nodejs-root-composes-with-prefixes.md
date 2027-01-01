---
"@aws-amplifygen3/adapter-nodejs": minor
---

`contributeServer` accepts a root route (`"/"`) declared alongside prefix routes when the server fronts the caller's static output, so the caller can put the prefix routes before its static routes and the root route after them. The `adapter-nodejs build` command and `packageServer` still reject that combination, and nested prefixes such as `/api` with `/api/v1` are still a conflict.
