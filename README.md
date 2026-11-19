# AWS Amplify Gen 3

Open-source packages for AWS Amplify Gen 3.

## Repository layout

Each package family is a self-contained npm workspace with its own lockfile,
tests and release process. Nothing is hoisted to the repository root.

| Path                                               | Contents                                                                                                                                                                                                                                 |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`packages/adapters/js`](packages/adapters/js)     | Framework adapters that turn a Next.js, Astro, Nuxt, SvelteKit or plain Node.js build into an Amplify Hosting deployment (`@aws-amplifygen3/adapter-*`), plus the deployment manifest tooling and the Node.js server runtime they share. |
| [`packages/client-sdk/js`](packages/client-sdk/js) | Backend client SDK (`@aws-amplifygen3/backend-client-js`, `auth-js`, `db-js`, `postgrest-js`): data, auth and server-side database access. A pnpm workspace; see its README.                                                             |

Work inside the family you are changing:

```sh
cd packages/adapters/js
npm ci
npm test
```

The root `package.json` only carries convenience scripts (`npm run adapters:test`, `npm run client-sdk:test`).

## Continuous integration

Workflows live in [`.github/workflows`](.github/workflows) and are path-filtered
to the family they cover. For the adapters: `ci` runs the unit suites and repo
checks on Node 22, 24 and 26; `<adapter>-integration` builds a fixture app with the
packed adapter and verifies the emitted `.amplify` output. No credentials are
needed, so pull requests from forks run the same checks.

## Security

See [SECURITY.md](SECURITY.md) for how to report a vulnerability.

## License

This project is licensed under the Apache-2.0 License.
