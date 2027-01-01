# @aws-amplifygen3/adapter-astro

## 1.0.3

### Patch Changes

- Raise the compute bundle size check from 250 MB to 512 MB, the hosting platform's limit for a compute bundle.

## 1.0.2

### Patch Changes

- Enforce the total server readiness deadline, cancel probes on failure and pending retry timers, and reject responses arriving after the startup timeout. Let successful probe responses drain without aborting their bodies. Rebuild adapters that vendor the shared runtime to ship the fix.
- Updated dependencies
  - @aws-amplifygen3/nodejs-server-runtime@1.0.1

## 1.0.1

### Patch Changes

- Fix header edits made by Astro middleware. A request or response header the middleware sets now replaces the existing value instead of being appended beside it, and a request header the middleware deletes is removed.

## 1.0.0

### Major Changes

- First stable release, 1.0.0.

### Patch Changes

- Updated dependencies
  - @aws-amplifygen3/deployment-manifest@1.0.0
  - @aws-amplifygen3/nodejs-server-runtime@1.0.0

## 0.1.13

### Patch Changes

- Updated the bundled `@aws-amplifygen3/deployment-manifest` to 0.1.6, which fixes middleware `has` and `missing` conditions: header and query values are anchored, header names are lowercased, and cookie conditions match the lowercase `cookie` header.
- Updated dependencies
  - @aws-amplifygen3/deployment-manifest@0.1.6

## 0.1.12

### Patch Changes

- The file tracer bundled into the build step is updated to `@vercel/nft` 1.x, which drops the vulnerable `glob` and `minimatch` versions it carried.

## 0.1.11

### Patch Changes

- The cache handlers read the deployment identity and API location from the platform environment variables `AMPLIFY_APP_NAME`, `AMPLIFY_ENVIRONMENT_NAME`, `AMPLIFY_DEPLOYMENT_ID` and, where set, `AMPLIFY_API_ENDPOINT`. The previous names (`AMPLIFY_PROJECT_NAME`, `AMPLIFY_CP_DEPLOYMENT_ID`, `AMPLIFY_DP_BASE_URL`) are no longer read. The cache invalidation endpoint is `https://amplifygen3.<AWS_REGION>.api.aws` unless `AMPLIFY_API_ENDPOINT` overrides it. The Astro cache provider's runtime option `dpBaseUrl` is renamed `apiEndpoint`; the adapter never set it, so only a project that wires `cache.provider` by hand is affected.

## 0.1.10

### Patch Changes

- Headers that Astro middleware sets now replace the existing value instead of adding a second copy: a response header replaces the value the page sends, and a changed request header replaces the incoming value. Set-Cookie is still appended.

## 0.1.9

### Patch Changes

- Edge middleware on Astro 7: a rewrite from an earlier handler in a `sequence()` chain (`next("/path")`) now reaches the later handlers with the rewritten request, its params and route template, as it already did on Astro 5 and 6. Astro 7 looks the rewrite up through the request state rather than the pipeline, and without it the whole chain answered 500 ("FetchState not found on APIContext").
- Hardening from static analysis. The hosting emulator's image optimizer now resolves a remote image host once, refuses it unless every address is public unicast (loopback, private, link-local and carrier-grade NAT ranges, in IPv4, IPv6 and IPv4-mapped forms), connects to the vetted address rather than resolving the name again, and does not follow upstream redirects, matching the hosted optimizer; `AMPLIFY_EMULATOR_ALLOW_PRIVATE_IMAGE_HOSTS=1` lifts the refusal for a test that stands in a local server. Error-page filenames are fully escaped when turned into route patterns, and three string-trimming regular expressions on configuration values are replaced with linear scans.
- Updated dependencies
  - @aws-amplifygen3/deployment-manifest@0.1.5

## 0.1.8

### Patch Changes

- Each package now declares `repository`, `homepage` and `bugs` pointing at its directory in the `aws-amplifygen3/amplifygen3` repository, so the package page on npm links to its source and issue tracker. No code changes.
- Updated dependencies
  - @aws-amplifygen3/nodejs-server-runtime@0.1.4
  - @aws-amplifygen3/deployment-manifest@0.1.4

## 0.1.7

### Patch Changes

- The compute bundle's `node_modules` are now assembled from a file trace of the server output rather than from each imported package's declared dependency tree. For an Astro 7 app the declared tree of `astro` is its build toolchain (vite, rolldown, shiki, esbuild), and the import that pulled it in was a line quoted inside Astro's own error text: a two-page app shipped a 233 MB compute bundle, 315 MB on a host with more platform binaries installed, past the 250 MB limit. The same app now ships 32 MB. A package the trace reaches is copied file by file plus its native and WebAssembly artifacts (sharp's wasm fallback loads its `.wasm` by a computed name); a package the server output names but the trace could not reach is still copied with its declared tree; `astro` and this adapter are never copied, as the framework's runtime is compiled into the server chunks and both run only at build time. A server import that is not installed still warns once.
- The supported Node.js range is now `>=22`. Node 20 reached end of life in April 2026; the frameworks these adapters build (Astro 7 requires Node >= 22.12) and the hosting runtime that executes their output (Node 24) have both moved past it. Nothing changes for a build already running on Node 22 or later.
- Updated dependencies
  - @aws-amplifygen3/nodejs-server-runtime@0.1.3
  - @aws-amplifygen3/deployment-manifest@0.1.3

## 0.1.6

### Patch Changes

- Bundled `@aws-amplifygen3/nodejs-server-runtime` 0.1.2 (compute roots declare ESM where all files are ESM) and `@aws-amplifygen3/deployment-manifest` 0.1.2.
- Updated dependencies
  - @aws-amplifygen3/deployment-manifest@0.1.2
  - @aws-amplifygen3/nodejs-server-runtime@0.1.2

## 0.1.5

### Patch Changes

- Bundled `@aws-amplifygen3/deployment-manifest` 0.1.1.
- Updated dependencies
  - @aws-amplifygen3/deployment-manifest@0.1.1

## 0.1.4

### Patch Changes

- Astro 6 and later use `entrypointResolution: "auto"` with a dedicated server entry, which removes the deprecation warning and the `IMPORT_IS_UNDEFINED` warning on every build; Astro 5 keeps the `createExports` entry. The unused zip bundler and its `archiver` dependency are gone, which clears the `glob` advisory (GHSA-3g3m-2fjr-6pw4) from `npm audit` in consuming projects.

## 0.1.3

### Patch Changes

- The render compute now warns, once per route, when a response is marked cacheable (`s-maxage` > 0, as `Astro.cache.set()` emits) but also sets a cookie. The edge cache does not store responses that set cookies, so such a route renders on every request; previously the only sign was `x-amplify-cache: Miss` on every response.
- With `middlewareMode: "edge"`, the app's middleware now runs once per request, in the middleware compute. Astro keeps the middleware wired into the server bundle even in edge mode, so the render compute ran it a second time: headers were set twice, `Set-Cookie` was duplicated, and any side effect repeated. The render compute's copy of the middleware module is now replaced with a pass-through, and the build fails if Astro reports a middleware module outside `dist/server/`.
- Bundling the compute's `node_modules` no longer prints a warning for every optional package that is not installed. A dependency is optional when the package declaring it says so (`optionalDependencies`, or a peer marked `optional` in `peerDependenciesMeta`), or when only the import scan of copied third-party code found it. Those are now reported as one summary line, while a missing required package still warns, once. An Astro 7 app using unstorage and `@supabase/server` went from 273 warnings to none under npm, and from 268 to 1 under pnpm. Dependencies are also resolved from the package that declares them before the app root, so under pnpm a package's unhoisted dependencies (e.g. `@astrojs/internal-helpers` for `astro`) are bundled instead of being skipped.
- Updated dependencies
  - @aws-amplifygen3/nodejs-server-runtime@0.1.1

## 0.1.2

### Patch Changes

- A page Astro reports in a route's `distURL` but does not write — an i18n `fallback` page whose path is owned by a real `src/pages/<locale>/` file, which Astro skips with "conflicts with higher priority route" — is no longer registered. Previously the static copy step failed the whole build with `ENOENT` for that file; the owning route is served by the compute as it already was.

## 0.1.1

### Patch Changes

- Requests now carry the public host and scheme the client used. The Node.js launcher sets `Host` from `X-Forwarded-Host`, and the Astro and SvelteKit runtimes build the request URL from `X-Forwarded-Proto` and `X-Forwarded-Host`, so absolute URLs and origin checks such as CSRF protection on form posts match the viewer's origin.

## 0.1.0

### Minor Changes

- Initial public release of the AWS Amplify Gen 3 framework adapters.

### Patch Changes

- Updated dependencies
  - @aws-amplifygen3/deployment-manifest@0.1.0
  - @aws-amplifygen3/nodejs-server-runtime@0.1.0
