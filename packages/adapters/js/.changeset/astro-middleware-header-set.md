---
"@aws-amplifygen3/adapter-astro": patch
---

Fix header edits made by Astro middleware. A request or response header the middleware sets now replaces the existing value instead of being appended beside it, and a request header the middleware deletes is removed.
