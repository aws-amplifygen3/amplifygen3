# Contributing Guidelines

Thank you for your interest in contributing to our project. Whether it's a bug report, new feature, correction, or additional
documentation, we greatly value feedback and contributions from our community.

Please read through this document before submitting any issues or pull requests to ensure we have all the necessary
information to effectively respond to your bug report or contribution.

## Reporting Bugs/Feature Requests

We welcome you to use the GitHub issue tracker to report bugs or suggest features.

When filing an issue, please check existing open, or recently closed, issues to make sure somebody else hasn't already
reported the issue. Please try to include as much information as you can. Details like these are incredibly useful:

- A reproducible test case or series of steps
- The version of our code being used
- Any modifications you've made relevant to the bug
- Anything unusual about your environment or deployment

## Contributing via Pull Requests

Contributions via pull requests are much appreciated. Before sending us a pull request, please ensure that:

1. You are working against the latest source on the _main_ branch.
2. You check existing open, and recently merged, pull requests to make sure someone else hasn't addressed the problem already.
3. You open an issue to discuss any significant work - we would hate for your time to be wasted.

To send us a pull request, please:

1. Fork the repository.
2. Modify the source; please focus on the specific change you are contributing. If you also reformat all the code, it will be hard for us to focus on your change.
3. Ensure local tests pass.
4. Commit to your fork using clear commit messages.
5. Send us a pull request, answering any default questions in the pull request interface.
6. Pay attention to any automated CI failures reported in the pull request, and stay involved in the conversation.

GitHub provides additional document on [forking a repository](https://help.github.com/articles/fork-a-repo/) and
[creating a pull request](https://help.github.com/articles/creating-a-pull-request/).

## Development: adapters (`packages/adapters/js`)

The adapters live in their own npm workspace at `packages/adapters/js`; run
the commands below from that directory. Each directory under its `packages/`
is one published package; `packages/internal/` holds build-time helpers that
are private and never published.

```bash
npm ci               # install
npm run build        # build every package, in dependency order (scripts/build-workspaces.mjs)
npm test             # unit and property tests, then lint, format, and type checks
npm run format       # apply Prettier
```

Run a single package's tests with `npm test -w packages/<name>`. Integration
tests (`npm run test:integration -w packages/<name>`) scaffold real framework
applications and need network access; end-to-end tests
(`npm run test:e2e -w packages/<name>`) additionally start the local emulator
from `packages/deployment-manifest`.

The JSON Schema in `packages/deployment-manifest/src/schema/` is the deployment
manifest contract. After editing it, run `npm run generate-types -w
packages/deployment-manifest` to regenerate the TypeScript types.

### Repository conventions

- Comments explain what is not obvious from the code; keep them short.
- Package cross-dependencies are declared with semver ranges and resolved from
  the workspace during development.
- Build and check tooling that every package's scripts use (`vitest`,
  `eslint`, `prettier`, the private `@aws-amplifygen3/bundle-tools`) is declared once in
  the root `package.json`, not in each package: a published package's
  manifest keeps its `devDependencies`, and the private scope must not
  appear in anything that reaches npm.
- `npm run check` includes a repository check (`scripts/repo-checks/`) that
  scans every tracked and untracked text file for references that must not be
  published, and fails on any tracked symbolic link, because a link's target
  path ships verbatim and is never content-scanned. The check covers the
  working tree only, not history, which is why the adapters arrived in this
  repository as a single commit.

## Development: client SDK (`packages/client-sdk/js`)

The client SDK is its own pnpm workspace at `packages/client-sdk/js` (pnpm is
enforced by its `preinstall` script); run the commands below from that
directory with Node.js 22 (see its `.nvmrc`).

```bash
pnpm install
pnpm run gate:build
pnpm run gate:typecheck
pnpm run gate:lint
pnpm run gate:test
```

`pnpm run release` runs all of the gates, then packs the publishable tarballs.
[`docs/TESTING.md`](packages/client-sdk/js/docs/TESTING.md) describes each test
suite and what it needs. Every gating suite runs without a backend.

`gate:lint` holds imports to one shape: one import statement per binding
(`import { a } from 'x'`, never `import { a, b } from 'x'`), sorted by
`eslint-plugin-simple-import-sort`. Do not sort by hand; let ESLint rewrite the
file:

```bash
pnpm -r --filter './packages/core/*' run lint -- --fix --fix-type layout
```

The rule lives in [`eslint-rules/`](packages/client-sdk/js/eslint-rules/), with
its tests.

## Finding contributions to work on

Looking at the existing issues is a great way to find something to contribute on. As our projects, by default, use the default GitHub issue labels (enhancement/bug/duplicate/help wanted/invalid/question/wontfix), looking at any 'help wanted' issues is a great place to start.

## Code of Conduct

This project has adopted the [Amazon Open Source Code of Conduct](https://aws.github.io/code-of-conduct).
For more information see the [Code of Conduct FAQ](https://aws.github.io/code-of-conduct-faq) or contact
opensource-codeofconduct@amazon.com with any additional questions or comments.

## Releasing the adapters

Releases are driven by [changesets](packages/adapters/js/.changeset/README.md) and the `release`
workflow. Merging a pull request that contains changesets makes the workflow
open (or update) a "Version Packages" pull request, which bumps the affected
packages, writes their `CHANGELOG.md`, refreshes the lockfile, and refreshes
`packages/adapters/js/scripts/repo-checks/bundled-inputs.json`, the record of the dependency
versions each bundling package shipped (all three via `npm run version`). Merging that pull request stages
the bumped packages on npm, and a maintainer approves each one before it becomes installable (see below).

Developers never edit `version` fields by hand. To release a change, run `npx changeset` in
`packages/adapters/js`, pick the affected packages and the semver bump (patch, minor or major),
write a one-line summary, and commit the generated `.changeset/*.md` file with the change.
Changes that should not release anything (docs, tests, CI) need no changeset.

A published version is immutable. Verification compares a registry's tarball
against the hash recorded when that version was published, never against a
rebuild: a later lockfile change rebuilds different bytes under the same
version, which is exactly what the bundled-inputs check exists to turn into a
new version.

The `release` workflow runs on every push to `main`; its publish job runs only
when the repository variable `PUBLISH_ENABLED` is `true`, so unsetting it pauses
publishing. Only `main` can version or publish; a run from any other branch does
neither.

The job that opens the "Version Packages" pull request runs only when the
repository variable `VERSION_PR_ENABLED` is `true`, because it needs GitHub
Actions to be allowed to create pull requests in this repository. While that
variable is unset, a maintainer opens the version pull request by hand:

```bash
git switch -c version-packages origin/main
cd packages/adapters/js && npm run version   # consumes the changesets
git commit -am "chore: version packages" && git push -u origin version-packages
```

Merging it stages the bumped packages, exactly as the automated pull request would.

Releases are staged, not published directly. When a "version packages" pull
request is merged, the workflow runs `npm stage publish` for every package
whose version is not yet on the registry, in dependency order, and writes the
stage ids to the job summary. A staged version is in the registry but not
installable. A maintainer then, from a laptop with npm 11.21 or later and
2FA on the shared account:

```bash
npm stage list                 # the stage ids
npm stage view <stage-id>      # inspect the tarball before approving
npm stage approve <stage-id>   # dependencies first: deployment-manifest,
                               # nodejs-server-runtime, then the adapters
npm view <name>@<version> _npmUser   # GitHub Actions
npm view <name> dist-tags            # latest where intended
```

A bad version caught at this point is removed with `npm stage reject` and was
never public. A published version is permanent: the recall is `npm dist-tag add
<name>@<good> latest` first, a forward fix second, `npm deprecate` third.

Authentication is npm trusted publishing: no npm token is stored in this
repository. Each package on npmjs.com names this repository, the `release.yml`
workflow and the `release` environment as its trusted publisher, allowing
stage-publish only, and the publish job presents GitHub's short-lived OIDC
token. Versions carry no provenance attestation: npm generates provenance only
from public source repositories, and this repository is private. Adding a package means
publishing its first version by hand and then registering the trusted publisher
under the package's **Access** settings on npmjs.com, within two days of the
first staged release.

Packages have no `prepublishOnly` step on purpose: the workflow builds and
tests once, dry-runs `npm pack` for every workspace, scans the tarball bytes for
internal references, and then stages those same `dist/` trees, so what reaches
npm is exactly what the tests verified. Verify what a package will ship with
`npm pack --dry-run` from its directory.

## Security issue notifications

If you discover a potential security issue in this project we ask that you notify AWS/Amazon Security via our [vulnerability reporting page](http://aws.amazon.com/security/vulnerability-reporting/). Please do **not** create a public github issue.

## Licensing

See the [LICENSE](LICENSE) file for our project's licensing. We will ask you to confirm the licensing of your contribution.
