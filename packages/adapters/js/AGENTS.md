# AGENTS.md

## Role

This npm workspace holds the Amplify Hosting framework adapters. Each adapter
turns a framework's build into a `.amplify/` output directory that the hosting
platform deploys: a deployment manifest, compute bundles and static assets.
Make small, well-tested changes that match the adapter you are in. Every
package here except `packages/internal/` is published to npm, and the bytes a
package ships are verified before release, so treat build and bundling changes
with extra care.

## Scope and Precedence

This file applies to everything under `packages/adapters/js/`. The repository
root [`AGENTS.md`](../../../AGENTS.md) still applies; this file adds the
adapter-specific rules. [`packages/vite/AGENTS.md`](packages/vite/AGENTS.md)
adds the rules for `adapter-vite`. Direct user instructions take precedence.

## Commands

Run commands from `packages/adapters/js/` with Node.js 22 or later (see
`.nvmrc`). The workspace is installed with npm only; `scripts/preinstall.mjs`
refuses any other package manager.

```bash
npm ci                 # install
npm run build          # build every package in dependency order
npm test               # build, every package's tests, then `npm run check`,
                       # then pack and scan the registry tarballs
npm run check          # lint, format check, typecheck, repository checks
npm run format         # apply Prettier

# One package
npm test -w packages/nextjs

# Integration tests: scaffold real framework apps, need network access
npm run test:integration -w packages/nextjs

# End-to-end tests: build fixture apps and serve them with the local emulator
npm run test:e2e -w packages/nextjs

# After editing the deployment manifest schema
npm run generate-types -w packages/deployment-manifest

# What a package will publish
cd packages/nextjs && npm pack --dry-run
```

## Building an App on Amplify

An app builds on Amplify with the command in `deploy.build` of its
`amplify.jsonc`, and the adapter writes `.amplify/` (`deploy.output_directory`).
Next.js and Node.js have their own build command; the other adapters are wired
into the framework's config, so the app's own build script runs them.

| Adapter                                                                                  | Set up in the app                                                                                                                | `deploy.build`                              |
| ---------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| [Next.js](https://docs.aws.amazon.com/amplify/latest/userguide/ssr-amplify-support.html) | Install `@aws-amplifygen3/adapter-nextjs`                                                                                        | `npx @aws-amplifygen3/adapter-nextjs build` |
| Node.js servers (Express, Fastify, Hono, Nest)                                           | Install `@aws-amplifygen3/adapter-nodejs`; name the server entrypoint                                                            | `npx @aws-amplifygen3/adapter-nodejs build` |
| [Astro](https://docs.aws.amazon.com/amplify/latest/userguide/astro-support.html)         | Install `@aws-amplifygen3/adapter-astro`; `adapter: amplify()` in `astro.config.mjs`                                             | `npm run build` (`astro build`)             |
| [Nuxt](https://docs.aws.amazon.com/amplify/latest/userguide/nuxt-support.html)           | Install `@aws-amplifygen3/adapter-nuxt`; set `nitro.preset` to `"@aws-amplifygen3/adapter-nuxt/nitro.config"`                    | `npm run build` (`nuxt build`)              |
| [SvelteKit](https://docs.aws.amazon.com/amplify/latest/userguide/sveltekit-support.html) | Install `@aws-amplifygen3/adapter-sveltekit`; `adapter()` in the `sveltekit()` Vite plugin (Kit 3) or `svelte.config.js` (Kit 2) | `npm run build` (`vite build`)              |
| Vite apps (static or native SSR)                                                         | Install `@aws-amplifygen3/adapter-vite`; `amplify()` in the Vite config's `plugins`                                              | `npm run build` (`vite build`)              |

- Next.js: the build command detects the Next.js version, and works on every
  supported version. The `build` argument is optional: `aws amplifygen3 create`
  writes `npx @aws-amplifygen3/adapter-nextjs` without it, and the CLI accepts
  both. On 16.2 and later, an app can instead set `adapterPath` in
  `next.config.js` and build with `npm run build` (`next build`).
- Node.js: the command runs the app's own `build` script first, when it has
  one. It infers nothing: the entrypoint comes from `--entrypoint` or
  `servers.<name>.entrypoint` in `amplify.jsonc`; see its README.
- Vite: for apps Vite builds directly (React, Vue, Svelte, vanilla SPAs,
  multi-page apps, native Vite SSR). A framework with its own adapter in this
  table should use that adapter instead.
  - Without a server, the deployment is static-only: the manifest's compute
    map is empty.
  - `servers.<name>` in `amplify.jsonc`, with `entrypoint` and `routes`, adds
    a Node HTTP server. Prefix routes (`["/api"]`) put an API in front of the
    static site. A root route (`["/"]`) makes it the page server for native
    Vite SSR: emitted assets keep their static routes, and every other
    request reaches the server.
  - `amplify({ ssr: true })` packages an SSR entry that exports a fetch
    handler (`export default (request) => Response`, `export default { fetch }`
    or a named `fetch` export) behind the root route, inside a generated HTTP
    server. A prefix-routed `amplify.jsonc` server shares that compute: the
    generated server runs the API as its own process on an internal port and
    proxies the prefixes to it. A `routes: ["/"]` server conflicts with the
    option.
  - `adapter-vite` packages either server through `adapter-nodejs`, which it
    depends on, so the app needs no second install.
  - Client and server builds can run in either order: a server-side build
    (`vite build --ssr`, an SSR environment) refreshes the packaged server.
    If the server cannot start (a missing entrypoint, or a static local
    import that resolves to nothing), the build withholds the manifest
    instead of deploying 502s.
  - `vite dev` runs the declared server, or loads the `ssr` handler through
    `ssrLoadModule`, behind the same routes, unless the app embeds Vite with
    `server.middlewareMode` and owns dev itself.
    `vite preview` runs the packaged server, routed by the emitted manifest.
  - `amplify({ headers })` sets path-scoped response headers and per-file
    `cacheControl` overrides.
- Only the frameworks in this table are supported. `adapter-nodejs` is for
  plain Node.js HTTP servers, such as Express, Fastify, Hono and Nest. Don't
  tell a user that a full-stack framework without its own adapter here, such as
  React Router, Remix, TanStack Start, SolidStart or Analog, is supported, even
  if it builds with `adapter-nodejs` or `adapter-vite`, and don't add an
  adapter for one without asking.
- The adapter names link to the Amplify user guide's page for that framework.
  The guide has no Node.js or Vite page yet; use the package README.
- Each package's README is the source for its setup; update the README and
  this table together when a build command changes.

```jsonc
// amplify.jsonc for a Next.js app
{
  "deploy": {
    "install": "npm ci",
    "build": "npx @aws-amplifygen3/adapter-nextjs build",
    "output_directory": ".amplify",
  },
}
```

## The Output Contract

- The deployment manifest's JSON Schema,
  `packages/deployment-manifest/src/schema/deployment-specification.json`, is
  the contract with the hosting platform. Edit it directly, then regenerate
  `src/types.ts`; never edit the generated types by hand.
- Every adapter validates the manifest it emits with `validateHostingManifest`.
  Keep that call; don't write a manifest that skips it.
- Route and middleware `source` patterns are evaluated by the platform with
  Rust's fancy-regex, not JavaScript's `RegExp`, which accepts patterns
  fancy-regex rejects. Check a pattern you add with `assertValidRegex` from
  `@aws-amplifygen3/deployment-manifest/regex`, as most adapters already do,
  and keep that entry point external when bundling: it loads its `.wasm` file
  relative to itself.
- The fancy-regex WASM build under `fancy-regex-wasm/pkg/` is checked in so
  builds need no Rust toolchain. Regenerate it only when the crate changes, as
  the package README describes.
- Compute is started by `@aws-amplifygen3/nodejs-server-runtime`
  (`startProxy`), which the adapters bundle into their compute output. Server
  lifecycle changes (listen address, readiness, `SIGTERM` handling) belong in
  that package, not in one adapter.
- Most adapters enforce the platform's size limits before emitting output
  (see their size validators). Keep a limit in sync across adapters when it
  changes.

## Boundaries

Always:

- Change the adapter you were asked about, and check whether the same behavior
  lives in the other adapters before changing a shared package.
- Add a changeset (`npx changeset`) for any change that alters what a published
  package does or ships, including a lockfile change that changes the
  dependencies a bundling package vendors. Docs, tests and CI need none.
- Run `npm test -w packages/<name>` for the package you change, then `npm test`
  before proposing a PR.
- Declare shared build and check tooling (`eslint`, `prettier`,
  `@aws-amplifygen3/bundle-tools`) in this workspace's root `package.json`,
  not in a package.

Ask first:

- Changing the deployment manifest schema, or what a manifest field means.
- Adding a runtime dependency to a published package, or changing how a
  package vendors its dependencies (`packages/internal/bundle-tools`, the
  `esbuild-bundle` scripts).
- Supporting a new framework version range, or dropping one.
- Changing `scripts/` release, packing or scanning behavior, or the repository
  checks in `scripts/repo-checks/`.

Never:

- Edit a `version` field or a `CHANGELOG.md` by hand; `npm run version`
  consumes the changesets.
- Edit `scripts/repo-checks/bundled-inputs.json` by hand; the release's
  `npm run version` refreshes it.
- Add a `prepublishOnly` step. The release workflow builds, tests, packs and
  scans once, and publishes those same `dist/` trees.
- Depend on `@aws-amplifygen3/bundle-tools` or any other private package from a
  published package's `dependencies`.
- Add internal references or real AWS account IDs to any file;
  `scripts/repo-checks/deny-rules.mjs` lists the patterns the checks reject.
- Commit a symbolic link, or a second lockfile.

## Where Things Live

- `packages/<framework>/`: one published adapter per framework (`nextjs`,
  `astro`, `nuxt`, `sveltekit`, `vite`, `nodejs`). Most keep build-time code in
  `src/` and code that runs in compute in `src/runtime/`; the runtime files are
  bundled into the app's output with esbuild, not run from the package.
  `vite` has no `src/runtime/` because `adapter-nodejs` packages its compute.
  For `amplify({ ssr })`, the plugin copies its compiled `src/ssr-runtime.ts`
  beside the built SSR entry as `__amplify-runtime.mjs`, and the generated
  server entry (`__amplify-ssr-server.mjs`) imports it.
- `packages/nextjs/`: supports Next.js `>=15.5.15 <16 || >=16.2.0` (its
  `next` peer dependency): Next.js 15 from 15.5.15, and 16.2 and later. Don't
  tell a user 16.0 to 16.1, or anything older than 15.5.15, is supported.
  Next.js 16.2 and later use the native adapter in `src/adapter.ts`; Next.js 15
  takes the OpenNext compatibility path in `src/opennext/`, which transforms a
  standalone build.
- `packages/deployment-manifest/`: the manifest schema, generated types,
  validator, regex check and local hosting emulator.
- `packages/nodejs-server-runtime/`: the shared compute server runtime and its
  `builder` entry point for bundling a compute entrypoint.
- `packages/internal/bundle-tools/`: private helpers that vendor dependencies
  into a bundle's `node_modules`. Never published.
- `test-utils/e2e/`: the shared end-to-end pipeline (fixture discovery, build,
  emulator, cleanup). Imported by relative path; not a workspace.
- `scripts/`: workspace build, packing, tarball scanning and staged publishing.
- `scripts/output-tests/`: checks the integration workflows run against a
  fixture's emitted `.amplify/` output, using only Node built-ins.
- `scripts/repo-checks/`: the repository checks run by `npm run check`.
- `.changeset/`: pending changesets and the changelog format.

## Testing Patterns

- Tests use Vitest. Most packages keep them in `test/`; `packages/nodejs`
  keeps them next to the source in `src/`. Follow the package you are in.
- Test the emitted output: assert on the manifest, routes and files an adapter
  writes, as the existing manifest and compute generator tests do. Snapshot
  tests exist for manifests; update a snapshot only when the change is
  intended, and say so in the PR.
- Fixture apps live in `test/fixtures/`, `test/integration/` and
  `test/e2e/fixtures/`. Add a fixture when a bug depends on a framework
  feature; keep it minimal.
- Unit tests run by default. In packages that have integration or end-to-end
  suites, those are gated by `TEST_INTEGRATION=true` and `TEST_E2E=true`,
  which the `test:integration` and `test:e2e` scripts set.
- A new adapter onboards to the end-to-end pipeline with a
  `test/framework-config.ts`; see `test-utils/e2e/README.md`.
- When a framework's behavior differs by version, test each supported range
  the adapter detects.

## Code Style

- ESLint (`.eslintrc.js`) and Prettier are the source of truth.
- Comments explain what is not obvious from the code; keep them short.
- Match the surrounding file's naming. File names differ between adapters
  (for example `manifest_generator.ts` in Astro and SvelteKit,
  `manifest-generator.ts` in Nuxt); don't rename files to make them match.
- Shared build and check tooling (`eslint`, `prettier`,
  `@aws-amplifygen3/bundle-tools`) is declared in this workspace's root
  `package.json`; a package may still declare its own `vitest`, as
  `adapter-nextjs` and `adapter-nodejs` do.
- Package cross-dependencies use semver ranges and resolve from the workspace
  during development.

## CI

- `ci` runs `npm ci`, `npm run build` and `npm test` on Node.js 22, 24 and 26,
  on every push to `main` and on pull requests that change this directory.
- `<framework>-integration` builds a fixture app with the packed adapter and
  runs `scripts/output-tests/` against its `.amplify/` output. No credentials
  are needed, so pull requests from forks run the same checks.

## Releases

Releases are driven by changesets and the `release` workflow; see the
"Releasing the adapters" section of the root
[CONTRIBUTING.md](../../../CONTRIBUTING.md). Don't run `npm run release` or any
`npm stage` or `npm publish` command; maintainers do that.
