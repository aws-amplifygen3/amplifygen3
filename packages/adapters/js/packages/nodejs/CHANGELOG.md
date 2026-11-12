# @aws-amplifygen3/adapter-nodejs

## 0.1.8

### Patch Changes

- Bundled `@aws-amplifygen3/deployment-manifest` 0.1.5, which carries the hosting emulator's image-optimizer hardening: a remote image host is resolved once, refused unless every address is public unicast, connected to by the vetted address, and upstream redirects are not followed.

## 0.1.7

### Patch Changes

- 48ad1be: Each package now declares `repository`, `homepage` and `bugs` pointing at its directory in the `aws-amplifygen3/amplifygen3` repository, so the package page on npm links to its source and issue tracker. No code changes.
- Updated dependencies [48ad1be]
  - @aws-amplifygen3/nodejs-server-runtime@0.1.4
  - @aws-amplifygen3/deployment-manifest@0.1.4

## 0.1.6

### Patch Changes

- 701736c: The supported Node.js range is now `>=22`. Node 20 reached end of life in April 2026; the frameworks these adapters build (Astro 7 requires Node >= 22.12) and the hosting runtime that executes their output (Node 24) have both moved past it. Nothing changes for a build already running on Node 22 or later.
- Updated dependencies [701736c]
  - @aws-amplifygen3/nodejs-server-runtime@0.1.3
  - @aws-amplifygen3/deployment-manifest@0.1.3

## 0.1.5

### Patch Changes

- Bundled `@aws-amplifygen3/nodejs-server-runtime` 0.1.2 (compute roots declare ESM where all files are ESM) and `@aws-amplifygen3/deployment-manifest` 0.1.2.
- Updated dependencies [cbe6573]
- Updated dependencies [cbe6573]
  - @aws-amplifygen3/deployment-manifest@0.1.2
  - @aws-amplifygen3/nodejs-server-runtime@0.1.2

## 0.1.4

### Patch Changes

- Bundled `@aws-amplifygen3/deployment-manifest` 0.1.1.
- Updated dependencies [cf663ae]
  - @aws-amplifygen3/deployment-manifest@0.1.1

## 0.1.3

### Patch Changes

- ee77314: The static directory is packaged as `.amplify/static` with `staticAssets: "static"`, whatever `--static-dir` or `static_directory` names. Previously the artifact kept the source name (for example `staticAssets: "dist"`), which deployed successfully but returned a CloudFront 404 for every static path, because hosting serves static assets only from `static`.

## 0.1.2

### Patch Changes

- 7820b68: README: "Dependency tracing" states that `fs` reads ship only when the path is statically evaluable; a path assembled from a variable is omitted without a warning.
- d93d3f9: The compute entrypoint restores `Host` from `X-Forwarded-Host` through `restoreForwardedHost()` from `@aws-amplifygen3/nodejs-server-runtime`; behaviour is unchanged.
- Updated dependencies [8d049a4]
- Updated dependencies [d93d3f9]
  - @aws-amplifygen3/nodejs-server-runtime@0.1.1

## 0.1.1

### Patch Changes

- 99df4e9: Requests now carry the public host and scheme the client used. The Node.js launcher sets `Host` from `X-Forwarded-Host`, and the Astro and SvelteKit runtimes build the request URL from `X-Forwarded-Proto` and `X-Forwarded-Host`, so absolute URLs and origin checks such as CSRF protection on form posts match the viewer's origin.
- 99df4e9: A nested `adapter-nodejs build` run from the project's own build script now exits without packaging, so the project is packaged once. Dependency tracing no longer warns about packages that are not installed, such as optional dependencies loaded inside `try`/`catch`.

## 0.1.0

### Minor Changes

- 98c956b: Initial public release of the AWS Amplify Gen 3 framework adapters.

### Patch Changes

- Updated dependencies [98c956b]
  - @aws-amplifygen3/deployment-manifest@0.1.0
  - @aws-amplifygen3/nodejs-server-runtime@0.1.0
