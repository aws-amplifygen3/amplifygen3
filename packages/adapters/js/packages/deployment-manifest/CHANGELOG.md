# @aws-amplifygen3/deployment-manifest

## 0.1.2

### Patch Changes

- cbe6573: The hosting emulator serves `.mjs` and `.cjs` files as `application/javascript`; they were served as `application/octet-stream`, which browsers refuse for module scripts.

## 0.1.1

### Patch Changes

- cf663ae: The schema accepts the non-terminal `headers` route target kind from the Amplify deployment specification: a route that applies its `headers` map and lets routing continue. A `headers` route must carry a non-empty `headers` map, and a `headers` target is rejected as a route fallback. The hosting emulator evaluates these routes the way the router does: their headers accumulate across matching `headers` routes, the serving route's own headers win over them, and a route header appends to the origin's `Set-Cookie` instead of replacing it. A route whose condition fails and that has no fallback is now skipped instead of failing the request.

## 0.1.0

### Minor Changes

- 98c956b: Initial public release of the AWS Amplify Gen 3 framework adapters.
