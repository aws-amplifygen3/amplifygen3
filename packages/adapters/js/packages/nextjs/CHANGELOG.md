# @aws-amplifygen3/adapter-nextjs

## 0.1.13

### Patch Changes

- 5175bac: `adapterPath: "@aws-amplifygen3/adapter-nextjs"` in `next.config.js` builds from the published package. The package entry now resolves to the self-contained adapter bundle, which carries its runtime templates (compute entrypoints, cache handler) beside itself; previously it pointed at compiled output that looked for them in a `src/` tree the published package does not ship, and the build failed with "runtime proxy entrypoint not found". The `adapter-nextjs build` command was already using the bundle and is unchanged.
- 4c54c61: Middleware response headers now replace the value the origin sends instead of adding a second copy, matching Next.js `headers.set()` semantics. Set-Cookie is still appended.

## 0.1.12

### Patch Changes

- e513ac5: Next.js 16.4 support. An adapter build on 16.4 stores prerendered pages under `server/route-cache/` instead of `server/app/`, and the cache asks for them by a key carrying that prefix. The compute's cache handler now reads the prerendered shell of a partially prerendered page from wherever the key points, so these pages render on 16.4 as they do on 16.2 and 16.3 (previously every request missed the shell and the page rendered fully dynamically). Whether a fully static page carries user cache tags is now read from the headers Next reports for the prerender rather than from a file path, so such pages keep routing to the compute on 16.4 and tag purges reach them.

## 0.1.11

### Patch Changes

- ce75017: Hardening from static analysis. The hosting emulator's image optimizer now resolves a remote image host once, refuses it unless every address is public unicast (loopback, private, link-local and carrier-grade NAT ranges, in IPv4, IPv6 and IPv4-mapped forms), connects to the vetted address rather than resolving the name again, and does not follow upstream redirects, matching the hosted optimizer; `AMPLIFY_EMULATOR_ALLOW_PRIVATE_IMAGE_HOSTS=1` lifts the refusal for a test that stands in a local server. Error-page filenames are fully escaped when turned into route patterns, and three string-trimming regular expressions on configuration values are replaced with linear scans.
- c5d2d79: Partially prerendered pages (`cacheComponents`, the default for a new Next.js 16 app) now render on the compute. Next asks the incremental cache for a PPR page's prerendered shell and postponed state on every request; the adapter's cache handler answered every lookup with a miss, so Next reran the whole page under runtime rules and the request failed. The handler now reads that shell from the bundle for this one case, the way Next's own file-system cache does; ISR pages, route handlers and fetch entries are still left to the platform edge cache.
- 1892e71: `path-to-regexp` 8.4, which fixes two denial-of-service issues in pattern compilation (GHSA-j3q9-mxjg-w52f, GHSA-27v5-c462-wpq7). The adapter compiles an app's own route patterns at build time; no behaviour change.
- Updated dependencies [ce75017]
  - @aws-amplifygen3/deployment-manifest@0.1.5

## 0.1.10

### Patch Changes

- 410df3d: Subpath imports of a `serverExternalPackages` entry (`import { x } from "<pkg>/storage"`) now resolve at runtime. Turbopack imports an external through a hashed alias under `.next/node_modules`, which the adapter materializes as a re-export shim because the deploy packaging drops symlinks. The shim covered only the package root, so a subpath failed with `ERR_PACKAGE_PATH_NOT_EXPORTED` even though the full package was in the bundle. The shim now mirrors the package's `exports` map (patterns expanded against its files, blocked subpaths kept blocked), or every file path for a package without one, each forwarding by name so the real package's conditions still apply.

## 0.1.9

### Patch Changes

- 48ad1be: Each package now declares `repository`, `homepage` and `bugs` pointing at its directory in the `aws-amplifygen3/amplifygen3` repository, so the package page on npm links to its source and issue tracker. No code changes.
- Updated dependencies [48ad1be]
  - @aws-amplifygen3/nodejs-server-runtime@0.1.4
  - @aws-amplifygen3/deployment-manifest@0.1.4

## 0.1.8

### Patch Changes

- 589a157: Next.js 14.2–16.1 apps (OpenNext path) in a monorepo now boot after deploy. The compute runtime starts `index.js` at the root of the compute bundle and does not read the manifest `entrypoint`, but the server sat at `compute/default/<packagePath>/index.js` with only OpenNext's Lambda `handler` re-export (`index.mjs`) at the root, so the deploy succeeded and every request failed. The adapter now writes a root `index.js` that loads the nested entrypoint, and the build fails if any managed compute is missing its root `index.js`.

## 0.1.7

### Patch Changes

- 701736c: The supported Node.js range is now `>=22`. Node 20 reached end of life in April 2026; the frameworks these adapters build (Astro 7 requires Node >= 22.12) and the hosting runtime that executes their output (Node 24) have both moved past it. Nothing changes for a build already running on Node 22 or later.
- Updated dependencies [701736c]
  - @aws-amplifygen3/nodejs-server-runtime@0.1.3
  - @aws-amplifygen3/deployment-manifest@0.1.3

## 0.1.6

### Patch Changes

- 68dca1d: A Next.js 16 app whose proxy (middleware) imports a package listed in `serverExternalPackages` now builds when the package is installed in a flat `node_modules` (npm, the yarn node-modules linker, or pnpm hoisted). Turbopack traces that package as a `.next/node_modules/<pkg>-<hash>` directory link, and the adapter tried to copy it as a file, failing the build with `EISDIR: illegal operation on a directory, copyfile`. The link is now written as the same small re-export shim the server compute already uses. When the package sits in a nested `node_modules` or a pnpm store, links to a workspace package, or a proxy asset is some other directory the adapter cannot package, the build fails with a message naming the asset instead, because the middleware compute cannot package it yet.

  The middleware handler also awaits an async proxy module. Turbopack makes a proxy async when it awaits an external import or uses top-level await, and before this every request such a proxy handled returned 500 with "middleware is not a function".

## 0.1.5

### Patch Changes

- cbe6573: Compute cold starts no longer log MODULE_TYPELESS_PACKAGE_JSON (shown at ERROR level in the hosting log stream). The middleware compute on both paths declares `"type": "module"`; the OpenNext render compute, whose root holds the CommonJS `server.js`, bundles the proxy as `proxy-entrypoint.mjs` and starts it from an `index.js` loader that parses the same way as CommonJS or ESM.
- cbe6573: Conditioned routes no longer carry a fallback. The draft-mode route and any redirect or rewrite with `has`/`missing` conditions had `fallback: static`, so a request that failed the condition was sent to the static origin and routing stopped there instead of continuing to the routes below: every non-draft page request on an app with draft mode enabled, and every request not matching a conditioned redirect, resolved to a static 404 under a router that honours fallbacks. A conditioned route now has no fallback and a failed condition falls through. Applies to the native and OpenNext paths.
- 0483208: `headers()` in `next.config` now reaches Amplify hosting. Each rule becomes a non-terminal `headers` route, so its headers also apply to responses served from static assets (prerendered pages, `/_next/static`, `public/` files), not only to responses from the server. Rules with a `has` or `missing` condition are skipped with a build warning, because route conditions are not carried to the router yet. Routes are now ordered redirects, headers, `/_next/static`, `/_next/image`, then the rest, and `/_next/static` keeps its immutable `Cache-Control` even when a `headers()` rule sets one. Header names are lowercased; a repeated name keeps its last value. Applies to the native adapter (Next.js 16.2+) and the OpenNext path.
- cabe506: The build now fails on a `headers()` rule the router could not apply. A header name must be a valid HTTP token, and a value cannot contain control characters such as CR, LF or NUL; the error names the header and the rule's source. A rule whose source pattern Amplify's regex engine cannot compile is rejected too, as middleware matchers already are. Next.js itself accepts such rules, so before this they reached the deploy.
- 5560ac9: The build no longer writes `open-next.config.ts` into the project. When the app has none, the adapter's default config is compiled from a temporary directory; an app's own `open-next.config.ts` is still used when present. Previously the default was written to the project root on every build, the native (Next >= 16.2) path included, so `git add -A` committed an OpenNext file the customer never wrote.
- cbe6573: The declared `next` peer range is `>=15.5.15 <16 || >=16.2.0`: below 16 it is `@opennextjs/aws`'s own range, since those versions build through OpenNext; from 16.2.0 it is the native adapter's. It was `>=14.2.0`, so installs on Next 14.x and 16.0–16.1 passed the adapter's check and then warned from OpenNext. The OpenNext build gate fails below 15.5.15 and warns on 16.0 and 16.1, which build through OpenNext without upstream support.
- 1c67e12: On the OpenNext path (Next < 16.2) the build removes `.open-next/` after the Amplify bundle is created. It is OpenNext's scratch space, tens of MB that stayed in the project and were not gitignored. A failed bundle keeps it for inspection; set `AMPLIFY_KEEP_OPEN_NEXT=1` to keep it always.
- Updated dependencies [cbe6573]
- Updated dependencies [cbe6573]
  - @aws-amplifygen3/deployment-manifest@0.1.2
  - @aws-amplifygen3/nodejs-server-runtime@0.1.2

## 0.1.4

### Patch Changes

- efce526: Redirect and rewrite `has`/`missing` conditions now match Next.js. A `has` header, query or host condition without a value maps to `Contains ""` (present), where `NotEq ""` also matched requests without the header or param, so the redirect fired for everyone. A `missing` condition with a value maps to `NotEq` that value (absent or different), where the value was dropped and only an absent header or param matched. Cookie conditions are unchanged. This applies to both the native adapter (Next.js 16.2+) and the OpenNext path.
- dc651cf: Next.js 16.2+ apps in a monorepo (for example npm workspaces with the app in `apps/web`) now boot after deploy. The compute runtime starts `index.js` at the root of the compute bundle and does not read the manifest `entrypoint`, but the bundle's entrypoint sat at `compute/default/<packagePath>/index.js` with nothing at the root, so the deploy succeeded and every request failed. The adapter now writes a root `index.js` that loads the nested entrypoint, the manifest declares `entrypoint: "index.js"`, and the build fails if any managed compute's declared entrypoint is missing.
- Updated dependencies [cf663ae]
  - @aws-amplifygen3/deployment-manifest@0.1.1

## 0.1.3

### Patch Changes

- d93d3f9: Draft mode bypasses the edge cache. A request carrying the `__prerender_bypass` cookie for this build is routed to the compute before the cache is consulted, so `draftMode().isEnabled` is true and the draft render is returned instead of the cached page.
- d93d3f9: Externalized packages (`serverExternalPackages`, Turbopack's hashed `.next/node_modules/<pkg>-<hash>`) resolve for ESM importers as well as CommonJS. The shim's `package.json` `exports` maps `import` to an ESM re-export and `require` to the CommonJS one, so `import { Pool } from "pg"` from an ESM dependency such as the Aurora DSQL connector gets the named export instead of `undefined`.
- d93d3f9: Middleware results are relayed faithfully. A response returned directly from middleware (`new NextResponse("blocked", { status: 401 })`) keeps its body; previously only status and headers arrived. `NextResponse.next({ request: { headers } })` and `NextResponse.rewrite(url, { request: { headers } })` forward only the headers the middleware changed, as replace operations; replaying every request header as an append duplicated `Host` and `Content-Length` and the compute answered 400.
- d93d3f9: The render compute no longer runs the app's middleware or `proxy.ts` a second time. The platform runs it once, before routing, in the middleware compute; Next's server was running it again from the manifests copied into the render compute, so a `Set-Cookie` set in middleware arrived twice and a rewrite into the matcher ran the middleware again. The middleware entries are now removed from the render compute's `middleware-manifest.json` and `functions-config-manifest.json`.
- d93d3f9: Prerendered route handlers are written to the static output under an extension matching their content type, so `opengraph-image`, `icon` and similar file-convention routes are served as `image/png` (or the declared type) instead of `text/html`. A prerender whose content type has no static-origin extension stays on the compute.
- d93d3f9: `request.url` in route handlers and edge-runtime routes now carries the viewer's host instead of `0.0.0.0:3000`. Next builds that URL from the hostname it listens on; the generated server now captures it from the `Host` header (`trustHostHeader`), which the compute entrypoint restores from `X-Forwarded-Host`.
- 8d049a4: Follow-ups to the middleware and prerender fixes: the draft-mode bypass route no longer matches `/_next/static` or `/_next/image`; a prerendered route whose own extension already fits its content type (`/photo.jpeg`, `image/jpeg`) keeps it; prerendered feeds land as `.xml` and are served as `application/xml`; middleware early-response bodies are streamed rather than buffered; the generated server warns if Next's `attachRequestMeta` ever returns a promise; the OpenNext preflight also accepts `next` resolved from a parent `node_modules` or listed as a peer dependency, and its per-entry copy fallback recreates symlinks and empty directories.
- 7820b68: The OpenNext build path (Next.js < 16.2) gains the fixes the native path received: middleware early responses keep their body and header overrides forward only the changed headers (the two paths now share one middleware adapter); `request.url` carries the viewer's host (`trustHostHeader` patched into the standalone server, `Host` restored from `X-Forwarded-Host`); and requests carrying the build's `__prerender_bypass` cookie bypass the cache so draft mode is not served from a cached prerender.
- d93d3f9: The OpenNext build path (Next.js < 16.2) no longer requires a `next.config.*` file; Next treats it as optional, and an app without one failed with "next.config.js not found". An app is recognised by a `next.config.*` or a `package.json` that depends on `next`. When copying the compiled configuration into `.open-next/.build` fails, the error names the source, destination and the file that failed, and the copy is retried file by file.
- 7820b68: The OpenNext build path (Next.js < 16.2) no longer fails every App Router render with `Cannot read properties of undefined (reading 'getStore')`. OpenNext patches Next's server to read request context from a store its own request handler creates; this compute serves through Next's standalone server, which never created it. The compute entrypoint now creates the store before the server loads.
- Updated dependencies [8d049a4]
- Updated dependencies [d93d3f9]
  - @aws-amplifygen3/nodejs-server-runtime@0.1.1

## 0.1.2

### Patch Changes

- 7a0d33b: The OpenNext build path (Next.js 14.2–16.1) now fails the build when the app's middleware was compiled for the Node.js runtime — a `proxy.ts` file, or `runtime: "nodejs"` in `middleware.ts`. Previously such an app built successfully with no middleware compute and no manifest entry, so auth gates and redirects were silently absent in production. The error names both remedies: rename to `middleware.ts` (edge runtime), or upgrade to Next.js >= 16.2 where the native adapter supports `proxy.ts`.

## 0.1.1

### Patch Changes

- 24731ee: Add `stale-while-revalidate` to ISR route handler responses that Next.js emits without it (Next.js 14.2–16.2), so the edge cache serves stale while revalidating instead of blocking the viewer on expiry. The stale window is `expire − revalidate`, with `expire` taken from the response context, else the app's `expireTime`, else one year.

## 0.1.0

### Minor Changes

- 98c956b: Initial public release of the AWS Amplify Gen 3 framework adapters.

### Patch Changes

- Updated dependencies [98c956b]
  - @aws-amplifygen3/deployment-manifest@0.1.0
  - @aws-amplifygen3/nodejs-server-runtime@0.1.0
