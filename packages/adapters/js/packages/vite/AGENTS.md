# Agent instructions for `@aws-amplifygen3/adapter-vite`

The `amplify()` Vite plugin (Vite 6, 7 and 8). It writes `.amplify/` from
`vite build` output: a static route plan that mirrors `vite preview`, the
static files, and one compute when a server is declared or `ssr` is set. The
workspace rules in [`../../AGENTS.md`](../../AGENTS.md) apply, and
[`README.md`](./README.md) documents user-facing behavior.

## Boundaries

- `@aws-amplifygen3/adapter-nodejs` owns the `servers` block and compute
  packaging: `server.ts` calls its `readAmplifyConfig` (`./config` export) and
  `contributeServer` (trace, `include`, conditions, working directory). This
  package owns the static plan, route order, merging server-emitted assets, and
  coordinating client and server builds. Don't reimplement the other side.
- `writeManifest` loads deployment-manifest's validator and regex check with
  dynamic `import()`, and `server.ts` loads adapter-nodejs's `contributeServer`
  the same way only when a server is packaged. Vite commands that write no
  manifest therefore never load the packaging code, nor, on Node.js 22 before
  22.12, print the JSON-module `ExperimentalWarning` deployment-manifest's
  schema import triggers. Static imports from both packages are type-only.
  `readAmplifyConfig` is also a dynamic import, run on every build and every
  dev or preview start.
- adapter-nodejs resolves from the workspace during development, so this
  package can use an option no published release has. Ship an adapter-nodejs
  changeset with it, and `npm run version` raises this package's range
  (`updateInternalDependencies: "patch"`).

## Source Map

- `index.ts`: exports `amplify` as the named and default export, and the
  `AmplifyOptions` and `HeaderRule` types.
- `plugin.ts`: `amplify()`: hooks, build and serve state, emit lock, evidence.
- `emit.ts`: stages and publishes `.amplify/`, route order, shared-URL rules.
- `routes.ts`: static route plan, cache policies, clean URLs, header rules.
- `canonical-path.ts`: canonical request-path spelling, `base` normalization.
- `hashed-files.ts`: content-hash detection per engine, worker build recording.
- `server-assets-state.ts`: `.amplify/server-assets.json` and its producers.
- `server.ts`: the declared server: read, package, run locally, project root.
- `imports.ts`: unresolved static local imports of the server entrypoint.
- `local-routing.ts`: manifest route evaluation and forwarding for dev/preview.
- `fetch-handler.ts`: generated SSR server, runtime copy, dev HTML injection.
- `ssr-runtime.ts`: the packaged fetch-handler server and the multiplexed API.
- `markup-fetch.ts`: URLs an HTML document makes the browser fetch (parse5).
- `css-fetch.ts`: URLs a stylesheet makes the browser fetch (css-tree).
- `ref-liveness.ts`: reachability of `ROLLUP_FILE_URL` refs (eslint-scope).

## Plugin Shape and Build State

- `amplify()` returns `[observer, plugin]`, so a wrapper types its return as
  Vite's `PluginOption`. The engine stops `resolveFileUrl` at the first
  non-null result, so the observer (`enforce: "pre"`, hook `order: "pre"`)
  records each file name and returns `null`, ahead of user plugins and
  without changing any URL. `recordFileUrlResolutions` also wraps every
  resolved plugin's own `resolveFileUrl`, for a user hook sorted earlier.
- A resolution reaches only the instances of the build it happened in:
  `fileUrlSinks` is a `WeakMap` keyed by resolved config and environment, so
  overlapping builds in one process never trade ownership, and a finished
  build's objects are released.
- The main plugin is `enforce: "post"` so other plugins' output deploys. Its
  `closeBundle` is `order: "post"`, `sequential: true` so an earlier plugin's
  async `closeBundle` (a service worker generator) finishes before the copy.
  It emits only for an environment whose `writeBundle` ran this cycle, so a
  failed build emits nothing.
- A build's mutable data lives in a `BuildState` keyed weakly by its top-level
  resolved config (`environment.getTopLevelConfig()`), never by the options
  object or the instance: one `amplify()` result can serve overlapping
  builds, and two overlapping `build()` calls can share one inline config.
  Builder environments coordinate through the state file, not memory.
- Each dev or preview server has a `ServeSession` keyed by its resolved
  config, and dev teardown is keyed by the listening `httpServer`. Two servers
  on one instance keep their own declaration, port and middleware-mode flag,
  and `server.restart()` stops only its own generation.
- Take the environment from the hook context (`environmentName`,
  `isServerBuild`): with `builder.sharedPlugins` the last `configResolved`
  overwrites `config`. Only `consumer: "server"` builds repackage the server.
  Only the environment named `client` emits the deployment, so other client
  environments build without touching it.
- `build.lib` throws: a library build produces a package, not a site.

## Writing `.amplify/`

- `.amplify/` goes in `findProjectRoot(config.root)`: the nearest directory
  with `amplify.jsonc` or `amplify.json`, else the nearest `package.json`,
  never past `.git`. An Amplify config outranks a nested `package.json`, so a
  frontend with its own package still sees the parent's declared servers.
- Every writer runs in `withEmitLock`: an in-process queue per project root
  plus the lock directory `.amplify/.emit-lock`. Two writers interleaving can
  each see the other half missing and strand a pending manifest. The lock
  lives in `.amplify` because parallel processes can have different temp
  directories. It goes stale after 15 s without its 5 s heartbeat, and a
  build that waited 120 s proceeds, so a wedged lock never deadlocks builds.
- The state file and server completeness are read inside the lock, as late as
  possible, because a parallel server build may have written the entrypoint
  while this build ran.
- A writer that publishes (the client emit or a completing refresh) assembles
  the whole next artifact (compute, static copy, merged server assets,
  manifest) in `.amplify/.stage-*` and validates it, then publishes entry by
  entry with the manifest last. An entry that cannot be replaced in place
  moves aside into `.amplify/.retire-*` first. A failure during assembly (a
  server syntax error, a dangling symlink in the output, a merge conflict)
  leaves the deployed artifact byte-identical. A reader during publish always
  finds a manifest, and never one naming files not yet landed. Withholding
  removes the manifest and writes the pending file in place.
- Staging sits inside `.amplify` so publishing stays a same-filesystem rename
  when `.amplify` is a symlink to another volume.
- The client emit deletes every top-level entry it did not stage (the lock
  excepted), so `plugin.ts` writes the state file back afterwards.
- The manifest is withheld (`deployment-manifest.json` removed,
  `deployment-manifest.pending.json` keeps the plan) when the server cannot
  start, when it switches between prefix API and page server, or when its
  declaration disappears. A deployment never packages a server whose
  declaration is gone, whose role changed, or whose entrypoint or static
  relative imports are missing.
- "Cannot start" is a missing entrypoint or a static `./`/`../` import that
  does not name an existing file by Node's ESM rules: query and fragment
  stripped, escapes decoded, no extension or directory-index guessing.
  `imports.ts` passes anything else (bare specifiers, `import()`,
  `require()`, unparsable files) because a false positive withholds a working
  deployment.
- An `outDir` overlapping `.amplify` throws. `.vite/` and string
  `build.manifest`/`build.ssrManifest` paths stay out of every copy. When a
  build writes several directories, `pickOutDir` deploys the configured one
  (else the last written) and names the rest.

## Server Builds and `server-assets.json`

- The file exists only when a server is declared or `ssr` is set. It sits
  beside the deployment, so it survives cache clears, `npm ci` and per-build
  `cacheDir` choices, is never shared between apps, and resets with
  `.amplify/`.
- A producer is its environment, config file and sorted entry ids
  (`producerKey`). Mode and output directory change between releases of one
  input, so keying on them loses a live producer's assets or ships a stale
  one's. Separate config files and independent `--ssr` entries coexist.
  Rebuilding the same entries under another mode or `--outDir` supersedes the
  old record and retires its files.
- Entry ids of real files are project-relative (`../` kept for workspace
  siblings). Plugin-supplied ids are NUL-prefixed, with project-local paths
  relativized. A moved checkout keeps one identity per producer, and a virtual
  entry never counts as deleted.
- A `../` entry missing at the current root but present at the recorded root
  keeps naming the recorded location (a linked package that stayed put),
  unless its owning package traveled: the nearest `package.json` with a
  `name` (nameless `{"type":"module"}` manifests are skipped) sits at the same
  relative place with the same name. Then the entry was deleted or renamed
  here. Removing that whole package from a copy keeps the producer alive.
- Paths are project-relative. File keys are public paths (the producing
  build's `base` plus the output name). Copying, conflicts, ownership,
  retirement and routes all key on them, so two bases never alias and moving
  a producer's base retires its old URLs.
- A refresh retires only its own files that no build emits, never a file
  another producer or the client owns, and co-claims a file another producer
  already deployed. `pruneRemovedProducers` drops producers whose
  config or real entry file is gone, or whose custom environment the
  recording config file and mode do not declare (`ssr` and `client` exempt).
- A recorded asset missing from its build output gets a warning and keeps its
  deployed copy: deleting it would 404 a healthy renderer.
- Client precedence: each client emit reads `clientFiles` from the
  materialized output (symlinks followed, as the dereferencing copy ships
  them) before judging anything, and persists it whenever a server is
  expected, the first build included. No server reconcile writes, holds, owns,
  retires or rejects a URL on it, even when a stale record names a server
  owner.
- A server-only build with no deployment on disk records its outputs and
  leaves every shared-URL judgment to the build that merges the halves, which
  knows the client inventory. Every refresh reconciles every producer's
  recorded outputs, so a completion deploys files a withheld build never
  copied.
- A refresh records its outputs before packaging (a parallel client build
  needs them) and restores the state bytes if packaging throws. `lastRefresh`
  advances only on a `completed` or `refreshed` outcome. Rerunning the same
  commands after fixing the sources recovers.

## Shared URLs Between Producers

- `agreed` holds each shared file's agreed hash and the revision that
  established it. A claimant is current when it is the running build or has
  refreshed since then, else stale, so the verdict does not depend on which
  producer ran last.
- `assertNoServerAssetConflicts` decides before anything is wiped or copied:
  - Same bytes: agreed. The mark renews once every claimant has refreshed
    since it, and the next mover is a first mover again.
  - Different bytes with no agreement: the build fails naming both files,
    since either pick serves one build's bytes at the other's URL.
  - A sole claimant whose bytes differ from a copy another producer deployed:
    the build fails.
  - One current mover against stale claimants: the mover serves, with a
    warning naming the stale producer.
  - A mover against a co-owner that re-confirmed the agreed bytes: the agreed
    copy serves, since that co-owner may be about to follow.
  - Competing movers: the URL holds its published bytes until the owners
    agree, and fails only when no published copy exists.
  - Disagreeing claimants with none current (an output that changed without
    a successful refresh): the build fails.
  - A disputed URL the client emits: the client's copy serves, with a
    warning.
- A held file outside the client's base keeps its own exact route, so a
  client-only rebuild never hands a disputed URL to the page server.
- `copyServerAssets` retires obsolete owned paths and prunes emptied
  directories before installing, so a file can become a directory or the
  reverse. An empty directory in a file's way is removed. One holding files,
  or a file on the new file's parent chain, fails naming the blocker's owner.

## Routes and Caching

- Route sources and targets come from `canonical-path.ts`. The platform keeps
  the client's spelling of pchar sub-delims (`!$&'()*+,;=:@`), so
  `canonicalPathFragment` accepts raw and encoded forms of those, and every
  other character has one spelling.
- `normalizeBase` decodes the base (Vite writes it verbatim into URLs),
  serves a relative base from `/` (`planRoutes` warns when spa uses one,
  because deep links break), and deploys an absolute-URL base under its
  pathname.
- The plan mirrors `vite preview`, the README's local check of a deployment.
  The static origin never resolves `.html`, so clean URLs are rewrites, which
  carry no `cacheControl` but re-enter the table at the file's own route.
  Rewrites answer GET and HEAD behind preview's Accept gate, spa adds a
  catch-all and a 404 for a missing `/favicon.ico`, and a subpath base gets
  302s from `/` and `/index.html`.
- A directory rewrite skipped by the Accept gate would fall through to the
  origin's index. A second rewrite to `missingTargetUri` returns the 404 that
  preview gives.
- Every static route sets `cacheControl`: a manifest with any route loses the
  platform's default caching. The origin serves a directory's index for every
  directory spelling, so in mpa and custom each spelling gets a route with the
  index's policy (under a grouped prefix it would inherit `immutable`).
- `composeRoutes` order: headers routes (they never terminate), prefix compute
  routes, the static plan, then a page server's `^/.*$`, so emitted assets
  keep their static routes and caching.
- `spa` and a page server never group hashed files into one prefix route: it
  would answer every path under the prefix, 404ing spa fallbacks and paths the
  server renders.
- With a page server, built `.html` files are renderer templates without
  static routes. `publicDir` html keeps its route only when byte-identical to
  the `publicDir` file (a built template overwrites a same-named public file),
  and so does html the build references as a URL (`urlAssetHtml`).
- When a server refresh changes the html set under the client's base, clean
  URLs regenerate by the client plan's rules under the client's recorded
  `staticAppType`, since a function config can give the renderer another
  appType. Exact routes of files other owners keep are never dropped or
  shadowed, because an html file's extensionless spelling can be a real file.
- `routesToCompute` mirrors the platform: first match wins, a failed
  condition skips the route, headers routes never terminate, a fallback-less
  rewrite re-enters the table (5 at most), and a repeated query parameter
  reads its last value.

## Header Rules

- `*` spans one segment, `/**/` zero or more whole segments, `**` anything.
  Wildcards are read before decoding, so `%2A` is a literal star, and encoded
  and decoded spellings meet on one form. The last matching rule wins.
- Rule paths are relative to the client build's base for every file, renderer
  files under another base included, so a rule gives one policy in either
  build order. Headers routes, cacheControl selection and diagnostics share
  that one reading.
- Unmatched `cacheControl` rules are reported only against a complete
  inventory, so a client build never flags a file a server build will emit.

## Content-Hashed Files

- `collectImmutableFiles` needs engine evidence, never name shape alone. An
  explicit `fileName` never reaches the hash template, and when more files
  match than the template was applied, one is an alias and none are immutable.
- Template records are per wrapped `assetFileNames`, so counts never mix
  across outputs or environments, and each output consumes its record so a
  watch rebuild counts afresh.
- `.html` is never immutable: page bytes change while their URLs stay put, and
  a stale page cached for a year cannot be corrected from the server.
- Vite re-emits worker output without hash signals, so a recorder inside
  `worker.plugins` runs the same evidence rules in the inner build. Only exact
  names it saw qualify: an unhashed worker URL, an inlined worker or a
  lookalike name revalidates. The evidence persists across watch cycles,
  because Vite reuses its cached worker bundle without rerunning the build.

## Html Ownership

- An emitted `.html` is a URL resource exactly when a live consumer resolves a
  reference to that output in this render. Everything else is the renderer's
  template. Labels, shared source files, provenance and navigation strings
  grant nothing, and per-cycle evidence (`urlAssetHtml`, `builtUrlAssets`,
  observations) resets, so dropping the import hands the URL back that cycle.
  With no `viteMetadata` on any chunk, the module graph's `?url` ids and then
  the recorded original names decide.
- Consumers (`isUrlAssetHtml`): a live worker's record, Rollup's
  `referencedFiles`, a reference id resolved in a rendered module, or an
  `importedAssets` entry with a current witness. Witnesses: `renderBuiltUrl`
  from a live host, a consumed `?url` module resolving to this output, a
  `new URL(..., import.meta.url)`, or a browser-fetched HTML or CSS position.
- `importedAssets` can keep stale entries across Vite 8 watch rebuilds, so it
  never decides alone.
- If the engine reported any `resolveFileUrl` resolution this render, the set
  is complete and an unreported reference is dead, since object properties
  and destructured halves tree-shake below binding granularity. Only an
  engine that reports none falls back to `ref-liveness.ts`.
- Reference ids are read from each module's final code (`getModuleInfo`) at
  `writeBundle`, so late plugins, post transforms and load hooks count, and a
  parallel environment never sees another's graph.
- Never decide reference liveness by searching rendered text for the URL: a
  valid `resolveFileUrl` can compute it at runtime, join segments or
  percent-encode it, and a navigation string can match it by accident.
- A `new URL` mention counts only with `import.meta.url` as its base, the
  shape the bundler emits. Other bases are navigation or foreign origins.
- URL text matching (`urlSpellings`, `textMentionsUrl`) covers the
  base-joined path and the path relative to the mentioning file, each raw,
  encoded or `%`-escaped, and is boundary-checked, so a longer URL containing
  the path is no match. A file's own text never counts for itself.

## Worker Liveness

- Worker records are keyed by the worker's source module and replaced on every
  inner rebuild, an empty one included, so twins at one entry name keep
  separate records and a rebuilt worker drops what it stopped referencing.
- A record is live when its import module renders with exports intact (a
  tree-shaken worker keeps a side effect but loses them), or when an entry
  owner file is current and witnessed. Liveness chains to the children a live
  worker consumes or names.
- Liveness flows from a worker's entry toward its imports: a lazy chunk two
  workers share never activates the other worker's record.
- An owner file vouches only for the record whose code it contains. After a
  byte-rewriting pass, every string literal in the recorded code that names
  the record's assets or sibling chunks must still appear. A bare basename
  counts only beside the referencing chunk, so an unrelated log message that
  `drop_console` removes carries no identity.
- `renderBuiltUrl` calls count only from a live host: a call made while
  building a worker the app eliminated is no evidence.

## Reachability Fallback

- `ref-liveness.ts` judges each occurrence of a `ROLLUP_FILE_URL` reference by
  the smallest part holding it: a declarator, a destructured half (kept whole
  across a rest element unless the engine splits it), or a top-level
  statement, which runs when the module renders. Parts are live from rendered
  exports (aliases included), and scoping comes from eslint-scope, so a
  parameter, catch binding or inner local shadows a top-level name.
- Constant branches are dead, `import.meta.env.DEV`/`PROD` included. An
  initializer counts as executed when it contains a call, `new`, tagged
  template, `await`, assignment, update or module-level getter read, except a
  `@__PURE__` call (where the engine honors it) or `new URL` of the global
  `URL`. Class static blocks, static fields and computed keys run at
  definition, and a getter read through an alias executes. Where the engine
  shakes properties, an object literal read only through static keys keeps
  only those properties.

## Fetch Semantics

- `markup-fetch.ts` and `css-fetch.ts` own which positions the browser fetches.
  parse5 and css-tree do the parsing, and `css-fetch.ts` reads `@import`
  targets and Raw nodes itself.
- Each URL resolves through its own document's base chain: a srcdoc document
  inherits its parent's effective base and applies its own `<base>` to its own
  elements, and a `<base>` in a shadow root rebases nothing. Only the
  resulting same-origin pathname matches, so a page named in a query or
  fragment was never requested.
- Rules match element and attribute namespace: `href` outranks
  `xlink:href`, `disabled` turns off only a stylesheet, `nomodule` only a
  classic script, any JavaScript MIME essence executes, an iframe `src` beside
  `srcdoc` never loads, and only a valid declarative shadow root on a host
  that supports one loads its content.
- srcset splits on ASCII whitespace only, and invalid descriptors drop their
  candidate as in Chromium (case-sensitive units, no leading plus).
- `<input src>` fetches only for an image button, `<source>` only inside
  `<picture>`, `<video>` or `<audio>`, `<track>` only when `default`, and a
  `<style>` with a non-CSS `type` is text.
- In CSS a URL fetches only where the engine loads it: an at-rule prelude is a
  test or a name, except an `@import` target. Every `@import` target is read
  from the prelude source by one escape-exact reader, whatever css-tree made
  of the prelude. CSS whitespace is ASCII-only, a hex escape eats one
  whitespace (CRLF counts once), and an escaped space stays in an unquoted URL.
- Page metadata never counts: anchors, canonical links, data and ARIA
  attributes, a custom element's `href` or `data`, JSON-LD, script text, inert
  `<template>` content, and `url()` in a comment or quoted string.

## Dev

- Serve hooks are inert when `VITEST` is set (decided once per instance), and
  dev starts nothing under `server.middlewareMode`: that app is the server,
  and a second copy would double every startup effect.
- The server runs under `node --watch`, so editing any import restarts it. Its
  entrypoint is watched directly (Vite's watcher ignores build output
  directories) and starts once written. `amplify.jsonc` is watched even when
  absent, and creating, editing or deleting it restarts Vite.
- Forwarding runs after Vite's own middlewares, like the native proxy, so CORS
  and host checks answer first (Vite 6 installs them after plugin
  pre-middlewares). A pre-middleware pins `req.url` before the html fallback
  rewrites it. User proxy rules win.
- Prefix keys come from the declaration as finally resolved, never
  `server.proxy`, since a late root-selecting plugin can replace both. A page
  server gets what Vite's middlewares leave over, under any base.
- A closed client destroys the upstream request, so an event-stream
  subscription never stays open. `relayUpstreamResponse` flushes headers at
  once and ends the downstream when the upstream dies mid-stream. Dev,
  preview and the packaged API proxy share it.
- Forwarded requests carry `x-forwarded-proto` from the local socket, as the
  edge overwrites it on every hosted request.
- Proxy rules for prefixes no declaration routes get a build warning: they
  have no backend once deployed.

## Preview

- Preview serves the built deployment: `configResolved` points `build.outDir`
  (and Vite 8's client environment) at `.amplify/static/<base>`, so Vite's own
  static serving (ranges, ETags, content types, preview headers) behaves as
  deployed, and a stale or custom `output.dir` never previews an old release.
- The choice uses the final root and base, gated by a tag the `config` hook
  returns into that resolution, so overlapping previews on one instance each
  serve their own deployment. A base without packaged files warns and falls
  back to the configured `outDir`.
- The packaged compute runs from the manifest and is routed by its routes, so
  declaration edits change nothing until the next build. The child gets the
  launcher's hosted variables, and `VITEST`, `VITEST_POOL_ID` and
  `JEST_WORKER_ID` are removed so entrypoints still run their `main()`.

## `amplify({ ssr })` and the Packaged Server

- The ssr build must emit exactly one entry chunk. `__amplify-ssr-server.mjs`
  is a few generated lines (two imports and a `startServer` call, plus an API
  block when multiplexed) around `__amplify-runtime.mjs`, so behavior lives in
  compiled, type-checked code. Dev runs the same handler selection, request
  and response conversion, and upstream relay. The wrapper's imports are
  literal for the trace and URL-encoded, since `#`, `%` or a space in a file
  name would change what a specifier names. The API graph rides a dynamic
  import nothing calls.
- `ssr-runtime.ts` imports only `node:` built-ins, since its copy sits where
  no package resolves.
- A remembered wrapper (`ssrServer` in the state) is regenerated from the
  current declaration before any packaging, a reused plugin instance
  included, so new prefixes never route to the page handler. When the
  remembered entry file is missing, the record is dropped and the manifest
  withheld.
- One compute serves a deployment, so a prefix server runs as a child process
  with its own `PORT`, `HOST` and module cache. Requests in its first 15 s
  wait for the listener, a crash respawns after 1 s, and its prefixes answer
  502 while pages keep serving. A `routes: ["/"]` server conflicts.
- The default export wins over a named `fetch` export, through CommonJS
  interop too, with a warning, so ESM and CJS builds pick the same handler.
- `request.url` takes its scheme from `x-forwarded-proto` or
  `cloudfront-forwarded-proto` (http or https only), else the socket, and
  `request.signal` aborts when the client disconnects first.
- In dev the handler loads through `ssrLoadModule`. A complete UTF-8 page gets
  `transformIndexHtml`, so hooks that edit markup behave as native SSR. A
  streamed or non-UTF-8 page (except UTF-16, which passes through untouched)
  gets Vite's injections spliced into its bytes, each at its own target, so
  shells flush and script order holds. Only the complete path can add
  `html.cspNonce` to the handler's own tags.
- `ssr.include` and a declaration's `include` merge into the one compute. They
  are the explicit contract for files the handler picks at runtime.

## Runtime Conditions and Working Directory

- `ssrRuntimeConditions` uses the server environment's own
  `externalConditions` when it declares any, since padding them with the
  top-level `ssr.resolve` value records a set no launch uses. It drops the
  structural defaults and expands `development|production` to the mode.
- Each producer record keeps its own `conditions`, and the client pass
  replaces or clears `clientConditions` before the union is built, so a
  retired declaration never displaces the active branch. Packaging traces
  under the union of all of them, whichever build runs last.
- adapter-nodejs traces `node` plus `node-addons`, the `--no-addons` set, and
  every subset of up to five extras. Past five it covers every combination of
  the contributors' sets (`packagingConditionGroups`) plus all and none.
- The compute starts in the directory of the build that produced its entry,
  from that producer's `workingDirectory` and `builtEntries`, so a renderer
  reads relative files as its dev command does. A declared entrypoint that no
  build produced starts in the last server build's directory
  (`state.workingDirectory`). A client-only or ancillary build reuses either,
  and falls back to its own directory only when neither exists.
- The multiplexed API starts in its own entry's build directory, which the
  artifact always contains (`applicationDirectories`). A source-only API gets
  none and inherits the compute's, so unrelated rebuilds never move it. A
  server environment that builds before the page entry exists still records
  its directory and outputs for the build that packages the server.

## Dependencies

- `parse5`, `css-tree` and `eslint-scope` are runtime dependencies because
  html ownership is decided from real parses. Their `engines` must cover
  `node: ">=22"` so a strict install on Node 22.0 succeeds: `eslint-scope` 9
  requires `^22.13.0` on Node 22, so it stays on `^8.4.0`.

## Engine and Version Differences

- Rolldown is detected by `this.meta.rolldownVersion`. There the per-item
  `immutable` flag is the only hash signal and `assetFileNames` is not
  wrapped. Rollup chunks show hashing through the placeholder in
  `preliminaryFileName`, assets through recorded `[hash]` template use.
- Rollup expands `[hash]` and `[hash:0]` to 8 characters and `[hash:n]` to
  `min(n, 21)` (`hashPattern`).
- `engineShakingFor` distinguishes Rolldown before 1.2 and the 1.2 line. Later
  Rolldown and Rollup share `ROLLUP_SHAKING`.
- `imports.ts` uses `parseSync` when Vite exports it (8), else `parseAst`.
- Vite 8 preview serves the client environment's `outDir`, 6 and 7 the
  top-level one, so preview sets both.
- Vite resolves an unset `resolve.externalConditions` to `["node"]`, plus
  `module-sync` on some majors.

## Tests

- `test/<module>.test.ts`: unit tests. `fetch-semantics.test.ts` covers
  `markup-fetch.ts` and `css-fetch.ts`. `plugin.test.ts` runs real builds.
- `test/fullstack.test.ts`: builds, dev, preview and packaged compute in
  temporary projects. It is the slow file (about 90 s, against a few seconds
  for the rest). Dev and preview cases clear `VITEST` with `withoutVitest`.
- `test/integration/versions.test.ts`: one app built with Vite 6, 7 and 8 from
  the registry, manifests compared. Needs `TEST_INTEGRATION` and network.
- `test/e2e/`: builds each fixture and checks routing through the hosting
  emulator. Needs `TEST_E2E`.

From `packages/adapters/js`, after `npm run build` (the tests load
adapter-nodejs, deployment-manifest and the emulator from `dist/`):

```bash
npm test -w packages/vite                  # unit tests, fullstack included
npm run test:integration -w packages/vite  # adds integration/
npm run test:e2e -w packages/vite          # test/e2e only
cd packages/vite && npx vitest run test/routes.test.ts
```

CI: `ci` runs the unit tests. `vite-integration` builds the four e2e fixtures
with the packed adapter (spa on `vite@6`, `vite@7` and `vite@8`) and checks
each `.amplify/` with `scripts/output-tests/vite.mjs`. No workflow runs
`test:integration` or `test:e2e`.

## Pitfalls

- Tests run the plugin from `src/`, so `emitSsrRuntime` type-strips
  `src/ssr-runtime.ts` with `module.stripTypeScriptTypes`. Keep it to erasable
  syntax: no `enum`, `namespace` or parameter properties.
- A routing change needs matching assertions in `test/e2e/pipeline.test.ts`
  and `scripts/output-tests/vite.mjs`.
- A TypeScript server entrypoint runs in dev through Node's type stripping on
  Node.js 22.18 and later, but the build packages compiled JavaScript only,
  and `runDeclaredServer` warns.
