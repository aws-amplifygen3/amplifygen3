# @aws-amplifygen3/adapter-nuxt

## 1.0.5

### Patch Changes

- Raise the compute bundle size check from 250 MB to 512 MB, the hosting platform's limit for a compute bundle.
- Honor `swr: false` and `isr: false` under a broader caching rule. Nitro merges every route rule that matches a path, so an excluded route inherited the `s-maxage` directive the adapter stamps on a broader `swr` or `isr` rule, and the broad rule's manifest route also set it at the edge.

  - An exclusion that a caching rule overlaps now sends `Cache-Control: private` from the compute, unless it sets its own. Exclusions no caching rule overlaps are left as written, and static files and prerendered pages under an exclusion are served as before.
  - Compute routes made from `swr`/`isr` rules no longer carry `cache-control` in the deployment manifest, so the compute's merged value applies, including a more specific `swr` rule under a broader one. A `cache-control` that a page handler sets itself on such a route now reaches the viewer; before, the manifest value replaced it. Prerendered pages served as static files keep the directive.
  - A computed `swr`/`isr` directive replaces a developer's own `cache-control` in any letter case, as the manifest did before. A headers-only `Cache-Control` that meets a caching rule merges under the same lowercase key.
  - The build warns when a caching rule with a parameter or `*` segment outranks an overlapping `swr: false`/`isr: false` rule in Nitro's route matching, since those pages would still be cached.

## 1.0.4

### Patch Changes

- Write Nitro public output under the app base so client assets, prerendered pages and public files use ordinary static routes, including generated sites.
- Route named catch-all server handlers (`server/api/files/[...path].ts`, Nitro route `/api/files/**:path`) directly to the server. The emitted route kept the parameter name as literal text and never matched, so requests reached the handler through a later route's fallback, and a `headers` route rule covering the path replaced headers the handler had set. A root-level named catch-all is still left to the catch-all route, so static files and prerendered pages are served first.

## 1.0.3

### Patch Changes

- Match named Nitro route segments in route rules and server-handler routes while keeping concrete prerendered URLs literal.

  Keep normalized trailing-slash requests for matched prerendered files on static routes instead of sending them to compute.

  Validate every emitted Nuxt route source with the hosting platform's regex engine during manifest generation.

- Preserve header inheritance and child overrides for nested fixed-prefix header-only route rules.

## 1.0.2

### Patch Changes

- Let Nitro handle redirects whose destination ends in `/**` so it expands the request path and preserves query strings instead of returning a literal wildcard URL.

## 1.0.1

### Patch Changes

- Log server-side render failures. A page that throws during server rendering answered 500 while the runtime log showed nothing, because Nitro only logs errors it considers unhandled or fatal. The preset now registers a Nitro plugin that logs every other 5xx from the `error` hook with the request method, path and status, without duplicating the lines Nitro already writes.
- Serve prerendered pages from the static output even when an `isr`, `swr` or `cors` route rule matches them. Pages the prerenderer wrote (for example ones reached through `nitro.prerender.crawlLinks`) were routed to the server, which does not serve prerendered files, so those requests failed after a successful deploy. Each such page and its `_payload.json` now gets a static route that carries the rule's cache-control or CORS headers; paths under the rule without a prerendered file still reach the server.

## 1.0.0

### Major Changes

- First stable release, 1.0.0.

### Patch Changes

- Updated dependencies
  - @aws-amplifygen3/deployment-manifest@1.0.0

## 0.1.5

### Patch Changes

- Each package now declares `repository`, `homepage` and `bugs` pointing at its directory in the `aws-amplifygen3/amplifygen3` repository, so the package page on npm links to its source and issue tracker. No code changes.
- Updated dependencies
  - @aws-amplifygen3/deployment-manifest@0.1.4

## 0.1.4

### Patch Changes

- The supported Node.js range is now `>=22`. Node 20 reached end of life in April 2026; the frameworks these adapters build (Astro 7 requires Node >= 22.12) and the hosting runtime that executes their output (Node 24) have both moved past it. Nothing changes for a build already running on Node 22 or later.
- Updated dependencies
  - @aws-amplifygen3/deployment-manifest@0.1.3

## 0.1.3

### Patch Changes

- Server handlers (`server/api/**`, `server/routes/**`) get their own compute routes, emitted before any `routeRules`-derived route. Previously a `"/**": { headers }` rule placed them behind a static-first route, so they were reached through the fallback and lost their query string.

## 0.1.2

### Patch Changes

- A `routeRules` entry that only sets `headers` no longer routes its paths to the compute. It now serves like the catch-all, static first with a compute fallback, and adds its headers. A `"/**": { headers }` rule had sent every prerendered page and `public/` asset to the Nitro server, which answered 502/503 for them.

## 0.1.1

### Patch Changes

- Nitro's "You can preview this build using …" line now names `index.js`, the entry the preset's compiled hook produces and the manifest declares, instead of the inherited `index.mjs` that no longer exists after the build.

## 0.1.0

### Minor Changes

- Initial public release of the AWS Amplify Gen 3 framework adapters.

### Patch Changes

- Updated dependencies
  - @aws-amplifygen3/deployment-manifest@0.1.0
