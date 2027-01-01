# Amplify Node.js adapter

Package a Node.js HTTP server with the customer command:

```bash
npx @aws-amplifygen3/adapter-nodejs build [project-root]
```

The command writes an Amplify artifact to `.amplify/` by default. It produces the
artifact only. This documentation makes no claim about how a later deployment
command consumes that output.

## Build command

The optional `project-root` defaults to the current directory. These flags
configure the artifact:

- `--entrypoint <path>` selects the project-relative server entrypoint.
- `--route <prefix>` adds a route prefix and can be repeated.
- `--static-dir <path>` selects a project-relative static directory.
- `--output-dir <path>` changes the output directory from `.amplify/`.
- `--server-name <name>` changes the compute name from `default`.
- `--no-trace` packages the whole project instead of the traced dependency
  closure (see "Dependency tracing").
- `--verbose` prints the full stack trace for any failure.

A configuration mistake is reported as its message alone, with no stack trace:
the trace names adapter internals rather than anything you can act on. Pass
`--verbose` to see it anyway. An unexpected failure is an adapter bug and always
prints its stack.

You can supply the server configuration with flags:

```bash
npx @aws-amplifygen3/adapter-nodejs build ./app \
  --entrypoint dist/server.js \
  --route /api \
  --route /events \
  --static-dir public \
  --output-dir .amplify \
  --server-name api
```

You can instead place the same concerns in `amplify.jsonc`:

```jsonc
{
  "servers": {
    "api": {
      "entrypoint": "dist/server.js",
      "routes": ["/api", "/events"],
      "static_directory": "public",
    },
  },
  "deploy": {
    "output_directory": ".amplify",
  },
}
```

The build command infers nothing. If neither `--entrypoint` nor
`servers.<name>.entrypoint` supplies an entrypoint, the build stops and tells
you to add one of them. The programmatic API is different: `packageServer` and
`contributeServer` fall back to inference when no `servers` map is passed, under
the rules in [Programmatic server declarations and
inference](#programmatic-server-declarations-and-inference).

Precedence is all-or-nothing for each concern:

- `--entrypoint` defines the server entirely from flags. The command ignores
  the complete `servers` block and prints a warning. Routes, the static
  directory, and the server name must then come from their flags if needed.
- `--output-dir` overrides `deploy.output_directory` independently. The
  command warns when both are present and differ.

Using `--route`, `--static-dir`, or `--server-name` without `--entrypoint` is
an error. The message names both valid choices: add `--entrypoint`, or remove
the orphaned flags and configure the server in `amplify.jsonc`.

The published Amplify JSON Schema doesn't list `servers` or
`servers.<name>.static_directory`, so editors won't autocomplete these
adapter-level keys. The schema accepts additional root properties by default,
but that doesn't prove every hosting-platform config reader accepts them. The
flags path doesn't require an `amplify.jsonc` file.

### Project build order

When the customer's `package.json` contains a `build` script, it runs before
the adapter packages the server. A project without that script skips this step,
which is valid for a plain Node.js server that needs no compilation. If the
script invokes this adapter again for the same project, for example
`"build": "adapter-nodejs build --entrypoint server.mjs"`, the nested invocation
exits without packaging and the outer invocation packages the project once.

The entrypoint can name generated output such as `dist/server.js`. Its
existence is checked after the customer's build script finishes.

With dependency tracing on (the default), the entrypoint must be JavaScript. A
TypeScript entrypoint (`.ts`, `.tsx`, `.mts` or `.cts`) is rejected before the
build script runs: tracing follows imports in JavaScript only, so the modules a
TypeScript file imports would be missing from the artifact (see "Dependency
tracing"). Have the build script compile the server and point the entrypoint at
its output, such as `dist/server.js`. `--no-trace` packages the whole project
and does not apply this check.

### Configuration conflicts

The build stops when a server route of `/` would shadow a declared static
directory. Narrow the server routes to prefixes such as `/api`, or remove the
static directory if the server should own every request.

The build also stops in the inverse case: a server that declares narrowed
`routes` with no static directory and no framework static output. Nothing would
serve the paths outside those prefixes. Declare a static directory so it serves
them, or remove `routes` — a standalone server owns every path.

The build also stops when the static directory overlaps the output directory.
Move the static files outside the output directory, or choose a different
output directory. This prevents packaging output from being read as static
input or static input from being removed while the artifact is replaced.

## Package contents

The published package is compiled JavaScript with type declarations. The
`.ts` file under `dist/runtime/` (and its copy under `dist/bundle/runtime/`) is
a build-time template: the adapter bundles it into the compute launcher with
esbuild when it packages your server. esbuild itself is a declared dependency,
not vendored: its native binary is platform-specific, so your `npm install`
provides the one for your platform.

## Supported workloads

### Standalone server

A standalone server owns every request path. The server must start listening
when its entrypoint is loaded and must use `HOST` and `PORT` from the
environment. Hosted requests for a directory-style URL can arrive without
their trailing slash (`/docs/` as `/docs`), so handle both spellings the same
way.

```js
// server.mjs
import { createServer } from "node:http";

const host = process.env.HOST ?? "127.0.0.1";
const port = Number(process.env.PORT ?? 3000);

createServer((request, response) => {
  response.writeHead(200, { "content-type": "text/plain" });
  response.end(`received ${request.url}\n`);
}).listen(port, host);
```

A sole-producer caller packages that project with `packageServer`:

```js
import path from "node:path";

import { packageServer } from "@aws-amplifygen3/adapter-nodejs";

const projectRoot = process.cwd();

await packageServer({
  projectRoot,
  outputDir: path.join(projectRoot, ".amplify"),
  servers: {
    web: { entrypoint: "server.mjs" },
  },
});
```

### Static site plus API

A static-output adapter can add one Node.js server for API paths. For example,
the server can expose API and SSE endpoints:

```js
// api.mjs
import { createServer } from "node:http";

createServer((request, response) => {
  if (request.url === "/events") {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end("data: ready\n\n");
    return;
  }

  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify({ path: request.url }));
}).listen(Number(process.env.PORT), process.env.HOST);
```

The static-output adapter creates and owns the output directory, then calls
`contributeServer` and composes the returned data into its manifest:

```js
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

import { contributeServer } from "@aws-amplifygen3/adapter-nodejs";

const projectRoot = process.cwd();
const outputDir = path.join(projectRoot, ".amplify");
await mkdir(path.join(outputDir, "static"), { recursive: true });
await writeFile(path.join(outputDir, "static", "index.html"), "Hello\n");

const contribution = await contributeServer({
  projectRoot,
  outputDir,
  framework: { name: "Astro", hasServerCompute: false },
  servers: {
    api: {
      entrypoint: "api.mjs",
      routes: ["/api", "/events"],
    },
  },
});

const manifest = {
  version: 1,
  compute: contribution.compute,
  routes: [
    ...contribution.routes,
    {
      source: "^/.*$",
      target: { kind: "static" },
      fallback: { kind: "static" },
    },
  ],
  staticAssets: "static",
};

await writeFile(
  path.join(outputDir, "deployment-manifest.json"),
  `${JSON.stringify(manifest, null, 2)}\n`,
);
```

The caller remains responsible for validating the completed manifest and
keeping the contributed routes ahead of the static catch-all. Route evaluation
is first-match-wins. `contributeServer` also accepts a root route (`"/"`)
beside prefixes. It returns that route as a `^/.*$` compute route, which the
caller places after its static file routes, in place of a static catch-all,
so the server answers only the paths no static file serves.

## Programmatic server declarations and inference

Callers pass `servers` as a map from compute name to an object with a required
project-relative `entrypoint`, optional `routes` and an optional `include` list
(see "Dependency tracing"):

```jsonc
{
  "servers": {
    "api": {
      "entrypoint": "api.mjs",
      "routes": ["/api", "/events"],
    },
  },
}
```

Names must start with a lowercase letter, contain only lowercase letters,
digits, and hyphens, and must not be `middleware`. Entrypoints must remain
inside the project. When `routes` is omitted it defaults to `["/"]`.

An explicit `servers` map always takes precedence over inference. Without it,
the adapter applies only these rules, in order:

1. If `package.json.main` is a string and names an existing file, use it. If a
   string `main` names a missing file, inference fails without scanning other
   candidates.
2. Otherwise, use exactly one existing root-level `server.js`, `server.mjs`, or
   `server.cjs`.
3. If none exist, report that no entrypoint was found. If more than one exists,
   report an ambiguity error listing the sorted candidates and require an
   explicit `servers.<name>.entrypoint`.

The adapter does not infer an entrypoint from start scripts or dependencies.
`.mjs` is ESM, `.cjs` is CommonJS, and `.js` follows the `type` of the nearest
`package.json` at or above the entrypoint, with CommonJS as the default. The
nearest one wins even when it declares no `type`, matching how Node resolves the
file at runtime: a `dist/package.json` containing `{"type":"commonjs"}` makes
`dist/server.js` CommonJS under an ESM project root.

## Packaging ownership

`packageServer` is the sole-producer path. It recreates `outputDir`, assembles
the artifact in a sibling staging directory, validates and writes
`deployment-manifest.json`, and publishes the completed tree with one rename.
It never merges with an existing artifact.

`contributeServer` is the contribution-only path. The caller must provide an
existing output directory and owns that directory's lifecycle and manifest.
The function writes only under `compute/<computeName>/`; it never creates,
clears, or recreates the output root, and never reads, writes, merges, or
deletes `deployment-manifest.json`. It returns `compute`, ordered `routes`, and
`computeNames` for the caller to compose.

## Artifact and routing contract

`packageServer` emits this shape:

```text
<outputDir>/
  deployment-manifest.json
  compute/<computeName>/
    index.js
    package.json
    app/
      package.json
      <customer application and installed dependencies>
  static/                           # static-plus-API only
```

The managed compute entry is `compute/<computeName>/index.js` with runtime
`NodeJs-24.x`. Only the launcher is bundled; the customer application is copied
under `app/` with its module scope preserved. By default the copy is limited to
the entrypoint's traced dependency closure (see "Dependency tracing" below), so
an install's unused files never reach the artifact. The declared static
directory is copied to `static/` whatever its source name, because hosting
serves static assets only from that directory; `--static-dir dist` and
`--static-dir public` both produce `staticAssets: "static"`. A compute-only
manifest uses `staticAssets: ""`, the platform-supported sentinel for no static
asset root.

Declared route prefixes are anchored literal path prefixes. `/api` matches
`/api` and descendants such as `/api/users`, but not `/apixyz`. Prefixes are
never stripped or rewritten: the customer server receives `/api/users`
unchanged.

See [`@aws-amplifygen3/deployment-manifest`](../deployment-manifest/) for the manifest schema
and route target definitions.

## Runtime behavior

- Requests and responses stream without adapter buffering. Server-Sent Events
  are supported, including incremental `text/event-stream` responses.
- The launcher maps `AWS_LAMBDA_HTTP_ENDPOINT` to `HOST` and `PORT` before it
  loads the customer entrypoint. It sets `NODE_ENV=production` only when
  `NODE_ENV` is absent; an existing value is preserved. Other environment
  variables pass through normally.
- The process starts in the packaged application directory (`app/`), so
  project-relative reads such as `fs.readFile("content/en.txt")` resolve
  against the same tree they read in local development. Child processes the
  application spawns inherit that directory, and the dependency trace
  resolves `process.cwd()` joins and bare relative reads from it. Directory
  names such as `Summer%20Sale` or `launch#2` are treated as literal names.
- A `contributeServer` caller can start the process in a subdirectory of
  `app/` with the `workingDirectory` option. The Vite adapter passes the
  invocation directory of the server build that produced the entry, so an
  npm-workspace app reads its own package's files. The artifact contains that
  directory even when no packaged file lives in it. `applicationDirectories`
  names further directories the artifact must contain, such as the one a child
  process of the server starts in.
- Application stdout and stderr remain process stdout and stderr. Launcher and
  lifecycle diagnostics use the `[nodejs]` prefix.
- The server runs behind proxies that terminate HTTPS, the same as behind a
  load balancer or nginx on a VM. `Host` is the public host the client
  requested, `X-Forwarded-Proto` is `https`, and the socket address is the
  platform proxy's, not the client's.
- The client IP is the fourth entry from the end of `X-Forwarded-For`; the
  three after it are platform proxies, and any entries before it were sent by
  the client and are not validated. To get the client IP and `https` from your
  framework, trust four proxy hops: `app.set("trust proxy", 4)` in Express, or
  `trustProxy: 4` in Fastify.
- On `SIGTERM`, graceful shutdown keeps the process alive for the configured
  grace period so in-flight responses that complete within that period can
  finish. The runtime proxy exits when the grace period expires, so a longer
  response can be cut off. The default grace period is 500 ms
  (`SHUTDOWN_GRACE_PERIOD_MS` overrides it). Keep it below the hosting
  runtime's SIGTERM-to-SIGKILL window so the process exits cleanly instead of
  being force-killed.

## Current limits

- One application server is supported per deployment, plus middleware. More
  than one declared server, or a declared server beside framework-owned server
  compute, is rejected. Consolidate routes into one server, use the framework's
  native API routes, or deploy another Amplify project.
- Application compute is Node.js only. The emitted manifest selects
  `NodeJs-24.x`.
- WebSockets are not supported. HTTP streaming and SSE do not imply a
  successful WebSocket upgrade.
- Invocation timeout defaults to 30 seconds and is configurable from 3 through
  900 seconds.
- The maximum application request body size is unconfirmed.
- The maximum application response body size is unconfirmed.
- The maximum deployment bundle or extracted artifact size is unconfirmed.
- Only files inside the project root are packaged, so a workspace member cannot
  be packaged from its own directory. This fails in two different ways. Under
  pnpm, `node_modules/<pkg>` is a link to a sibling package and the build stops
  with a symlink rejection. Under npm or Yarn the dependencies hoist to the
  repository root and the member has no `node_modules` at all, so the build
  succeeds and produces an artifact with no dependencies that fails at cold
  start with a module resolution error.

  Package from the workspace root instead and declare the entrypoint relative to
  it:

  ```jsonc
  {
    "servers": {
      "default": { "entrypoint": "apps/web/server.js" },
    },
  }
  ```

  The hoisted `node_modules` is then inside the project root, and links to
  workspace packages are rewritten to stay inside the artifact. With dependency
  tracing on (the default), only the traced files are packaged rather than the
  whole repository, so sibling workspace members not reached from the entrypoint
  are excluded.

## Dependency tracing

By default the adapter packages only the files the entrypoint actually loads. It
traces the module graph from the entrypoint with
[`@vercel/nft`](https://github.com/vercel/nft) — following static `require`/
`import`, `package.json` `main`/`exports` resolution, and native `.node` addons
referenced by a literal path — and copies exactly that closure into `app/`. An
install typically carries far more than one server loads, so tracing keeps the
artifact small without shipping `node_modules` wholesale. The entrypoint's
governing `package.json` chain is always included so its module system resolves
identically to local execution. Conditional `exports` and `imports` maps
resolve under every condition set the compute's Node runtime can run with,
and the artifact carries the union. Those sets are Node's defaults (`node`
and `node-addons`), the `--no-addons` fallback, and each of them combined
with every subset of up to five extra conditions that a `contributeServer`
caller declares in `runtimeConditions`. Within each set, the
`import`/`require` split and the package's declared key order pick the
branch as Node does, so the runtime can launch with any subset of the
declared `--conditions` flags. Past five extra conditions, full enumeration
would double per flag. If the caller also passes `runtimeConditionGroups`
(one declared set per contributor, at most five sets), the trace covers
every combination of those sets, since a runtime launches with one declared
set or several together. Otherwise it covers running with all of the extra
conditions and with none. In both cases the build prints a warning.

Tracing also scopes what the build _reads_, not just what it packages: a
directory the trace selected nothing from is never opened. An unrelated subtree —
an unreadable cache or secret mount, a large vendor directory, a broken or
out-of-tree symlink in `docs/` — therefore cannot fail or slow a build that never
needed it. A directory the trace does need still fails loudly if it cannot be
read, since its contents belong in the artifact.

Data files read with `fs` ship on the same terms as modules: the trace records
a read whose path it can evaluate statically — a literal, or a literal joined
onto `__dirname` or `import.meta.url` — and nothing else. A path assembled from
a variable (`path.join(root, name)`) is invisible to it, and because the file is
not a module the omission is **not** reported: it simply is not in the artifact
and the first request that reads it fails. Declare such files with the server's
`include` list, keep the paths literal, or pass `--no-trace`.

```jsonc
{
  "servers": {
    "api": {
      "entrypoint": "dist/server.js",
      "routes": ["/api"],
      // packaged beyond the trace (a directory brings its whole subtree)
      "include": ["templates", "locales/fr.json"],
    },
  },
}
```

`include` lists files and directories the code selects at runtime, such as a
template, locale or data file picked from a variable. Entries are
project-relative and validated like the entrypoint, and an entry that names
nothing prints a build warning. A declared symlink ships with its in-project
target, so a directory link, a file link or a path through one reads in
compute the way it does locally. A link that escapes the project fails the
build.

In your own compiled sources, where minifiers rewrite the surrounding
expressions, the trace also packages every short string literal (a path, a
file name, or a bare file-like word) that names an existing file in the
project. It resolves each literal against the directory of every traced source
file, the application's working directory, and the directories other literals
name. As a result, a string that only equals a real file's name (a download
file name, for example) packages that file too. This can only add files to the
artifact. An added symlink that escapes the project fails the build, as any
packaged link does. If the artifact size matters, rename such a file or move
it out of the traced tree.

What tracing cannot see is a module loaded through a path built at runtime (for
example `require(process.env.PLUGIN)`). Such references are reported as warnings
during packaging. A reference to a package that isn't installed, such as an
optional dependency loaded inside `try`/`catch`, isn't reported: there is nothing
to package either way. If your app relies on a runtime-built path, pass
`--no-trace` to package the whole project instead:

```bash
npx @aws-amplifygen3/adapter-nodejs build --no-trace
```

There is no `amplify.jsonc` equivalent. Tracing is on for every build, and opting
out is a deliberate per-build choice rather than project state — a committed key
would quietly ship an oversized artifact long after the reason for it was gone.
Programmatic callers pass `trace: false` to `packageServer` or `contributeServer`.

Tracing reads JavaScript. A TypeScript entrypoint is rejected before the build
(see "Project build order"). A TypeScript file reached from a JavaScript
entrypoint is packaged, but its imports are not followed; the trace reports it
as a file it failed to parse. Compile such files, or pass `--no-trace`.

Native addons keep working either way: a `.node` file reached by a static
`require` is traced and copied unprocessed (the adapter never runs customer code
through a bundler).

Requires Node.js 22 or newer to invoke the packaging API.
