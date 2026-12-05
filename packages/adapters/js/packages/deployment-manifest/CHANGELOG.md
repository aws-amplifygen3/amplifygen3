# @aws-amplifygen3/deployment-manifest

## 1.0.0

### Major Changes

- First stable release, 1.0.0.

## 0.1.6

### Patch Changes

- Fix middleware `has` and `missing` conditions. Header and query values were matched as an unanchored search, so `v12x` matched `v(\d+)`. Cookie conditions never matched because the generated header key was `Cookie` and the router compares the lowercase `cookie`. Keys and values are now anchored like Next's `^value$`, header names are lowercased, and cookie values also match their quoted and percent-encoded forms. A header, query or host value the router's regex engine rejects now fails the build. The local emulator matches condition keys and values as regex searches, like the router.

  A `has` condition on a cookie whose value is a regex now runs middleware for any value of that cookie, and never reads other cookies. The router sees the raw `Cookie` header while Next matches the decoded value, so a regex such as `admin|owner` would skip middleware for `role=%61dmin`. A `missing` condition on a cookie with a regex value never skips middleware. A `missing` condition on a literal cookie value skips middleware when the first cookie with that name on a `cookie` header line holds the value (a duplicate split across two `cookie` lines can still skip it), in its quoted or percent-encoded form. Host conditions match case-insensitively, so a host value written with uppercase letters also matches its lowercase spelling, which Next does not. A cookie condition without a value matches a non-empty value, and its `missing` form uses the first cookie with that name.

  The exported `transformConditions` now returns anchored keys and throws when two conditions in one call land on the same key. Use `transformConditionEntries` for several conditions. A header repeated across lines is matched one line at a time by the router while Next matches the joined value, so a `missing` header condition can skip middleware where Next would run it.

- Fix request headers that middleware overwrites or deletes. An overwritten header reached the origin with both the client's value and the middleware's, and a deleted header was never removed. Overwrites now replace the value, and deletes remove it. Response headers that middleware sets now replace the origin's value instead of being added next to it. Headers the router owns are never edited. The local hosting emulator understands the `set` directive.

## 0.1.5

### Patch Changes

- Hardening from static analysis. The hosting emulator's image optimizer now resolves a remote image host once, refuses it unless every address is public unicast (loopback, private, link-local and carrier-grade NAT ranges, in IPv4, IPv6 and IPv4-mapped forms), connects to the vetted address rather than resolving the name again, and does not follow upstream redirects, matching the hosted optimizer; `AMPLIFY_EMULATOR_ALLOW_PRIVATE_IMAGE_HOSTS=1` lifts the refusal for a test that stands in a local server. Error-page filenames are fully escaped when turned into route patterns, and three string-trimming regular expressions on configuration values are replaced with linear scans.

## 0.1.4

### Patch Changes

- Each package now declares `repository`, `homepage` and `bugs` pointing at its directory in the `aws-amplifygen3/amplifygen3` repository, so the package page on npm links to its source and issue tracker. No code changes.

## 0.1.3

### Patch Changes

- The supported Node.js range is now `>=22`. Node 20 reached end of life in April 2026; the frameworks these adapters build (Astro 7 requires Node >= 22.12) and the hosting runtime that executes their output (Node 24) have both moved past it. Nothing changes for a build already running on Node 22 or later.

## 0.1.2

### Patch Changes

- The hosting emulator serves `.mjs` and `.cjs` files as `application/javascript`; they were served as `application/octet-stream`, which browsers refuse for module scripts.

## 0.1.1

### Patch Changes

- The schema accepts the non-terminal `headers` route target kind from the Amplify deployment specification: a route that applies its `headers` map and lets routing continue. A `headers` route must carry a non-empty `headers` map, and a `headers` target is rejected as a route fallback. The hosting emulator evaluates these routes the way the router does: their headers accumulate across matching `headers` routes, the serving route's own headers win over them, and a route header appends to the origin's `Set-Cookie` instead of replacing it. A route whose condition fails and that has no fallback is now skipped instead of failing the request.

## 0.1.0

### Minor Changes

- Initial public release of the AWS Amplify Gen 3 framework adapters.
