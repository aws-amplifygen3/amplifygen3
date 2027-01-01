# @aws-amplifygen3/adapter-vite

When you run `vite build`, the `amplify()` plugin packages your app for AWS
Amplify Gen 3. It copies the built files into `.amplify/static/` and generates
the hosting manifest in `.amplify/deployment-manifest.json`.

- Vite’s `base` and `appType` determine the hosting routes, including SPA
  fallbacks for deep links and clean URLs for multi-page sites.
- Content-hashed assets get immutable caching. You can set response headers by
  path or override the cache policy for a static file.
- For [native Vite SSR](#native-vite-ssr), `amplify({ ssr: true })` packages
  an SSR entry that exports a fetch handler. A Node HTTP server declared in
  `amplify.jsonc` deploys the same way, as the page server or a
  [custom API](#optional-api-server).

Use Vite 6, 7 or 8 on Node.js 22 or later. Vite 7 and 8 require Node.js 22.12
or later. For Next.js, Astro, Nuxt, or SvelteKit, use the
[framework adapter](../../README.md#which-package-do-i-need).

## Install and build

```bash
npm install --save-dev @aws-amplifygen3/adapter-vite
```

Append `amplify()` to `plugins` in `vite.config.ts`, after any plugin that
writes build output.

```ts
import { defineConfig } from "vite";
import amplify from "@aws-amplifygen3/adapter-vite";

export default defineConfig({
  plugins: [amplify()],
});
```

The adapter is ESM-only. In a CommonJS project (no `"type": "module"` in
`package.json`) on Node.js 22.0 to 22.11, name the config `vite.config.mts` or
set `"type": "module"`. Node.js 22.12 and later load it either way.

`amplify()` returns an array of plugins, and Vite flattens it, so
`plugins: [amplify()]` is all a config needs. If you wrap it in your own
function, declare that function's return type as Vite's `PluginOption`.

Set `deploy` in your existing `amplify.jsonc`. This example uses npm.

```json
{
  "name": "my-app",
  "deploy": {
    "install": "npm ci",
    "build": "npm run build",
    "output_directory": ".amplify"
  }
}
```

Use `vite build` in your app’s build script. Check the generated routes and
headers locally with the hosting emulator. It listens on port 8085, and
`--port` changes that.

```bash
npm run build
node node_modules/@aws-amplifygen3/deployment-manifest/dist/cjs/emulator/hosting-emulator.js --output-dir .amplify
```

Run `aws amplifygen3 deploy` from the Amplify project root to deploy. In a
monorepo, `.amplify/` goes beside the nearest Amplify config at or above
Vite’s `root`, falling back to the nearest `package.json` within the
repository.

## Native Vite SSR

Native SSR is two builds, client and renderer. Run them as two commands into
sibling directories, in either order. For `src/entry-server.js`, set
`scripts.build` in `package.json`.

```json
{
  "scripts": {
    "build": "vite build --outDir dist/client && vite build --ssr src/entry-server.js --outDir dist/server"
  }
}
```

One command also works: configure the renderer as the `ssr` entry under
`environments` and run `vite build --app`. Either way, the adapter withholds
the manifest until both halves exist, so a half-built tree never deploys. If
either build fails, `.amplify/` keeps the previous deployment unchanged.
`.amplify` can be a symlink to another volume.

Use the same `amplify()` options for both builds. The client build packages
the server too, so an option set only for the SSR build does not ship.

There are two ways to serve the renderer. Pick one page owner. Either way,
Amplify directly serves emitted assets and the `publicDir` HTML that the build
did not overwrite with a template of the same name, and the server handles all
other requests. Built HTML files are templates for the renderer and get no
static route. The exception is an HTML file the build references by URL, for
example through a `?url` import, `new URL(..., import.meta.url)`, a glob URL
import, a worker, a stylesheet, the built markup or
`import.meta.ROLLUP_FILE_URL_<ref>`. That file deploys as a static file.

**A fetch handler, served by the adapter.** If the SSR entry exports a fetch
handler (`export default (request) => Response`, `export default { fetch }`
such as a Hono app, or a named `fetch` export), you don't write an HTTP server
at all. When both a default handler and a named `fetch` exist, the default
export serves requests and a warning names the ambiguity.

```ts
amplify({ ssr: true });
```

The SSR build must emit exactly one entry, as ESM or CommonJS output. The
adapter generates an HTTP server around it (`__amplify-ssr-server.mjs` and
`__amplify-runtime.mjs` in the SSR output directory) and deploys it behind
the root route.

- `request.url` uses the `Host` header and the scheme the client used, read
  from `X-Forwarded-Proto` or `CloudFront-Forwarded-Proto` when present, else
  from the connection. Redirects and absolute URLs the handler builds are
  `https://` hosted and match the local scheme in dev and preview.
- `request.signal` aborts when the client disconnects before the response, so
  a handler can stop in-flight work.

`vite dev` loads the SSR entry through Vite’s `ssrLoadModule` and serves page
requests with its handler. It finds the entry from the config’s `build.ssr`
or the `ssr` environment’s single input. The two-command build above names the
entry only on the command line, so name it for dev with
`ssr: { entry: "src/entry-server.js" }`. A plugin-provided virtual id works
too. `vite preview` runs the packaged server.

In dev, `text/html` responses without `Content-Encoding` go through Vite’s
HTML transform, so hot reload and plugin preambles (the Fast Refresh preamble
of `@vitejs/plugin-react`, for example) work without extra wiring. A complete
UTF-8 document gets the full transform, including hooks that edit the
document. A streamed body, or one in another charset, keeps its bytes: Vite’s
injected tags are spliced in at their insertion points, and a streamed shell
flushes immediately. A UTF-16 body passes through without injected tags. With
`html.cspNonce`, the injected tags carry the nonce, but spliced markup is not
rewritten, so put the nonce on your own tags in streamed documents. A complete
document gets the nonce on its `script`, `style` and stylesheet or preload
`link` tags from the full transform.

An `amplify.jsonc` server with prefix routes composes with the option. The
API runs as its own process and receives its prefixes, in dev, preview and
production alike. A deployment runs one compute, so the generated server
starts the API on an internal port and proxies `/api` there. See
[Optional API server](#optional-api-server).

Server dependencies package from their traced module graph (see
[dependency tracing](../nodejs/README.md#dependency-tracing) in
`@aws-amplifygen3/adapter-nodejs`). Conditional `exports` and `imports` maps
resolve under every condition set the compute’s Node runtime can run with:
`node` with and without `node-addons` (the `--no-addons` flag), and every
combination of up to five extra conditions that `resolve.externalConditions`
declares on the server environment. Vite’s `development|production` selector
counts as the build’s mode condition. Conditions the client build or another
server environment declares count too, in any build order. With more than five
conditions, the artifact covers fewer combinations, and the build warns, naming
the conditions and what the artifact covers.

A file the handler picks at runtime, such as a template, locale or data file
chosen from a variable, is invisible to the trace. Declare those files:
`ssr: { include: ["templates", "locales/fr.json"] }` packages the named
project-relative files, and a directory brings its whole subtree. An
`amplify.jsonc` server declaration accepts the same `include` list. A declared
symlink ships with its in-project target, so the packaged link reads the way
it does locally. A link that points outside the project fails the build.

**Your own HTTP server, declared in `amplify.jsonc`.** The `entrypoint` is the
path from that file to the server that loads the built renderer. Use this for
an existing listener that serves the pages itself. Only one declaration may
own page requests: a `routes: ["/"]` server and the `ssr` option conflict.

```json
{
  "servers": {
    "web": { "entrypoint": "server.mjs", "routes": ["/"] }
  }
}
```

In `server.mjs`, listen on `process.env.PORT`. If you pass a host to
`listen()`, use `process.env.HOST`. A listener bound to loopback works in
preview but not hosted. Hosted requests can arrive without their trailing
slash (`/docs/` as `/docs`), so handle both spellings.

Import the built renderer by its exact file name, including the extension.
Static relative imports resolve the way Node runs them. A query or
percent-encoded form such as `./entry-server.js?v=release` or
`./sales%20tax.mjs` packages. An extensionless or directory import withholds
the deployment instead of failing at runtime.

Resolve the HTML template with
`new URL("./dist/client/index.html", import.meta.url)`, or read it relative to
the working directory as the [Vite SSR guide](https://vite.dev/guide/ssr) does.
The packaged compute starts in the directory the server build ran from, so
`fs.readFile("dist/client/index.html")` reads the same tree it reads in dev, in
an npm workspace too. A later client-only build from another directory does
not change it.

- `builder.buildApp` can build both environments in parallel. Two separate
  `vite build` commands running at once coordinate through a per-project lock.
  Vite 8.4 and later refuse a second simultaneous `vite build` with the same
  root, config file and mode unless you pass `--bypass-lock`. Build the client
  first if the renderer needs its `.vite/ssr-manifest.json`.
- Server builds refresh the packaged server and deploy the assets they emit
  (`build.ssrEmitAssets`, or `build.emitAssets` for a custom server
  environment) as static files. When a client file and a server-emitted file
  share a URL, the client file wins. A renderer built under its own `base`
  deploys its assets under that base.
- Two server builds that emit different bytes at the same URL fail the build,
  unless the client build also emits that URL. The error names both files, or
  the file and the copy another server build already deployed. Give the files
  distinct (hashed) names, or rebuild the stale build so the bytes agree.
  Builds that already shared identical bytes at a URL can move it to new bytes
  over several builds. While they disagree, each build warns and names the
  differing files. It fails when no deployed copy exists yet, or when the
  disagreeing records all predate the agreement (for example, after a server
  build whose manifest was withheld). Rerun that server build. A build that
  fails this way leaves `.amplify/` and its records unchanged, so rerunning the
  previous commands recovers.
- The plugin records the server-emitted files it deployed in
  `.amplify/server-assets.json`. Clearing Vite caches, reinstalling with
  `npm ci`, or giving each build its own `cacheDir` does not affect it.
  Deleting `.amplify/` resets the deployment and the records together.
  Recorded paths are project-relative, `../` paths included, so a renderer in a
  sibling workspace package keeps its assets, and a checkout moved or copied to
  another directory resolves its own outputs.
- Each server build is recorded by its config file, environment and entry
  modules. Separate config files, environments and several `vite build --ssr`
  commands with different entries coexist. Rebuilding the same entry with the
  same config file replaces the earlier build’s assets, even under another
  mode or into another `--outDir`. To build one entry as parallel variants
  (locales, brands), give each its own config file:

  ```sh
  vite build --config vite.en.mjs --ssr src/catalog.mjs --outDir dist/en
  vite build --config vite.fr.mjs --ssr src/catalog.mjs --outDir dist/fr
  ```

- A server build’s assets leave the deployment on the next build after you
  delete its entry file or its config file. Removing a custom environment from
  its config file does the same for the next build of that config file and
  mode. Builds from other config files or modes leave it deployed. Entries a
  plugin provides virtually never count as deleted.
- If the build writes `.amplify/deployment-manifest.pending.json` instead of
  the manifest, its warning names the missing entrypoint or imported file (or
  says the SSR entry has not been built yet). Build it, then rerun the Vite
  build. Rebuild the client after removing the server or switching its routes
  between `/` and a prefix. Edits to the declaration’s entrypoint or prefixes
  take effect on the next build of either half.
- `vite dev` runs a declared server under `node --watch`, so the server
  restarts when its entrypoint or an imported file changes, and Vite restarts
  when `amplify.jsonc` changes. In `server.middlewareMode`, your app runs the
  dev server. Use `npx vite preview` to check what deploys: it serves the built
  deployment (`.amplify/static/` and the packaged server), not
  `build.outDir`. Preview with the same `base` the build used. The packaged
  static tree lives under that base, and a preview under another base falls
  back to the configured output directory and warns.

## Static hosting

- `appType` controls routing. Both `spa` and `mpa` serve `about.html` at
  `/about` and `docs/index.html` at `/docs/` for HTML requests. The default
  `spa` falls back to `index.html` for unmatched `GET` and `HEAD` requests
  accepting HTML or omitting `Accept`. A missing `/favicon.ico` returns 404.
  `mpa` returns 404 for unknown pages. `custom` serves files and directory
  indexes. Hosting also serves `/docs` as a directory in `mpa` and `custom`,
  and every directory spelling carries the index file’s cache policy.
- A subpath `base` redirects `/` and `/index.html` there (302) and drops the
  query string. A CDN `base` (an absolute or `//` URL) deploys under the URL’s
  path. A relative base serves from the root and can break SPA deep links.
  Check URLs rewritten by `experimental.renderBuiltUrl` against the deployed
  paths.
- Keep `build.outDir` outside `.amplify/`. The build fails if they overlap. The
  adapter honors `output.dir` and reports which directory it deploys if there
  are several. `emptyOutDir: false` ships stale files too. Static output
  excludes `.vite/` and custom `build.manifest` and `build.ssrManifest` paths.
  Library builds (`build.lib`) fail. Vitest skips the plugin, but
  `vite build --mode test` still packages the app.
- Content-hashed files get one year of immutable caching
  (`public, max-age=31536000, immutable`) when the bundler identifies the hash,
  including `[hash]` in naming callbacks and hashed workers. Other files get
  `public, max-age=0, s-maxage=3600`. The signal comes from the installed
  bundler. Rolldown before 1.4.0 (bundled with Vite 8.0 to 8.4.1) does not flag
  hashed assets, so hashed CSS, images and other assets keep the revalidating
  policy there. Hashed workers cache immutably on every Vite major. Sourcemaps
  keep the revalidating policy on every Vite major.
  `.html` documents keep it even when the name is hashed, because their URLs
  are shared and bookmarked, and a copy cached for a year cannot be fixed from
  the server.

## Production response headers

The `headers` option sets response headers on matching static and server
routes, or `cacheControl` on matching static files.

```ts
amplify({
  headers: [
    {
      path: "/**",
      headers: { "Content-Security-Policy": "frame-ancestors 'none'" },
    },
    { path: "/runtime-config.json", cacheControl: "no-store" },
  ],
});
```

Paths are relative to the client build’s `base`, also for files a renderer
deploys under its own `base`. `*` matches within a segment. `/docs/**/*.json`
matches JSON files at any depth under `docs`. A percent-encoded character is
always literal: `%2A` matches a `*` in a file name, never a wildcard. Later
rules win for the same header or cache policy. A `cacheControl` rule that
matches no deployed file prints a warning.

Vite’s `server.headers`, `preview.headers`, and proxies apply only locally. The
build warns about proxy rules whose paths no declared server handles. Set
production redirects and rewrites in `amplify.jsonc` under `routes`. The
hosting emulator reads only the manifest, so those routes do not apply there.

## Optional API server

A static site can call an Amplify backend directly. To run your own Node HTTP
API alongside it, add `servers` to `amplify.jsonc`. The Vite adapter packages
it.

```json
{
  "servers": {
    "api": { "entrypoint": "server.mjs", "routes": ["/api"] }
  }
}
```

In `server.mjs`, listen on `process.env.PORT`, and on `process.env.HOST` if
you pass a host. Requests to `/api` and its subpaths reach the server with the
path unchanged. Other paths serve the site. A deployment runs one server, so
an existing SSR server at `/` can handle API routes itself.

With `amplify({ ssr: true })`, a prefix API like this one joins the handler in
the same deployment. It runs as its own process with its own `PORT`, `HOST`
and module cache, so code that reads them at module load works however its
imports overlap with the page entry’s. In the deployment and in
`vite preview`, it starts in the directory of the Vite build that produced its
entrypoint, or in the page compute’s directory when the entrypoint is a source
file no build produced. A crashed API restarts after a second while pages keep
serving, and its prefixes answer 502 until it listens. In `vite dev` it runs
from the project root under `node --watch`.

Streamed responses such as Server-Sent Events pass through without buffering.
In `vite dev`, `vite preview` and the combined `ssr` server, headers the API
flushes reach the client right away, and a stream the API drops ends the
client’s response, so an `EventSource` reconnects. Hosted, the platform
delivers response headers with the first body byte, so start an event stream
with a comment line (`: open\n\n`) when a client waits for
`EventSource.onopen`.
