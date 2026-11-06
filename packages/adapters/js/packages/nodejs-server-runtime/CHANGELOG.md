# @aws-amplifygen3/nodejs-server-runtime

## 0.1.2

### Patch Changes

- cbe6573: `bundleProxyEntrypoint` accepts `esmPackageJson`, which writes `"type": "module"` into the `package.json` beside the entrypoint (an existing manifest keeps its other fields), and names split chunks `.mjs` when the entrypoint is `.mjs`. Both stop Node's CommonJS-first reparse of an ESM `.js` file, which logged MODULE_TYPELESS_PACKAGE_JSON on every cold start. The output rename now also applies when only the extension differs from esbuild's default.

## 0.1.1

### Patch Changes

- 8d049a4: `restoreForwardedHost()` uses the first value when `X-Forwarded-Host` carries a comma-separated list from several proxies.
- d93d3f9: New export `restoreForwardedHost()`: subscribes to incoming requests and replaces `Host` with `X-Forwarded-Host`, the viewer's host, before the application reads the request. The Node.js and Next.js compute entrypoints use it instead of each carrying its own copy.

## 0.1.0

### Minor Changes

- 98c956b: Initial public release of the AWS Amplify Gen 3 framework adapters.
