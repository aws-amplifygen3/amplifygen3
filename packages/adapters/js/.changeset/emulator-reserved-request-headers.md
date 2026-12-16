---
"@aws-amplifygen3/deployment-manifest": patch
---

Make the hosting emulator drop middleware request-header edits that the hosting platform refuses: names starting with `x-amplify-`, `x-deployment-id`, `x-project-id`, and framing headers. Request-header `remove` now deletes only a value equal to the one given, as the platform does. Middleware that depends on either behaviour now fails locally instead of only after deployment.
