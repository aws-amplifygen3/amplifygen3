# @aws-amplifygen3/adapter-sveltekit

## 0.1.8

### Patch Changes

- ce75017: Hardening from static analysis. The hosting emulator's image optimizer now resolves a remote image host once, refuses it unless every address is public unicast (loopback, private, link-local and carrier-grade NAT ranges, in IPv4, IPv6 and IPv4-mapped forms), connects to the vetted address rather than resolving the name again, and does not follow upstream redirects, matching the hosted optimizer; `AMPLIFY_EMULATOR_ALLOW_PRIVATE_IMAGE_HOSTS=1` lifts the refusal for a test that stands in a local server. Error-page filenames are fully escaped when turned into route patterns, and three string-trimming regular expressions on configuration values are replaced with linear scans.

## 0.1.7

### Patch Changes

- 48ad1be: Each package now declares `repository`, `homepage` and `bugs` pointing at its directory in the `aws-amplifygen3/amplifygen3` repository, so the package page on npm links to its source and issue tracker. No code changes.

## 0.1.6

### Patch Changes

- 701736c: The supported Node.js range is now `>=22`. Node 20 reached end of life in April 2026; the frameworks these adapters build (Astro 7 requires Node >= 22.12) and the hosting runtime that executes their output (Node 24) have both moved past it. Nothing changes for a build already running on Node 22 or later.

## 0.1.5

### Patch Changes

- 5a7c89c: Prerendered pages load again; 0.1.4 returned 404 for every one. The router resolves a rewrite target against the routes again, so the page file (`/about.html`, `/faq/index.html`) fell to the compute catch-all, and SvelteKit's server has no route for a prerendered page. Each page file now has a static route of its own ahead of the catch-all.

## 0.1.4

### Patch Changes

- cbe6573: Prerendered pages are routed as a rewrite to the file SvelteKit wrote (`/about` → `/about.html`, `/faq` → `/faq/index.html`) with the compute as fallback. They were `static` routes on the page URL, and a static target cannot map a URL to a differently named file, so every prerendered page returned 404 from the edge and fell through to the compute. Prerendered endpoints such as `sitemap.xml`, whose URL is their file, keep their static route.

## 0.1.3

### Patch Changes

- Bundled `@aws-amplifygen3/deployment-manifest` 0.1.1 and `@aws-amplifygen3/nodejs-server-runtime` 0.1.1 (the published 0.1.2 carried 0.1.0).

## 0.1.2

### Patch Changes

- 7a0d33b: Paths the prerender crawler reached that answered with a redirect — for example a cookie-gated `/account` that a `handle` hook sends to `/login` — are no longer emitted as static routes. SvelteKit lists them in `prerendered.paths` and writes only a `<meta refresh>` stub for each, so they were served as `public, max-age=3600` static files and the compute, and with it the gate, never ran for that URL. Such paths now fall through to the compute catch-all and their stub files are removed from the static output. Prerendered pages and prerendered endpoints (`sitemap.xml`, feeds) keep their static routes.

## 0.1.1

### Patch Changes

- 99df4e9: Requests now carry the public host and scheme the client used. The Node.js launcher sets `Host` from `X-Forwarded-Host`, and the Astro and SvelteKit runtimes build the request URL from `X-Forwarded-Proto` and `X-Forwarded-Host`, so absolute URLs and origin checks such as CSRF protection on form posts match the viewer's origin.

## 0.1.0

### Minor Changes

- 98c956b: Initial public release of the AWS Amplify Gen 3 framework adapters.
