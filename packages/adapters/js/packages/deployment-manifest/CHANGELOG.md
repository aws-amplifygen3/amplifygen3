# @aws-amplifygen3/deployment-manifest

## 0.1.5

### Patch Changes

- ce75017: Hardening from static analysis. The hosting emulator's image optimizer now resolves a remote image host once, refuses it unless every address is public unicast (loopback, private, link-local and carrier-grade NAT ranges, in IPv4, IPv6 and IPv4-mapped forms), connects to the vetted address rather than resolving the name again, and does not follow upstream redirects, matching the hosted optimizer; `AMPLIFY_EMULATOR_ALLOW_PRIVATE_IMAGE_HOSTS=1` lifts the refusal for a test that stands in a local server. Error-page filenames are fully escaped when turned into route patterns, and three string-trimming regular expressions on configuration values are replaced with linear scans.

## 0.1.4

### Patch Changes

- 48ad1be: Each package now declares `repository`, `homepage` and `bugs` pointing at its directory in the `aws-amplifygen3/amplifygen3` repository, so the package page on npm links to its source and issue tracker. No code changes.

## 0.1.3

### Patch Changes

- 701736c: The supported Node.js range is now `>=22`. Node 20 reached end of life in April 2026; the frameworks these adapters build (Astro 7 requires Node >= 22.12) and the hosting runtime that executes their output (Node 24) have both moved past it. Nothing changes for a build already running on Node 22 or later.

## 0.1.2

### Patch Changes

- cbe6573: The hosting emulator serves `.mjs` and `.cjs` files as `application/javascript`; they were served as `application/octet-stream`, which browsers refuse for module scripts.

## 0.1.1

### Patch Changes

- cf663ae: The schema accepts the non-terminal `headers` route target kind from the Amplify deployment specification: a route that applies its `headers` map and lets routing continue. A `headers` route must carry a non-empty `headers` map, and a `headers` target is rejected as a route fallback. The hosting emulator evaluates these routes the way the router does: their headers accumulate across matching `headers` routes, the serving route's own headers win over them, and a route header appends to the origin's `Set-Cookie` instead of replacing it. A route whose condition fails and that has no fallback is now skipped instead of failing the request.

## 0.1.0

### Minor Changes

- 98c956b: Initial public release of the AWS Amplify Gen 3 framework adapters.
