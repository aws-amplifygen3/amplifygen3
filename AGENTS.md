# AGENTS.md

## Role

This repository contains the open-source packages for AWS Amplify Gen 3: the
framework adapters that turn a Next.js, Astro, Nuxt, SvelteKit, Vite or plain
Node.js build into an Amplify Hosting deployment, and the backend client SDK.
Make small, well-tested changes that match the existing patterns in the
surrounding code. Everything here is published to npm, so treat anything that
reaches a package tarball with extra care.

## Scope and Precedence

This root `AGENTS.md` applies to the whole repository. Follow the closest
nested `AGENTS.md` when one exists:
[`packages/adapters/js/AGENTS.md`](packages/adapters/js/AGENTS.md) for the
adapters, one for `adapter-vite` in `packages/adapters/js/packages/vite/`, and
one in each client SDK package under `packages/client-sdk/js/packages/core/*/`.
Direct user instructions take precedence.

## Commands

Each package family is a self-contained workspace with its own lockfile and
package manager. Nothing is hoisted to the repository root. Run commands from
the family's directory, with Node.js 22 or later (see its `.nvmrc`).

### Adapters (`packages/adapters/js`, npm)

```bash
cd packages/adapters/js
npm ci                 # install; npm only, enforced by scripts/preinstall.mjs
npm run build          # build every package in dependency order
npm test               # build, unit and property tests, then `npm run check`
npm run check          # lint, format check, typecheck, repository checks
npm run format         # apply Prettier

# Single package
npm test -w packages/nextjs

# Integration tests: scaffold real framework apps, need network access
npm run test:integration -w packages/nextjs

# End-to-end tests: also start the local emulator from packages/deployment-manifest
npm run test:e2e -w packages/nextjs
```

`npm test` also packs every workspace and scans the tarballs for references
that must not be published.

### Client SDK (`packages/client-sdk/js`, pnpm)

```bash
cd packages/client-sdk/js
pnpm install           # pnpm only, enforced by scripts/preinstall.js
pnpm run gate:build
pnpm run gate:typecheck
pnpm run gate:lint
pnpm run gate:test
pnpm run release       # every gate, then pack the publishable tarballs
```

[`docs/TESTING.md`](packages/client-sdk/js/docs/TESTING.md) describes each
suite. Every gating suite runs without a backend.

The root `package.json` only carries convenience scripts such as
`npm run adapters:test` and `npm run client-sdk:test`.

## Boundaries

Always:

- Work inside the package family you are changing, with its own package
  manager.
- Run the narrowest relevant tests for the files you change, then the family's
  full check (`npm test` or the client SDK gates) before proposing a PR.
- Match surrounding style before introducing new abstractions.
- Add a changeset (`npx changeset` in `packages/adapters/js`) for an adapter
  change that should release. Docs, tests and CI need none.

Ask first:

- Adding runtime dependencies or changing dependency ranges.
- Changing the deployment manifest contract
  (`packages/adapters/js/packages/deployment-manifest/src/schema/`).
- Large rewrites, broad formatting churn, or public behavior changes not
  directly requested.
- Changes to release, CI, or packaging behavior unless the task is explicitly
  about those areas.

Never:

- Install a family with a different package manager or commit a second
  lockfile.
- Add internal references to any file: internal npm scopes, internal hostnames
  or email addresses, internal build-system names, internal review or ticket
  IDs, API Gateway endpoints, or real AWS account IDs. Use `111122223333` or
  `123456789012` in examples. The repository checks and gitleaks fail on them.
- Commit symbolic links; the repository check fails on any tracked link.
- Commit secrets, credentials, or generated local artifacts.
- Revert user changes in a dirty worktree unless explicitly instructed.

## Where Things Live

- `packages/adapters/js/packages/<framework>/`: one published adapter per
  framework (`@aws-amplifygen3/adapter-nextjs`, `-astro`, `-nuxt`,
  `-sveltekit`, `-vite`, `-nodejs`).
- `packages/adapters/js/packages/deployment-manifest/`: the deployment manifest
  JSON Schema, its generated types, and the local emulator.
- `packages/adapters/js/packages/nodejs-server-runtime/`: the Node.js server
  runtime the adapters share.
- `packages/adapters/js/packages/internal/`: private build-time helpers, never
  published.
- `packages/adapters/js/scripts/repo-checks/`: the repository checks, including
  the deny rules (`deny-rules.mjs`) and the bundled-inputs record.
- `packages/client-sdk/js/packages/core/`: `backend-client-js`, `auth-js`,
  `db-js` and `postgrest-js`.
- `packages/client-sdk/js/eslint-rules/`: the SDK's custom lint rules and their
  tests.
- `roadmap/`: the public AWS Amplify roadmap.
- `.github/workflows/`: CI, the per-framework integration workflows, and the
  release workflow.

## Testing Patterns

Adapters:

- Follow [`packages/adapters/js/AGENTS.md`](packages/adapters/js/AGENTS.md)
  for where each package keeps its tests and fixtures, and how to run them.

Client SDK:

- Follow the package's own `AGENTS.md` for its boundaries and mocks, for
  example where `db-js` mocks auth-js's `sendSigned`.
- `gate:lint` runs the custom rules in `eslint-rules/`, such as one import
  statement per binding. Let ESLint fix imports instead of sorting by hand:
  `pnpm -r --filter './packages/core/*' run lint -- --fix --fix-type layout`.

## Code Style

- ESLint and Prettier are the source of truth for formatting and linting in
  each family.
- Comments explain what is not obvious from the code; keep them short.
- How tooling and cross-package dependencies are declared differs by family;
  follow the family's own files. The adapters declare shared tooling in their
  workspace root and cross-dependencies as semver ranges. The client SDK pins
  tooling per package through the pnpm catalog (`catalog:`) and links its
  packages with `workspace:*`.

## Git Workflow

- PRs target the `main` branch.
- Keep changes focused on the requested behavior.
- Prefix commit summaries with the package or area, for example
  `fix(nextjs): run middleware for default locale paths` or
  `adapter-nuxt: log server-side render failures`.
- Do not include unrelated generated files, `node_modules`, build output, or
  local editor files.

## Issues and PRs

Follow [CONTRIBUTING.md](CONTRIBUTING.md) for the full contribution and release
process. Before proposing or opening a PR, search existing
[issues](https://github.com/aws-amplifygen3/amplifygen3/issues) and
[pull requests](https://github.com/aws-amplifygen3/amplifygen3/pulls) to avoid
duplicate work.

- For significant work, open or find an issue for discussion before
  implementation.
- Use the matching issue template: `bug_report` or `feature_request`. Roadmap
  requests follow [roadmap/CONTRIBUTING.md](roadmap/CONTRIBUTING.md).
- Fill in the PR template, including which checks you ran.
- Report security issues through the
  [vulnerability reporting page](https://aws.amazon.com/security/vulnerability-reporting/),
  not a public issue.
