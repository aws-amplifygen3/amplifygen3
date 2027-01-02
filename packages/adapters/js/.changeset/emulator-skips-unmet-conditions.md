---
"@aws-amplifygen3/deployment-manifest": patch
---

The hosting emulator now skips a route whose condition is not met and continues with the next route, as the hosting platform does. It used to serve the route's `fallback` instead.
