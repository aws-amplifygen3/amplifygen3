# @aws-amplifygen3/adapter-nuxt

## 0.1.5

### Patch Changes

- 48ad1be: Each package now declares `repository`, `homepage` and `bugs` pointing at its directory in the `aws-amplifygen3/amplifygen3` repository, so the package page on npm links to its source and issue tracker. No code changes.
- Updated dependencies [48ad1be]
  - @aws-amplifygen3/deployment-manifest@0.1.4

## 0.1.4

### Patch Changes

- 701736c: The supported Node.js range is now `>=22`. Node 20 reached end of life in April 2026; the frameworks these adapters build (Astro 7 requires Node >= 22.12) and the hosting runtime that executes their output (Node 24) have both moved past it. Nothing changes for a build already running on Node 22 or later.
- Updated dependencies [701736c]
  - @aws-amplifygen3/deployment-manifest@0.1.3

## 0.1.3

### Patch Changes

- cc6fac4: Server handlers (`server/api/**`, `server/routes/**`) get their own compute routes, emitted before any `routeRules`-derived route. Previously a `"/**": { headers }` rule placed them behind a static-first route, so they were reached through the fallback and lost their query string.

## 0.1.2

### Patch Changes

- 7820b68: A `routeRules` entry that only sets `headers` no longer routes its paths to the compute. It now serves like the catch-all, static first with a compute fallback, and adds its headers. A `"/**": { headers }` rule had sent every prerendered page and `public/` asset to the Nitro server, which answered 502/503 for them.

## 0.1.1

### Patch Changes

- 7a0d33b: Nitro's "You can preview this build using …" line now names `index.js`, the entry the preset's compiled hook produces and the manifest declares, instead of the inherited `index.mjs` that no longer exists after the build.

## 0.1.0

### Minor Changes

- 98c956b: Initial public release of the AWS Amplify Gen 3 framework adapters.

### Patch Changes

- Updated dependencies [98c956b]
  - @aws-amplifygen3/deployment-manifest@0.1.0
