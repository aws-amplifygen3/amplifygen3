# @aws-amplifygen3/adapter-nextjs

## 1.1.3

### Patch Changes

- Fix Next.js 15 builds failing with "`rule` is not configured correctly. field requires stopBy: neighbor".

  `@ast-grep/napi` 0.51.5 rejects rules that the OpenNext patches use, and the adapter's version range installed it as soon as it was published. The adapter now depends on exactly 0.51.4.

## 1.1.2

### Patch Changes

- Fix deployments failing with "Routing rules contain N rule(s) the edge would not serve" for sites with about 10 or more prerendered pages, a regression in 1.1.1.

  1.1.1 sends a prerendered page's generated file names (such as `/about.html`) to the server through rules that list every file. Those rules are too large for the hosting platform's routing rule limit, so it rejects the deployment. One short rule placed just before the static catch-all now sends those file names to the server, so the routes no longer grow with the number of pages. Page URLs are still served from static assets.

- Raise the compute bundle size check from 250 MB to 512 MB, the hosting platform's limit for a compute bundle.
- Run middleware on server-action redirects. Next.js renders an app-relative redirect from a server action with an in-process request to the compute's own address, which skipped the middleware the platform runs before routing. The redirect now goes through the public host, so middleware runs on it, as it does on other platforms.

## 1.1.1

### Patch Changes

- Enforce the total server readiness deadline, cancel probes on failure and pending retry timers, and reject responses arriving after the startup timeout. Let successful probe responses drain without aborting their bodies. Rebuild adapters that vendor the shared runtime to ship the fix.
- Answer requests for a prerendered page's generated file name (such as `/about.html`) from the server, as Next.js does.

  On Next.js 16.2 and later, write a literal `/index` page to its own file so it no longer replaces the root page.

## 1.1.0

### Minor Changes

- **Action needed if your `open-next.config.ts` imports `@opennextjs/aws`** (Next.js 15, adapter declared in your app's dependencies): add `@opennextjs/aws` to your app's devDependencies, at the version the adapter runs, which the build error prints:

  ```bash
  npm install --save-dev @opennextjs/aws@<version>
  ```

  Before this release, that import worked only because the adapter installed `@opennextjs/aws` into your app as a side effect. The build now stops with this instruction instead of failing with a bare `Cannot find module` error. Apps without such an import, and apps built with the default `npx @aws-amplifygen3/adapter-nextjs` command, need no change.

  The adapter now installs only its platform-binary dependencies (esbuild, @ast-grep/napi). The packages it vendors into its bundle are no longer installed a second time, so `npx @aws-amplifygen3/adapter-nextjs` no longer installs a separate copy of Next.js: the install drops from about 517 MB and 257 packages to about 84 MB and 5 packages.

### Patch Changes

- The `open-next.config.ts` preflight check no longer stops a build over a type-only import of `@opennextjs/aws` (`import type`, `export type`, or named imports that are all marked `type`). Compiling the config erases those imports, so an app that turns off Next.js's type check built with them before and builds again. Value imports are still checked.

## 1.0.2

### Patch Changes

- Fix two middleware compute failures that surfaced only at runtime, as a 500 on every matched path after a successful deploy:

  - A `proxy.ts` (or a Node-runtime `middleware.ts`) compiled to CommonJS could be parsed as an ES module when the bundler's trace did not include the build output's `package.json`. The compute now declares the CommonJS scope for the build output tree itself.
  - In a monorepo, the edge middleware chunks were written beside the middleware compute instead of inside it, so `server.mjs` could not find them. Asset paths that would leave the compute directory are now placed relative to the build output directory, the same layout a single-package app gets.

## 1.0.1

### Patch Changes

- Run middleware for default locale paths without a locale prefix on apps with i18n, and pass i18n and basePath to the middleware request so `nextUrl.pathname`, `nextUrl.locale` and `nextUrl.basePath` match Next.js. `locale: false` matchers are localized too. A matcher that cannot be localized exactly prints a build warning.
- Pass the request body to Next.js-compiled middleware (the `{ request }` contract) as bytes instead of a stream. Middleware built for the edge runtime rejects a stream body without `duplex`, which made every POST, PUT or PATCH that reached it return 500.
- Pass the request body to middleware. The middleware runtime built its `Request` without the body, so `request.text()`, `request.json()` and `request.arrayBuffer()` returned nothing for a POST, PUT or PATCH request even though the manifest sets `includeBody` for the middleware compute. GET and HEAD requests are unchanged.

## 1.0.0

### Major Changes

- First stable release, 1.0.0.

### Patch Changes

- Updated dependencies
  - @aws-amplifygen3/deployment-manifest@1.0.0
  - @aws-amplifygen3/nodejs-server-runtime@1.0.0

## 0.1.19

### Patch Changes

- Fix middleware `has` and `missing` conditions. Header and query values were matched as an unanchored search, so `v12x` matched `v(\d+)`. Cookie conditions never matched because the generated header key was `Cookie` and the router compares the lowercase `cookie`. Keys and values are now anchored like Next's `^value$`, header names are lowercased, and cookie values also match their quoted and percent-encoded forms. A header, query or host value the router's regex engine rejects now fails the build. The local emulator matches condition keys and values as regex searches, like the router.

  A `has` condition on a cookie whose value is a regex now runs middleware for any value of that cookie, and never reads other cookies. The router sees the raw `Cookie` header while Next matches the decoded value, so a regex such as `admin|owner` would skip middleware for `role=%61dmin`. A `missing` condition on a cookie with a regex value never skips middleware. A `missing` condition on a literal cookie value skips middleware when the first cookie with that name on a `cookie` header line holds the value (a duplicate split across two `cookie` lines can still skip it), in its quoted or percent-encoded form. Host conditions match case-insensitively, so a host value written with uppercase letters also matches its lowercase spelling, which Next does not. A cookie condition without a value matches a non-empty value, and its `missing` form uses the first cookie with that name.

  The exported `transformConditions` now returns anchored keys and throws when two conditions in one call land on the same key. Use `transformConditionEntries` for several conditions. A header repeated across lines is matched one line at a time by the router while Next matches the joined value, so a `missing` header condition can skip middleware where Next would run it.

- Fix request headers that middleware overwrites or deletes. An overwritten header reached the origin with both the client's value and the middleware's, and a deleted header was never removed. Overwrites now replace the value, and deletes remove it. Response headers that middleware sets now replace the origin's value instead of being added next to it. Headers the router owns are never edited. The local hosting emulator understands the `set` directive.
- Updated dependencies
  - @aws-amplifygen3/deployment-manifest@0.1.6

## 0.1.18

### Patch Changes

- When the build fails, the command prints `Build failed: <message>` and no longer appends the adapter's stack trace, which pushed the framework's own error out of the failure summary. Pass `--verbose` or set `AMPLIFY_ADAPTER_DEBUG=1` to see the stack.
- The file tracer bundled into the build step is updated to `@vercel/nft` 1.x, which drops the vulnerable `glob` and `minimatch` versions it carried.
- Fix deployment failures for apps with `[...slug]` or `[[...slug]]` pages. `path-to-regexp` 8.4 compiles a wildcard to `([^]+)`. Page route regexes now use `[\s\S]`.

## 0.1.17

### Patch Changes

- Fixed the home page of apps with `trailingSlash: true`. The router rule that adds the slash also matched `/` and redirected it to `//`, so the home page never loaded. `/` is now served as it is; with a `basePath`, `/docs` still redirects to `/docs/`.

## 0.1.16

### Patch Changes

- Fixed a redirect loop for apps with `trailingSlash: true`. The router passes `/about/` to the app's server as `/about`, and Next.js redirected it back to `/about/`, so the page never loaded. Removed Next.js's own slash redirect from the server; the router still redirects `/about` to `/about/`. For Next.js before 16.2, also fixed the router rule that redirected `/about/` to itself. On those versions, addresses with no router rule (like typos) are now answered without adding the slash.

## 0.1.15

### Patch Changes

- The cache handler now serves only build-only PPR shells from the compute bundle: the route-level fallback shell and shared partial shells whose key still names unresolved params. These are the renders Next cannot reproduce at runtime (their params are unknowable), and they are returned pinned always-fresh with the internal tags header stripped, so `updateTag` cannot force a runtime regeneration that would fail. Concrete per-URL lookups are misses, so those pages render per request with current data. The per-process record of revalidated tags and regenerated shells is removed: it was split-brain across compute instances, and its regeneration path re-entered the same unreproducible prerender. Shell content now changes only on redeploy; `revalidateTag` still purges the platform edge.

## 0.1.14

### Patch Changes

- The cache handlers read the deployment identity and API location from the platform environment variables `AMPLIFY_APP_NAME`, `AMPLIFY_ENVIRONMENT_NAME`, `AMPLIFY_DEPLOYMENT_ID` and, where set, `AMPLIFY_API_ENDPOINT`. The previous names (`AMPLIFY_PROJECT_NAME`, `AMPLIFY_CP_DEPLOYMENT_ID`, `AMPLIFY_DP_BASE_URL`) are no longer read. The cache invalidation endpoint is `https://amplifygen3.<AWS_REGION>.api.aws` unless `AMPLIFY_API_ENDPOINT` overrides it. The Astro cache provider's runtime option `dpBaseUrl` is renamed `apiEndpoint`; the adapter never set it, so only a project that wires `cache.provider` by hand is affected.
- `revalidateTag` and `revalidatePath` now take effect for data that was captured into a partially prerendered shell (Cache Components). The cache handler records the tags each call revalidates; a shell rendered before such a call is treated as a miss, so Next renders the page again with current data, and the handler keeps that regenerated shell for later requests to the same route. Before, the build-time shell was returned for every request, so the edge was purged and then refilled with the same stale content. The record is per compute process.

## 0.1.13

### Patch Changes

- `adapterPath: "@aws-amplifygen3/adapter-nextjs"` in `next.config.js` builds from the published package. The package entry now resolves to the self-contained adapter bundle, which carries its runtime templates (compute entrypoints, cache handler) beside itself; previously it pointed at compiled output that looked for them in a `src/` tree the published package does not ship, and the build failed with "runtime proxy entrypoint not found". The `adapter-nextjs build` command was already using the bundle and is unchanged.
- Middleware response headers now replace the value the origin sends instead of adding a second copy, matching Next.js `headers.set()` semantics. Set-Cookie is still appended.

## 0.1.12

### Patch Changes

- Next.js 16.4 support. An adapter build on 16.4 stores prerendered pages under `server/route-cache/` instead of `server/app/`, and the cache asks for them by a key carrying that prefix. The compute's cache handler now reads the prerendered shell of a partially prerendered page from wherever the key points, so these pages render on 16.4 as they do on 16.2 and 16.3 (previously every request missed the shell and the page rendered fully dynamically). Whether a fully static page carries user cache tags is now read from the headers Next reports for the prerender rather than from a file path, so such pages keep routing to the compute on 16.4 and tag purges reach them.

## 0.1.11

### Patch Changes

- Hardening from static analysis. The hosting emulator's image optimizer now resolves a remote image host once, refuses it unless every address is public unicast (loopback, private, link-local and carrier-grade NAT ranges, in IPv4, IPv6 and IPv4-mapped forms), connects to the vetted address rather than resolving the name again, and does not follow upstream redirects, matching the hosted optimizer; `AMPLIFY_EMULATOR_ALLOW_PRIVATE_IMAGE_HOSTS=1` lifts the refusal for a test that stands in a local server. Error-page filenames are fully escaped when turned into route patterns, and three string-trimming regular expressions on configuration values are replaced with linear scans.
- Partially prerendered pages (`cacheComponents`, the default for a new Next.js 16 app) now render on the compute. Next asks the incremental cache for a PPR page's prerendered shell and postponed state on every request; the adapter's cache handler answered every lookup with a miss, so Next reran the whole page under runtime rules and the request failed. The handler now reads that shell from the bundle for this one case, the way Next's own file-system cache does; ISR pages, route handlers and fetch entries are still left to the platform edge cache.
- `path-to-regexp` 8.4, which fixes two denial-of-service issues in pattern compilation (GHSA-j3q9-mxjg-w52f, GHSA-27v5-c462-wpq7). The adapter compiles an app's own route patterns at build time; no behaviour change.
- Updated dependencies
  - @aws-amplifygen3/deployment-manifest@0.1.5

## 0.1.10

### Patch Changes

- Subpath imports of a `serverExternalPackages` entry (`import { x } from "<pkg>/storage"`) now resolve at runtime. Turbopack imports an external through a hashed alias under `.next/node_modules`, which the adapter materializes as a re-export shim because the deploy packaging drops symlinks. The shim covered only the package root, so a subpath failed with `ERR_PACKAGE_PATH_NOT_EXPORTED` even though the full package was in the bundle. The shim now mirrors the package's `exports` map (patterns expanded against its files, blocked subpaths kept blocked), or every file path for a package without one, each forwarding by name so the real package's conditions still apply.

## 0.1.9

### Patch Changes

- Each package now declares `repository`, `homepage` and `bugs` pointing at its directory in the `aws-amplifygen3/amplifygen3` repository, so the package page on npm links to its source and issue tracker. No code changes.
- Updated dependencies
  - @aws-amplifygen3/nodejs-server-runtime@0.1.4
  - @aws-amplifygen3/deployment-manifest@0.1.4

## 0.1.8

### Patch Changes

- Next.js 14.2–16.1 apps (OpenNext path) in a monorepo now boot after deploy. The compute runtime starts `index.js` at the root of the compute bundle and does not read the manifest `entrypoint`, but the server sat at `compute/default/<packagePath>/index.js` with only OpenNext's Lambda `handler` re-export (`index.mjs`) at the root, so the deploy succeeded and every request failed. The adapter now writes a root `index.js` that loads the nested entrypoint, and the build fails if any managed compute is missing its root `index.js`.

## 0.1.7

### Patch Changes

- The supported Node.js range is now `>=22`. Node 20 reached end of life in April 2026; the frameworks these adapters build (Astro 7 requires Node >= 22.12) and the hosting runtime that executes their output (Node 24) have both moved past it. Nothing changes for a build already running on Node 22 or later.
- Updated dependencies
  - @aws-amplifygen3/nodejs-server-runtime@0.1.3
  - @aws-amplifygen3/deployment-manifest@0.1.3

## 0.1.6

### Patch Changes

- A Next.js 16 app whose proxy (middleware) imports a package listed in `serverExternalPackages` now builds when the package is installed in a flat `node_modules` (npm, the yarn node-modules linker, or pnpm hoisted). Turbopack traces that package as a `.next/node_modules/<pkg>-<hash>` directory link, and the adapter tried to copy it as a file, failing the build with `EISDIR: illegal operation on a directory, copyfile`. The link is now written as the same small re-export shim the server compute already uses. When the package sits in a nested `node_modules` or a pnpm store, links to a workspace package, or a proxy asset is some other directory the adapter cannot package, the build fails with a message naming the asset instead, because the middleware compute cannot package it yet.

  The middleware handler also awaits an async proxy module. Turbopack makes a proxy async when it awaits an external import or uses top-level await, and before this every request such a proxy handled returned 500 with "middleware is not a function".

## 0.1.5

### Patch Changes

- Compute cold starts no longer log MODULE_TYPELESS_PACKAGE_JSON (shown at ERROR level in the hosting log stream). The middleware compute on both paths declares `"type": "module"`; the OpenNext render compute, whose root holds the CommonJS `server.js`, bundles the proxy as `proxy-entrypoint.mjs` and starts it from an `index.js` loader that parses the same way as CommonJS or ESM.
- Conditioned routes no longer carry a fallback. The draft-mode route and any redirect or rewrite with `has`/`missing` conditions had `fallback: static`, so a request that failed the condition was sent to the static origin and routing stopped there instead of continuing to the routes below: every non-draft page request on an app with draft mode enabled, and every request not matching a conditioned redirect, resolved to a static 404 under a router that honours fallbacks. A conditioned route now has no fallback and a failed condition falls through. Applies to the native and OpenNext paths.
- `headers()` in `next.config` now reaches Amplify hosting. Each rule becomes a non-terminal `headers` route, so its headers also apply to responses served from static assets (prerendered pages, `/_next/static`, `public/` files), not only to responses from the server. Rules with a `has` or `missing` condition are skipped with a build warning, because route conditions are not carried to the router yet. Routes are now ordered redirects, headers, `/_next/static`, `/_next/image`, then the rest, and `/_next/static` keeps its immutable `Cache-Control` even when a `headers()` rule sets one. Header names are lowercased; a repeated name keeps its last value. Applies to the native adapter (Next.js 16.2+) and the OpenNext path.
- The build now fails on a `headers()` rule the router could not apply. A header name must be a valid HTTP token, and a value cannot contain control characters such as CR, LF or NUL; the error names the header and the rule's source. A rule whose source pattern Amplify's regex engine cannot compile is rejected too, as middleware matchers already are. Next.js itself accepts such rules, so before this they reached the deploy.
- The build no longer writes `open-next.config.ts` into the project. When the app has none, the adapter's default config is compiled from a temporary directory; an app's own `open-next.config.ts` is still used when present. Previously the default was written to the project root on every build, the native (Next >= 16.2) path included, so `git add -A` committed an OpenNext file the customer never wrote.
- The declared `next` peer range is `>=15.5.15 <16 || >=16.2.0`: below 16 it is `@opennextjs/aws`'s own range, since those versions build through OpenNext; from 16.2.0 it is the native adapter's. It was `>=14.2.0`, so installs on Next 14.x and 16.0–16.1 passed the adapter's check and then warned from OpenNext. The OpenNext build gate fails below 15.5.15 and warns on 16.0 and 16.1, which build through OpenNext without upstream support.
- On the OpenNext path (Next < 16.2) the build removes `.open-next/` after the Amplify bundle is created. It is OpenNext's scratch space, tens of MB that stayed in the project and were not gitignored. A failed bundle keeps it for inspection; set `AMPLIFY_KEEP_OPEN_NEXT=1` to keep it always.
- Updated dependencies
  - @aws-amplifygen3/deployment-manifest@0.1.2
  - @aws-amplifygen3/nodejs-server-runtime@0.1.2

## 0.1.4

### Patch Changes

- Redirect and rewrite `has`/`missing` conditions now match Next.js. A `has` header, query or host condition without a value maps to `Contains ""` (present), where `NotEq ""` also matched requests without the header or param, so the redirect fired for everyone. A `missing` condition with a value maps to `NotEq` that value (absent or different), where the value was dropped and only an absent header or param matched. Cookie conditions are unchanged. This applies to both the native adapter (Next.js 16.2+) and the OpenNext path.
- Next.js 16.2+ apps in a monorepo (for example npm workspaces with the app in `apps/web`) now boot after deploy. The compute runtime starts `index.js` at the root of the compute bundle and does not read the manifest `entrypoint`, but the bundle's entrypoint sat at `compute/default/<packagePath>/index.js` with nothing at the root, so the deploy succeeded and every request failed. The adapter now writes a root `index.js` that loads the nested entrypoint, the manifest declares `entrypoint: "index.js"`, and the build fails if any managed compute's declared entrypoint is missing.
- Updated dependencies
  - @aws-amplifygen3/deployment-manifest@0.1.1

## 0.1.3

### Patch Changes

- Draft mode bypasses the edge cache. A request carrying the `__prerender_bypass` cookie for this build is routed to the compute before the cache is consulted, so `draftMode().isEnabled` is true and the draft render is returned instead of the cached page.
- Externalized packages (`serverExternalPackages`, Turbopack's hashed `.next/node_modules/<pkg>-<hash>`) resolve for ESM importers as well as CommonJS. The shim's `package.json` `exports` maps `import` to an ESM re-export and `require` to the CommonJS one, so `import { Pool } from "pg"` from an ESM dependency such as the Aurora DSQL connector gets the named export instead of `undefined`.
- Middleware results are relayed faithfully. A response returned directly from middleware (`new NextResponse("blocked", { status: 401 })`) keeps its body; previously only status and headers arrived. `NextResponse.next({ request: { headers } })` and `NextResponse.rewrite(url, { request: { headers } })` forward only the headers the middleware changed, as replace operations; replaying every request header as an append duplicated `Host` and `Content-Length` and the compute answered 400.
- The render compute no longer runs the app's middleware or `proxy.ts` a second time. The platform runs it once, before routing, in the middleware compute; Next's server was running it again from the manifests copied into the render compute, so a `Set-Cookie` set in middleware arrived twice and a rewrite into the matcher ran the middleware again. The middleware entries are now removed from the render compute's `middleware-manifest.json` and `functions-config-manifest.json`.
- Prerendered route handlers are written to the static output under an extension matching their content type, so `opengraph-image`, `icon` and similar file-convention routes are served as `image/png` (or the declared type) instead of `text/html`. A prerender whose content type has no static-origin extension stays on the compute.
- `request.url` in route handlers and edge-runtime routes now carries the viewer's host instead of `0.0.0.0:3000`. Next builds that URL from the hostname it listens on; the generated server now captures it from the `Host` header (`trustHostHeader`), which the compute entrypoint restores from `X-Forwarded-Host`.
- Follow-ups to the middleware and prerender fixes: the draft-mode bypass route no longer matches `/_next/static` or `/_next/image`; a prerendered route whose own extension already fits its content type (`/photo.jpeg`, `image/jpeg`) keeps it; prerendered feeds land as `.xml` and are served as `application/xml`; middleware early-response bodies are streamed rather than buffered; the generated server warns if Next's `attachRequestMeta` ever returns a promise; the OpenNext preflight also accepts `next` resolved from a parent `node_modules` or listed as a peer dependency, and its per-entry copy fallback recreates symlinks and empty directories.
- The OpenNext build path (Next.js < 16.2) gains the fixes the native path received: middleware early responses keep their body and header overrides forward only the changed headers (the two paths now share one middleware adapter); `request.url` carries the viewer's host (`trustHostHeader` patched into the standalone server, `Host` restored from `X-Forwarded-Host`); and requests carrying the build's `__prerender_bypass` cookie bypass the cache so draft mode is not served from a cached prerender.
- The OpenNext build path (Next.js < 16.2) no longer requires a `next.config.*` file; Next treats it as optional, and an app without one failed with "next.config.js not found". An app is recognised by a `next.config.*` or a `package.json` that depends on `next`. When copying the compiled configuration into `.open-next/.build` fails, the error names the source, destination and the file that failed, and the copy is retried file by file.
- The OpenNext build path (Next.js < 16.2) no longer fails every App Router render with `Cannot read properties of undefined (reading 'getStore')`. OpenNext patches Next's server to read request context from a store its own request handler creates; this compute serves through Next's standalone server, which never created it. The compute entrypoint now creates the store before the server loads.
- Updated dependencies
  - @aws-amplifygen3/nodejs-server-runtime@0.1.1

## 0.1.2

### Patch Changes

- The OpenNext build path (Next.js 14.2–16.1) now fails the build when the app's middleware was compiled for the Node.js runtime — a `proxy.ts` file, or `runtime: "nodejs"` in `middleware.ts`. Previously such an app built successfully with no middleware compute and no manifest entry, so auth gates and redirects were silently absent in production. The error names both remedies: rename to `middleware.ts` (edge runtime), or upgrade to Next.js >= 16.2 where the native adapter supports `proxy.ts`.

## 0.1.1

### Patch Changes

- Add `stale-while-revalidate` to ISR route handler responses that Next.js emits without it (Next.js 14.2–16.2), so the edge cache serves stale while revalidating instead of blocking the viewer on expiry. The stale window is `expire − revalidate`, with `expire` taken from the response context, else the app's `expireTime`, else one year.

## 0.1.0

### Minor Changes

- Initial public release of the AWS Amplify Gen 3 framework adapters.

### Patch Changes

- Updated dependencies
  - @aws-amplifygen3/deployment-manifest@0.1.0
  - @aws-amplifygen3/nodejs-server-runtime@0.1.0
