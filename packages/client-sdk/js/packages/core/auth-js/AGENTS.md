# Agent instructions for `@aws-amplifygen3/auth-js`

Backend Auth client SDK for JavaScript. The backend runs BetterAuth with a cookie session: email/password sign-up and sign-in, sign-out, `GET /auth/get-session`, and the session-cookie→JWT exchange via `GET /auth/token`.

There is no access/refresh token pair and no refresh grant. In a browser whose backend is on another host than the page, the client runs in **token mode** by default (`src/lib/token-mode.ts` `defaultAuthMode`): it keeps the backend's session cookies itself and sends them in `X-AmplifyGen3-Session`, because the backend's cookie is third-party to an app on another site. A backend on the page's own host (any port) defaults to cookie mode, as does any non-browser runtime. Redirect sign-ins return a single-use `amplifygen3_code`, PKCE-bound for OAuth and hosted-page flows, which `exchangeCodeForSession` redeems on page load. `authMode` overrides the choice either way. The wire contract is the backend auth server's; change both sides together.

## This package depends on the real `better-auth` package

`better-auth` is a **runtime dependency**, pinned to the exact version the backend auth server runs. Every request this package issues goes through the upstream client built by `src/lib/better-auth-client.ts` (`createAuthClient` from `better-auth/client`, plus the `jwtClient()` plugin). Upstream owns the request paths, `credentials: 'include'`, response parsing, and the `{ data, error }` envelope; this package owns the Supabase-idiom facade over it.

**So upstream better-auth docs and knowledge ARE relevant here** — they describe the client this package delegates to. What is backend-specific is the layer on top, not the wire behaviour:

- `BackendAuthClient` (`src/BackendAuthClient.ts`) — the Supabase-shaped surface (`signInWithPassword`, `getSession`, `onAuthStateChange`, the `Session`/`User` projection). Session-lifecycle calls use upstream's named actions (`signIn.email`, `signUp.email`, `getSession`, `signOut`, `token`, `jwks`); the account and plugin routes go through upstream's `$fetch`.
- `createAuthClient` (`src/client/`) — the better-auth-idiom surface over the same underlying client.
- `ReactiveAuth` (`src/core/`) — the SDK's own session store, which the better-auth-idiom client and the React `useSession` hook share.

The one thing that is still hand-written rather than delegated is the SigV4-signed `/server` admin path (`src/server/`, `src/lib/signed-transport.ts`): those routes are authorized as `service_role` by the SigV4 signature rather than a BetterAuth session cookie, so the better-auth client cannot issue them.

**When upgrading `better-auth`, bump it in step with the auth server.** A client on a different version than the server is a silent wire mismatch. Also check that it brings in no new ESM-only dependency the bundle misses (below).

### It is published as pure ESM, which has two consequences

`better-auth` is `"type": "module"` with no CJS build:

1. **Both builds bundle it.** `tsdown.config.ts` puts better-auth in `noExternal`, so the CJS and ESM outputs each inline it and its ESM-only deps, and neither `require()`s nor imports it at runtime. That is what lets CommonJS consumers (Metro/Hermes, `@aws-amplifygen3/backend-client-js`'s CJS entry) load this package at all. It stays in `dependencies`, pinned exactly, so SBOM/CVE tooling sees the version that ships; `test/bundle-consistency.test.ts` fails the build if either format loads it (or another package in its `BUNDLED` list) at runtime, or the installed copy drifts from the pin. A better-auth security fix therefore needs a rebuild of this package, not just a transitive bump.
2. **The unit suites run on Vitest, which loads it natively.** Do not move them to a CJS test runner: the tests load `src/`, which imports better-auth directly (only the built output inlines it), and Jest's module registry cannot `require()` an ESM-only package without a transform allowlist. jsdom suites (`@vitest-environment jsdom`) keep Node's Fetch API globals, which the upstream client feature-detects with `'credentials' in Request.prototype`.

### Behaviours that come from upstream, not from this package

Worth knowing before writing a test or debugging a call:

- A **custom `fetch` receives a `URL` object**, not a string. Assert on `String(url)`.
- **Response bodies are parsed with date revival on**, so an ISO-8601 field such as a user's `createdAt` arrives as a `Date`. `asIsoString` normalizes those back, because the public `User` type declares strings.
- **Query values are percent-encoded** (`%20`), not form-encoded (`+`).
- **A per-call `onResponse`** (a named action's second argument, or `$fetch`'s options) sees that call's own `Response`, headers included, and replaces none of the client's hooks (upstream runs those as a plugin). Token mode's `setSessionProbe` relies on it to tell whether a sign-in's response carried `X-AmplifyGen3-Set-Session`; `test/token-mode.browser.test.ts` fails if an upgrade changes it.
- A **non-JSON error body does not become the error message** — upstream only parses a JSON error body, so `unwrap` falls back to the HTTP status text. The backend auth server always returns `{ message, code }` JSON, so this only affects an error synthesized by an intermediary. An HTML error page is the exception: `withProxyErrorPages` (`src/lib/better-auth-client.ts`) rewrites it to a JSON body naming who answered (`proxyErrorPage`, `src/lib/proxy-error-page.ts`; a CloudFront WAF block gets code `request_blocked`) before upstream parses it.
- A **request with no response arrives as `{ error }`**, an `AuthRetryableFetchError` with status 0: `withNetworkFailure` (`src/lib/better-auth-client.ts`) turns the fetch's `TypeError`, `TimeoutError` or `AbortError` into one (`noResponseError`, `src/lib/errors.ts`), and upstream rethrows it (`catchAllError` is deliberately unset) into each method's AuthError catch. The test is by name, because `fetch` reports a network failure as a plain `TypeError`, so a custom `fetch`'s own `TypeError` bug reads as one too; any other rejection still throws. `ReactiveAuth.refetch` catches whatever is left, since the store has no caller to rethrow to, and stores `toStoreError`'s result as its `error` (`src/core/reactive-auth.ts`).

## Idiom adapters -- every auth client is one, and only better-auth is implemented

`createAuthClient` has no privileged non-adapter path: it builds its surface by calling an adapter, defaulting to `BetterAuthAdapter()`. The default and the explicit form are the same code path, so they cannot drift.

```ts
createAuthClient({ baseURL })                                  // BetterAuthAdapter (default)
createAuthClient({ baseURL, adapter: BetterAuthAdapter() })     // identical, explicit
```

Every adapter is handed the SAME upstream better-auth client and the same neutral `ReactiveAuth` core (`src/adapters/types.ts` `AdapterContext`), so two adapters on one backend cannot disagree about the session. An adapter that keeps session state of its own MUST mirror its transitions into `context.core`, or that property is false in exactly the case it exists for -- a React `useSession` bound to the core would show stale state after a sign-in through the other surface.

**Only better-auth is implemented, and that is a deliberate narrowing -- do not casually add a second.** The backend auth server IS better-auth, so this adapter is a thin naming layer over the upstream client: no protocol translation, nothing to keep in step by hand. An adapter for a *different* auth protocol is a different animal. It has to map that protocol's request conventions onto BetterAuth's, and those conventions are defended by neither the type system nor a green build -- only by review or by a bug in production.

That is not hypothetical. A `supabase-js`-compatible adapter backed by the real `@supabase/auth-js` `GoTrueClient` was built here and then **removed**, because reviewing it surfaced seven rounds of findings that were all the same shape -- a GoTrue convention mapped by hand and got subtly wrong:

- `Buffer` used where a browser needs `atob`, making every synthesized session look already-expired
- `password` sent at the request's top level rather than under `data`, so `updateUser({ password })` returned 200 having changed nothing
- `/auth` located by substring search, which matches inside a host like `auth.example.com`
- an early return that dropped a sibling field in a combined `updateUser({ email, data })`
- `redirect_to` read from the body when supabase-js puts it on the query string

Each fix was correct and tested, and there was no reason to think the next round would be empty. The lesson recorded for whoever considers another adapter: **the seam exists so a second idiom CAN be added without disturbing the first, but adding one is a standing maintenance obligation, not a one-time mapping.** Weigh it against pointing callers at the better-auth surface, which is what the backend actually serves.

`createAuthClient` has ONE signature with a conditional return, not overloads: `TAdapterApi` defaults to `never`, so no adapter yields `AuthClientApi` and an adapter yields its own API. Overloads could not do this -- the adapter overload had to make `adapter` required to win resolution, which an options *variable* (where `adapter` is optional) then failed to satisfy, silently falling through and mis-typing the result. Consequence to know: options typed as a bare `ClientOptions` carrying an adapter yield `unknown`, forcing an annotation rather than a confidently wrong type -- type the variable `ClientOptions<TheAdapterApi>`, or pass `<never>` to ask for the default surface explicitly (the React wrapper does).

## Which surfaces the backend actually serves

The backend auth server's configuration decides this, and it is **partly per-backend configuration** — so do not describe a surface as universally absent:

- **Always enabled**: `jwt()`, `admin()` (for its schema and `internalAdapter` primitives — the backend's own `/auth/admin/*` routes are `service_role`-gated, not admin-session-gated), and `oauthProvider()` (OIDC).
- **Enabled when the backend's auth settings (`backend.auth` in `amplify.jsonc`) ask for it**: `magicLink()`, `emailOTP()`, `twoFactor()`, `passkey()`, `genericOAuth()`, and built-in `socialProviders`. A call against one of these on a backend that has it off comes back as an `error` (the route is unregistered), not a throw.
- **Never available from a browser client**, and therefore still throwing `AuthPluginNotEnabledError` naming the plugin: `signInWithIdToken` (`generic-oauth`), `signInWithSSO` (`sso`, not part of core better-auth), `signInAnonymously` (`anonymous` — and note the backend's own anon concept is a *gateway* role needing no auth call), the phone/SMS variants of `signInWithOtp`/`verifyOtp` (`phone-number`), and `admin.*` (server-only by design — use `createServerAdmin` from `@aws-amplifygen3/auth-js/server`, whose requests are SigV4-signed as `service_role`).

That `AuthPluginNotEnabledError` diagnostic is deliberate and worth preserving: it names the exact plugin an operator would enable, where upstream would fail with an opaque 404. `grep AuthPluginNotEnabledError` enumerates the whole gap.

When helping a user work with this package:

- **Usage and quick start**: [`README.md`](./README.md)
- **Full API reference**: [`src/`](./src/) — every public method and type has TSDoc with `@example` blocks. Read the source for the canonical, version-pinned answer.

For broader backend guidance — its URL topology, auth contract, roles and RLS — see the repo-root [`README.md`](../../../README.md).

Do not answer from `supabase-js` knowledge: the *method names* here echo supabase-js, but the backend and the transport are BetterAuth. Read the source.
