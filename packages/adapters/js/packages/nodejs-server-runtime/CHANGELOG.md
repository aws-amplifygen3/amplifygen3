# @aws-amplifygen3/nodejs-server-runtime

## 1.0.1

### Patch Changes

- Enforce the total server readiness deadline, cancel probes on failure and pending retry timers, and reject responses arriving after the startup timeout. Let successful probe responses drain without aborting their bodies. Rebuild adapters that vendor the shared runtime to ship the fix.

## 1.0.0

### Major Changes

- First stable release, 1.0.0.

## 0.1.4

### Patch Changes

- Each package now declares `repository`, `homepage` and `bugs` pointing at its directory in the `aws-amplifygen3/amplifygen3` repository, so the package page on npm links to its source and issue tracker. No code changes.

## 0.1.3

### Patch Changes

- The supported Node.js range is now `>=22`. Node 20 reached end of life in April 2026; the frameworks these adapters build (Astro 7 requires Node >= 22.12) and the hosting runtime that executes their output (Node 24) have both moved past it. Nothing changes for a build already running on Node 22 or later.

## 0.1.2

### Patch Changes

- `bundleProxyEntrypoint` accepts `esmPackageJson`, which writes `"type": "module"` into the `package.json` beside the entrypoint (an existing manifest keeps its other fields), and names split chunks `.mjs` when the entrypoint is `.mjs`. Both stop Node's CommonJS-first reparse of an ESM `.js` file, which logged MODULE_TYPELESS_PACKAGE_JSON on every cold start. The output rename now also applies when only the extension differs from esbuild's default.

## 0.1.1

### Patch Changes

- `restoreForwardedHost()` uses the first value when `X-Forwarded-Host` carries a comma-separated list from several proxies.
- New export `restoreForwardedHost()`: subscribes to incoming requests and replaces `Host` with `X-Forwarded-Host`, the viewer's host, before the application reads the request. The Node.js and Next.js compute entrypoints use it instead of each carrying its own copy.

## 0.1.0

### Minor Changes

- Initial public release of the AWS Amplify Gen 3 framework adapters.
