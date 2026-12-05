# Testing

## Prerequisites

None. Every test in this directory is a unit test with `fetch` mocked. No Docker,
no fixture backend, no network.

```sh
pnpm --filter @aws-amplifygen3/auth-js run test
```

The suites run on Vitest; those that need a DOM opt in with `@vitest-environment jsdom`.
Vitest's jsdom environment keeps Node's Fetch API globals, which the upstream better-auth
client feature-detects and jsdom does not provide.

## Layout

| Path                              | Covers                                              |
| --------------------------------- | --------------------------------------------------- |
| `BackendAuthClient.test.ts`        | sign-in/out, cookie→JWT exchange, cache, cross-tab  |
| `adapters/better-auth.test.ts`    | the adapter seam and `BetterAuthAdapter`            |
| `client/createAuthClient.test.ts` | the better-auth-idiom surface                       |
| `core/*.test.ts`                  | `ReactiveAuth` and the session store                |
| `react/useSession.test.tsx`       | the React `useSession` hook                         |
| `server/server.test.ts`           | the SigV4-signed `/server` admin helpers            |
| `signed-transport.test.ts`        | the SigV4 request transport                         |
| `lib/better-auth-client.test.ts`  | upstream-client wiring and error mapping            |
| `lib/plugin-gate.test.ts`         | `AuthPluginNotEnabledError` gating                  |
| `lib/transport.test.ts`           | response-body parsing                               |
| `lib/polyfills.test.ts`           | polyfills                                           |
| `errors.test.ts`                  | `AuthError` hierarchy and serialization             |
| `helpers.test.ts`                 | `decodeJWT`                                         |
| `base64url.test.ts`               | base64url encode/decode                             |
| `module-resolution.test.ts`       | subpath exports resolve in CJS and ESM              |

These prove nothing about a real backend. Live coverage is a separate end-to-end suite
that runs outside this repository.
