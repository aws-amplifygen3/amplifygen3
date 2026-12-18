# Testing Guide

Tests are package scripts, run with pnpm. **`--filter` takes the full npm name** —
`pnpm --filter @aws-amplifygen3/auth-js run test`, not the directory name `auth-js`. Run everything from the
repo root.

```bash
pnpm -r ls --depth -1   # the workspace packages
pnpm --filter @aws-amplifygen3/auth-js run   # its scripts
```

## Honest state of the suites

Read this before trusting a green run:

- **Nothing in this repository runs against a real backend.** The live SDK
  coverage is a separate end-to-end suite that runs outside this repository on every
  build. That suite provisions its own backend, so it is the only place the `/rest`
  (unversioned) path, the BetterAuth session flow, the bearer `authenticated` and
  SigV4 `service_role` tiers, and the RLS role matrix are actually exercised. See
  "Live backend coverage" below.
- `@aws-amplifygen3/auth-js` ships `BackendAuthClient`, covered by unit tests against a
  mocked auth server, with no Docker and no backend. Those tests still prove
  nothing about a _real_ backend; only the live suite can.
- `@aws-amplifygen3/postgrest-js` re-exports the pinned upstream `@supabase/postgrest-js`;
  its only test is a `test:smoke` that the re-export surface loads in CJS and ESM.

## What runs with no backend at all

These need only `pnpm install`, and are what `pnpm run release` (`gate:test`) runs:

```bash
pnpm --filter @aws-amplifygen3/backend-client-js run test:unit      # vitest, test/unit only
pnpm --filter @aws-amplifygen3/backend-client-js run test:tsd       # tsd, the public type tests in test/types
pnpm --filter @aws-amplifygen3/auth-js run test             # vitest, mocked auth server
pnpm --filter @aws-amplifygen3/db-js run test               # vitest, sendSigned mocked
pnpm --filter @aws-amplifygen3/postgrest-js run test:smoke  # CJS + ESM re-export surface
```

Both runs include a browser-bundle check (`browser-bundle.test.ts` in each
package): every browser entry is imported by package name from the built `dist/`
and bundled with esbuild for `platform: 'browser'` (ESM and CJS, dependencies
included), and the test fails on any Node builtin or `@aws-sdk/credential-providers`
the bundle would pull in. Only auth-js `/server` may reach them. The helper is the
workspace-root `browser-bundle-check.cjs`.

The same entries (ESM) are also built with the workspace's Vite (`build()`, what `vite build`
runs), whose Rollup fails on a named import from a module a dependency's `browser` field maps to
`false`; esbuild accepts that import. This covers Vite 7 and earlier and the frameworks built on
them, not Rolldown (Vite 8), webpack or Turbopack. The fixtures in
`browser-bundle-fixtures/browser-false/` must fail that build, so moving the root `vite` to a
Rolldown-based major turns the check red instead of switching it off.

Every browser entry, ESM and CJS, is also built with the workspace's webpack 5 at its
production defaults for `target: 'web'`, without minification or the `sideEffects` optimization.
webpack fails a browser build on any `node:` import, including one inside a `try` block (which
esbuild does not report) and one a dependency's `browser` field maps to `false` (which esbuild
and Vite honour). With `sideEffects` off it also builds a `sideEffects: false` barrel's unused
re-export targets, as Next.js's bundled webpack does. `next build --webpack` fails all three
fixtures in `browser-bundle-fixtures/node-scheme/`. They pass the other two checks, a test
asserts that, and they must fail this one. Turbopack accepts them, so this check is
webpack-only.

Other backend-free checks:

```bash
pnpm -r --filter './packages/core/*' run lint
pnpm -r --filter './packages/core/*' run typecheck
pnpm --filter @aws-amplifygen3/db-js-examples run typecheck  # db-js README recipes vs. each ORM's types (gate:typecheck; needs db-js built)
pnpm --filter @aws-amplifygen3/backend-client-js run test:coverage
pnpm --filter @aws-amplifygen3/backend-client-js run test:exports         # arethetypeswrong
pnpm --filter @aws-amplifygen3/backend-client-js run test:esm
pnpm --filter @aws-amplifygen3/backend-client-js run test:cjs
pnpm --filter @aws-amplifygen3/backend-client-js run test:module-resolution
pnpm --filter @aws-amplifygen3/backend-client-js run test:hermes-compat
```

> `pnpm --filter @aws-amplifygen3/backend-client-js run test` runs `test:types` **and** the full vitest run,
> and `test:types` invokes `jsr publish --dry-run`. There is no JSR publishing in
> this repository; prefer `test:unit` for a clean local run.

## Live backend coverage

This repository has **no** live-backend suite. The live SDK suite runs outside it: one
"team notes" customer journey across every gateway persona, provisioning its own
backend. It covers the unversioned `/rest` contract, RLS row isolation, `WITH CHECK`
spoof rejection, forged-key rejection, `service_role` RLS bypass, the BetterAuth session
flow and first-person account management, server admin user CRUD, the generated
`Database` type, and branch-preview isolation.

The roles it exercises: a publishable key resolves to `anon`; a publishable key plus a
BetterAuth JWT as `Authorization: Bearer` resolves to `authenticated`; and any SigV4-signed
request from the owning account resolves to `service_role` (the signature decides; an
`apikey` on it is ignored).

## `@aws-amplifygen3/backend-client-js` browser bundle check

```bash
pnpm --filter @aws-amplifygen3/backend-client-js run test:node:playwright   # Playwright + a built UMD bundle
```

`test:node:playwright` is the only in-browser target: it loads the UMD bundle in a
bare page and checks that `createClient` builds the auth and data clients
(`umd-bundle.spec.ts`). It needs no backend. It is not in the release gate
(the build hosts cannot download a Playwright browser); the gate's runtime
check of the bundle is `test/unit/umd-bundle.test.ts` in `test:unit`, which loads
`dist/umd/amplifygen3.js` into a `node:vm` context with only browser globals and makes
the same `createClient` assertions.

## Prerequisites

- **Node 22+** (`.nvmrc` pins 22); `@aws-amplifygen3/auth-js` and `@aws-amplifygen3/backend-client-js`
  need `>=22.12.0` because `better-auth` is pure ESM.
- **pnpm** — enforced by `scripts/preinstall.js`; `corepack enable && pnpm install`.
- Optional: Playwright for `test:node:playwright`.

## CI

There is no GitHub Actions workflow in this repo. The release gate is
`pnpm run release` (`gate:build`, `gate:typecheck`, `gate:lint`, `gate:test`, then
`pack:registry`).

## Troubleshooting

- **Snapshot mismatches** — review before `-u`; several snapshots encode upstream
  Supabase response shapes.

## Adding tests

Tests live in `packages/*/*/test/`, mirroring `src/`. Prefer unit tests that need
no backend; they are the only ones that run everywhere today. When you add a test
that requires a live backend, make it skip cleanly when the backend is
absent rather than fail.

<!-- Test change for the client-sdk PR notify workflow. Do not merge. -->
