# @aws-amplifygen3/adapter-nodejs

## 1.0.1

### Patch Changes

- Enforce the total server readiness deadline, cancel probes on failure and pending retry timers, and reject responses arriving after the startup timeout. Let successful probe responses drain without aborting their bodies. Rebuild adapters that vendor the shared runtime to ship the fix.
- Updated dependencies
  - @aws-amplifygen3/nodejs-server-runtime@1.0.1

## 1.0.0

### Major Changes

- First stable release, 1.0.0.

### Patch Changes

- Updated dependencies
  - @aws-amplifygen3/deployment-manifest@1.0.0
  - @aws-amplifygen3/nodejs-server-runtime@1.0.0

## 0.1.12

### Patch Changes

- A source file the dependency trace cannot read now fails the build and names the file. The trace reads JavaScript only, so a TypeScript file reached from the entrypoint, or a file with a syntax error, was packaged while the modules it imports were left out of the artifact; the build warned and exited 0, and the server failed at request time. Parse notes on files that carry no imports (a `LICENSE` read at runtime, a native addon, JSON) stay warnings.
- A TypeScript entrypoint (`.ts`, `.tsx`, `.mts` or `.cts`) is now rejected before the project build while dependency tracing is on, with a message that says to point the entrypoint at the compiled JavaScript (for example `dist/server.js`) or to pass `--no-trace`. Before, tracing kept the file but could not follow its imports, warned about a runtime-built path, and exited 0 with an artifact missing the modules the server imports, so the deploy succeeded and the server failed to start.
- Updated dependencies
  - @aws-amplifygen3/deployment-manifest@0.1.6

## 0.1.11

### Patch Changes

- Bumped the bundled `@vercel/nft` file tracer to 1.11.2.

## 0.1.10

### Patch Changes

- The package installs one command, `adapter-nodejs`, and the usage text now names it; before, the usage text said `amplify-nodejs`, which was never installed. When the project's own `build` script runs the adapter (`"build": "… && adapter-nodejs build …"`), the adapter no longer runs that script a second time, so every step before it runs once.

## 0.1.9

### Patch Changes

- The build error for more than one application server now says to deploy the API as its own Amplify app, instead of its own Amplify project.

## 0.1.8

### Patch Changes

- Bundled `@aws-amplifygen3/deployment-manifest` 0.1.5, which carries the hosting emulator's image-optimizer hardening: a remote image host is resolved once, refused unless every address is public unicast, connected to by the vetted address, and upstream redirects are not followed.

## 0.1.7

### Patch Changes

- Each package now declares `repository`, `homepage` and `bugs` pointing at its directory in the `aws-amplifygen3/amplifygen3` repository, so the package page on npm links to its source and issue tracker. No code changes.
- Updated dependencies
  - @aws-amplifygen3/nodejs-server-runtime@0.1.4
  - @aws-amplifygen3/deployment-manifest@0.1.4

## 0.1.6

### Patch Changes

- The supported Node.js range is now `>=22`. Node 20 reached end of life in April 2026; the frameworks these adapters build (Astro 7 requires Node >= 22.12) and the hosting runtime that executes their output (Node 24) have both moved past it. Nothing changes for a build already running on Node 22 or later.
- Updated dependencies
  - @aws-amplifygen3/nodejs-server-runtime@0.1.3
  - @aws-amplifygen3/deployment-manifest@0.1.3

## 0.1.5

### Patch Changes

- Bundled `@aws-amplifygen3/nodejs-server-runtime` 0.1.2 (compute roots declare ESM where all files are ESM) and `@aws-amplifygen3/deployment-manifest` 0.1.2.
- Updated dependencies
  - @aws-amplifygen3/deployment-manifest@0.1.2
  - @aws-amplifygen3/nodejs-server-runtime@0.1.2

## 0.1.4

### Patch Changes

- Bundled `@aws-amplifygen3/deployment-manifest` 0.1.1.
- Updated dependencies
  - @aws-amplifygen3/deployment-manifest@0.1.1

## 0.1.3

### Patch Changes

- The static directory is packaged as `.amplify/static` with `staticAssets: "static"`, whatever `--static-dir` or `static_directory` names. Previously the artifact kept the source name (for example `staticAssets: "dist"`), which deployed successfully but returned a CloudFront 404 for every static path, because hosting serves static assets only from `static`.

## 0.1.2

### Patch Changes

- README: "Dependency tracing" states that `fs` reads ship only when the path is statically evaluable; a path assembled from a variable is omitted without a warning.
- The compute entrypoint restores `Host` from `X-Forwarded-Host` through `restoreForwardedHost()` from `@aws-amplifygen3/nodejs-server-runtime`; behaviour is unchanged.
- Updated dependencies
  - @aws-amplifygen3/nodejs-server-runtime@0.1.1

## 0.1.1

### Patch Changes

- Requests now carry the public host and scheme the client used. The Node.js launcher sets `Host` from `X-Forwarded-Host`, and the Astro and SvelteKit runtimes build the request URL from `X-Forwarded-Proto` and `X-Forwarded-Host`, so absolute URLs and origin checks such as CSRF protection on form posts match the viewer's origin.
- A nested `adapter-nodejs build` run from the project's own build script now exits without packaging, so the project is packaged once. Dependency tracing no longer warns about packages that are not installed, such as optional dependencies loaded inside `try`/`catch`.

## 0.1.0

### Minor Changes

- Initial public release of the AWS Amplify Gen 3 framework adapters.

### Patch Changes

- Updated dependencies
  - @aws-amplifygen3/deployment-manifest@0.1.0
  - @aws-amplifygen3/nodejs-server-runtime@0.1.0
