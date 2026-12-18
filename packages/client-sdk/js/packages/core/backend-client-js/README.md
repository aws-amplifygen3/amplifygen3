# `@aws-amplifygen3/backend-client-js`

Isomorphic JavaScript/TypeScript client for **the backend** — combining auth and the
PostgREST data API behind one client.

This package composes [`@aws-amplifygen3/auth-js`](../auth-js/README.md) and
[`@aws-amplifygen3/postgrest-js`](../postgrest-js/README.md), and is the only place where
the backend's URL topology and auth-header scheme live.

Its only Supabase dependency is `@supabase/postgrest-js`, through
`@aws-amplifygen3/postgrest-js`.

## Usage

> **Breaking: `client.auth` is now the better-auth idiom.** The backend's auth service **is**
> [BetterAuth](https://www.better-auth.com/), so `createClient(url, key).auth` exposes that
> client's own call shapes instead of a Supabase-shaped facade. It is the same surface
> `createAuthClient` returns, built by the same adapter over the same reactive core, so the
> composed client and a standalone one cannot disagree about the session.
>
> ```diff
> - await client.auth.signInWithPassword({ email, password })
> + await client.auth.signIn.email({ email, password })
>
> - await client.auth.signUp({ email, password })
> + await client.auth.signUp.email({ email, password })
>
> - const { data } = await client.auth.getUser()      // { user }
> + const { data } = await client.auth.refetch()      // { session, user }
> ```
>
> `signOut()` and `getSession()` keep their names. There is no `onAuthStateChange`: subscribe
> to the reactive store instead, which is the session signal the client itself uses.
>
> ```diff
> - client.auth.onAuthStateChange((event, session) => ...)
> + client.auth.$store.subscribe((state) => state.data?.session)
> ```
>
> `stopAutoRefresh()` is gone with no replacement: the backend has no refresh grant, so there is
> no auto-refresh ticker to stop. The Supabase-idiom class is still exported as
> `BackendAuthClient` from `@aws-amplifygen3/auth-js` if you need it directly.

```bash
npm install @aws-amplifygen3/backend-client-js
```

That one install covers every auth scheme, including SigV4 `service_role`: the AWS SDK
signing packages come with `@aws-amplifygen3/auth-js`. They load only when a request is
signed, so a client that never signs does not run them.

```js
import { createClient } from '@aws-amplifygen3/backend-client-js'

// Pass the base URL: the gateway root, or a path prefix the backend is
// served under behind a proxy. The client appends /rest and /auth to it.
const backend = createClient('https://<backend-id>.backend.<domain>', '<publishable-key>')

const { data, error } = await backend.from('widgets').select('*')
```

### What the base URL expands to

| Client surface      | Resolved path            |
| ------------------- | ------------------------ |
| `backend.from(...)` | `<baseUrl>/rest/<table>` |
| `backend.auth`      | `<baseUrl>/auth`         |

The data API is **unversioned** — `/rest`, never `/rest/v1`. The gateway strips
the literal `/rest/` and forwards the remainder to PostgREST verbatim, so a `v1`
segment would be read as a PostgREST schema name. These prefixes are explicit constants in
[`src/lib/constants.ts`](./src/lib/constants.ts).

### Schema: your tables live in `public`

`db.schema` **defaults to `public`**, the schema the backend exposes through PostgREST and
where your tables live, matching upstream PostgREST. The backend's own internal schema is
not exposed. Two consequences:

- **Author migrations against `public`:** `CREATE TABLE widgets (...)` lands there.
- **REST paths carry no schema prefix.** `backend.from('widgets')` resolves to
  `/rest/widgets`; the exposed schema is a PostgREST profile, not a path segment.

Pass `db: { schema: 'other_schema' }` only for a schema you have added to the
backend's list of exposed schemas.

### Typing queries and `rpc()` with your schema

Without a schema type the client is untyped: `from()` returns `any` rows and `rpc()` takes
any args object. Pass your generated `Database` type to get table rows, function arguments
and function results checked:

```ts
import { createClient, type BackendClient } from '@aws-amplifygen3/backend-client-js'
import type { Database } from './db-types' // generated from your schema

const backend = createClient<Database>(url, publishableKey) // or createClientFromEnv<Database>()

// Args are checked against the function's `Args`; `data` is its `Returns`.
const { data, error } = await backend.rpc('search_bookmarks', { q: 'astro' })

// Untyped: any args object is accepted, and `data` is `any`.
const untyped = createClient(url, publishableKey)
await untyped.rpc('search_bookmarks', { q: 'astro' })
```

To type a variable or parameter that holds a client, name the class: `BackendClient<Database>`,
or `BackendClient` for an untyped client. `ReturnType<typeof createClient>` is the untyped
client; for the typed one write `ReturnType<typeof createClient<Database>>`.

### Running in Node

`createClient(url, key)` works in Node with no extra glue. A browser sends an
`Origin` header on every request and manages the session cookie automatically;
Node's `fetch` does neither, and BetterAuth requires both (it rejects an
origin-less `/auth/*` request, and it authenticates a cookie session it exchanges
for a JWT). Under Node the SDK defaults `Origin` to the backend's own origin and
keeps a per-client in-memory cookie jar, so sign-in and the cookie→JWT exchange
succeed without a custom `global.fetch`. In a browser these remain the runtime's
own responsibility and the SDK does not interfere.

### Configuring from the environment

On a server (Node, SSR, Lambda), `createClientFromEnv(options?)` reads the base URL
from `AMPLIFY_BACKEND_URL` and the publishable key from
`AMPLIFY_BACKEND_PUBLISHABLE_KEY`, then behaves exactly like `createClient`. These are
the names Amplify injects into the runtime environment of an app with a backend. Locally,
`aws amplifygen3 local run` prints the local key. It throws, naming the variable, if either is
unset or blank.

This is for end-user requests: anonymous, or a signed-in user's once they sign in.
Privileged `service_role` access does not come from the environment; it SigV4-signs (pass
`awsCredentialsProvider`, or use `createServerAdmin`).

```js
import { createClientFromEnv } from '@aws-amplifygen3/backend-client-js'

// AMPLIFY_BACKEND_URL=<the backend URL Amplify injects>
// AMPLIFY_BACKEND_PUBLISHABLE_KEY=<publishable-key>
const backend = createClientFromEnv()
```

Browser bundles do not expose `process.env` at runtime; pass the values to
`createClient` there.

### Authentication

**SigV4 is the service scheme; a bearer JWT is the end-user scheme**, applied in
[`src/lib/fetch.ts`](./src/lib/fetch.ts) — there is no `authScheme` option. An explicit
`awsCredentialsProvider` signs SigV4; otherwise the bearer scheme applies. The three roles:

- **`anon`** - a role-less **publishable key** in the `apikey` header, with no user
  token. Safe to embed in frontend code.
- **`authenticated`** — a signed-in user: the publishable key rides as `apikey` and the user's
  JWT is sent as `Authorization: Bearer`. The token comes from a signed-in BetterAuth session
  automatically, or an explicit `webTokenProvider`. So one client is `anon` before sign-in and
  `authenticated` after — nothing to configure. A request made while a sign-up or sign-in is
  still in flight waits for it (at most 10 seconds after it started) and goes out as the new
  user. When the backend refuses the session's JWT (a 401 `invalid_credential`), the client re-reads the session once: a
  live session of the same user re-sends the request once with a fresh JWT, and an ended one
  returns that 401, sets `auth.$store` to signed out, and sends later requests as `anon`. A
  re-read that fails returns the 401 and keeps the session. A 401 from your own database
  function is returned as is, unless it answers with that code. A `HEAD` request
  (`{ head: true }`) gets no re-read, since its 401 has no body to tell the two apart. A
  publishable key that still carries an
  `iam_role_arn` (the retired `iam` identity federation) behaves the same way; its role is
  ignored.
- **`service_role`** — any **SigV4-signed** request from the owning account: create the client
  with `createClient(url, { awsCredentialsProvider })`, no key. The signature alone grants it;
  the backend ignores any `apikey` on a signed request. Bypasses row-level security; server-side
  only.

A user JWT is never STS-federated into SigV4 (it is a raw Bearer).

Upstream's `sb_publishable_…` / `sb_secret_…` key formats do not exist here.

### Auth providers: `awsCredentialsProvider` or `webTokenProvider`

Both are, for now, **optional and mutually exclusive** — supply at most one. The
constructor throws only if you pass both; passing neither falls back to the
publishable-key / anon flow described above.

- **`awsCredentialsProvider`** — an AWS SDK credential provider (the value
  returned by `fromNodeProviderChain()`, `fromEnv()`, etc. from
  `@aws-sdk/credential-providers`). Used to authenticate to the backend via SigV4, which makes the
  client `service_role` (RLS bypassed) — server-side only.

  ```js
  import { fromEnv } from '@aws-sdk/credential-providers'

  const backend = createClient(url, { awsCredentialsProvider: fromEnv() })
  ```

  A service client needs no publishable key, so its options go second. Without
  `awsCredentialsProvider` the key is required, and a client built without either throws.
  `createClient(url, publishableKey, { awsCredentialsProvider })` still works; the key is sent
  and ignored. A keyless client's `.auth` calls carry no key, so the backend refuses them: use
  `createServerAdmin` from `@aws-amplifygen3/auth-js/server` for the auth admin routes.
  `createClientFromEnv({ awsCredentialsProvider })` likewise needs only `AMPLIFY_BACKEND_URL`.

  A SigV4 signature covers the host and path it is sent to, so a signed client's `url` must be
  the backend's own endpoint, with no path. Through a proxy that strips a path the backend
  refuses every signed request with a 401, so against a deployed backend, a signed client whose
  URL has a path still constructs, and
  its unsigned `.auth` calls still work, but each data request fails without being sent, with an
  error (`status` 0) that names the cause and, when the publishable key carries one, the origin
  the key was minted for.

- **`webTokenProvider`** — a parameterless function returning a user's JWT,
  synchronously or as a promise. Supply it when your app already holds a user token
  (an external IdP, or a server/SSR context where the BetterAuth session cookie is not
  ambient). It is sent verbatim as `Authorization: Bearer` and is never federated into
  SigV4.

  You usually don't need this — a signed-in BetterAuth session supplies the Bearer token
  automatically.

  ```js
  const backend = createClient(url, publishableKey, {
    webTokenProvider: () => myUserJwt,
  })
  ```

  A token the client can tell is wrong is refused without sending the request, as a `401` with
  `error.code` `invalid_credential` (`BEARER_REFUSED_ERROR_CODE`), the code the backend uses for
  a token it refuses. That covers a token that is not a well-formed JWT, and the publishable key
  sent as the bearer token (from `webTokenProvider` or an `Authorization` header): the publishable
  key goes only in `apikey`, which the client sets for you. The message starts "The bearer token
  was not sent:" and names the cause.

### Secret keys (removed)

Secret keys from `CreateSecretKey` were removed: the SigV4 signature grants `service_role`, so a
key added nothing. Passing a secret key as the client key throws; create the client with
`createClient(url, { awsCredentialsProvider })` instead. To call as `service_role` without the SDK (curl, Postman), see
"`service_role` without the SDK" in the [repository README](../../../README.md).

### Local development against `aws amplifygen3 local run`

A local stack has no AWS account behind it. **Client
creation is identical to the deployed case** — pass the key `aws amplifygen3 local run` prints as the
second argument, exactly as you would pass a deployed publishable key. The SDK detects a
local backend from the loopback URL; the local gateway resolves the role. The client sends
the **same request shape as a deployed backend** and fabricates no identity header:

- `apikey: hpk_v1.local` alone is `anon`;
- that key plus a real Bearer JWT (validated against the local auth server's JWKS) is
  `authenticated`;
- a SigV4-signed request is `service_role`. Locally the SDK signs with fixed placeholder
  credentials and never calls your `awsCredentialsProvider`, because the local gateway checks
  only that the request is signed. So service code needs no AWS credentials locally.

```js
import { createClient } from '@aws-amplifygen3/backend-client-js'
import { fromNodeProviderChain } from '@aws-sdk/credential-providers'

// anon — the publishable key `aws amplifygen3 local run` printed, alone
const anon = createClient('http://localhost:3000', localPublishableKey)

// authenticated as the signed-in user (RLS applies) — after signing in with `backend.auth`
// the session JWT is sent as `Authorization: Bearer` automatically. (Or supply one
// explicitly with `webTokenProvider`.)
const user = createClient('http://localhost:3000', localPublishableKey)
await user.auth.signIn.email({ email, password })

// service_role (RLS bypassed) — server-side only, no key. The same call as against a
// deployed backend; locally it signs with placeholder credentials.
const admin = createClient('http://localhost:3000', {
  awsCredentialsProvider: fromNodeProviderChain(),
})
```

Because the local gateway resolves the role from the key/credential exactly as a
deployed backend does, RLS and role behaviour match a deployed stack; the same
app code runs locally and deployed with only the URL and key changing.

**Local mode is detected by the backend URL, not the key.** It is `true` when
`backendUrl` is a loopback host (`localhost`, `*.localhost`, `127.0.0.0/8`, `::1`,
`0.0.0.0`). Detection is synchronous and isomorphic (no DNS), so a custom alias that
merely _resolves_ to loopback is not auto-detected — pass `local: true` for such a
host (or `local: false` to force remote mode).

> **Migration note (breaking):** the `authScheme` option has been **removed** — the scheme is
> derived from the options (`awsCredentialsProvider` → SigV4, otherwise bearer). The SDK no longer
> exports `LOCAL_PUBLISHABLE_KEY` / `LOCAL_SECRET_KEY`, the `localIdentityProvider` option is gone,
> and the local secret key `hsk_v1.local` was removed (a local gateway answers it with a 401): local
> `service_role` is `awsCredentialsProvider`, as on a deployed backend.

### Language of auth emails and errors

`createClient(url, key, { auth: { locale: 'es' } })` makes the backend send its auth emails and
error messages in that language, through the `X-AmplifyGen3-Locale` header. Unset, the backend
uses the browser's `Accept-Language`, else English. The auth-js README, "Language of emails and
errors", has the details.

### Session and cross-tab sync

The minted JWT is held in memory only (there is no `persistSession` / `storage`
option): the session is what survives a reload. In a browser the client keeps the
session itself and sends it in a header (token mode) when the backend is on another
host than the page, so it works when the backend is on another site than the app; a
backend on the page's own host (any port, such as a local backend on
`localhost:3000`) uses the browser's cookies. `options.auth.authMode` (unset: chosen
that way; `'cookie'` outside a browser) and `options.auth.sessionStore`
(`'cookie'` by default: a first-party cookie on the app's host, which the app's own
server reads, so a server-rendered page sees the session) control it; the auth-js README has the details. In token mode
the session is in page-readable storage rather than an HTTP-only cookie, so script injected
into the app can read it. A deployed backend is always on a host of its own, so a deployed
app runs in token mode in every environment, and no setting turns on the HTTP-only cookie
(the auth-js README, "The XSS tradeoff"). In a browser, a sign-in,
sign-out, or profile update in one tab is announced to the app's other tabs over a
`BroadcastChannel`, which then re-read the shared cookie session; only the event name
is sent, never a token. Opt out with `options.auth.crossTabSync: false`.

The channel is named from `options.auth.storageKey`, which defaults to one namespaced
by host (`backend-<first-label>-auth-token`) so two backends — or two branches, which
are addressed as distinct subdomains — in one origin do not hear each other.

### Build outputs

The build emits CJS (`dist/index.cjs`), ESM (`dist/index.mjs`), and a
fully-bundled IIFE at `dist/umd/amplifygen3.js` for plain `<script>` use, which defines
the global `amplifygen3`.

The IIFE leaves out the Node-only AWS credential providers from
`@aws-sdk/credential-providers`, so a path that would reach one there (the ambient
default credential chain) throws, telling you to
pass an explicit `awsCredentialsProvider`.

There is no hosted `cdn.jsdelivr.net` / `unpkg` / JSR URL to import from yet. Vendor the
bundle yourself if you need script-tag usage.

### Custom `fetch`

```js
import { createClient } from '@aws-amplifygen3/backend-client-js'

const backend = createClient('https://<backend-id>.backend.<domain>', '<publishable-key>', {
  global: {
    fetch: (...args) => fetch(...args),
  },
})
```

### Throttling (HTTP 429)

The backend limits the request rate per branch and per account, and a branch's capacity per
instance while it scales up. A request over a limit is answered `429` with a `Retry-After`
header. The limits apply to all requests a branch receives, whatever key or credential each
one carries.

All data transports share the same retry eligibility: a `429` may be retried for any method;
`502`/`503`/`504` may be retried for GET/HEAD. A write (POST/PATCH/DELETE) may be retried only
on a `503` or `504` carrying `Retry-After`, the gateway's marker that the request did not
commit. A `Retry-After` on a `502` does not authorize a write retry. Marker presence controls
eligibility even if its value is empty or unreadable; parsing controls the wait instead.
Network errors are retried only for GET/HEAD, and caller cancellation is never retried.

Anonymous and bearer data requests use up to 4 attempts in total. Valid delta-seconds and
HTTP-date hints up to and including 20 seconds are honored. Backoff uses uniform jitter:
250–500 ms, then 500–1,000 ms, then 1–2 seconds (upper endpoints excluded), and a valid hint
is a minimum wait even for zero/past hints. An absent or invalid hint uses that backoff.
A hint over 20 seconds returns the original response without waiting or resending.
Superseded response bodies are released before waiting; the returned body remains readable.

SigV4 data requests (`awsCredentialsProvider`) use Smithy's `StandardRetryStrategy`, with up to
3 attempts. That strategy has its own hint parsing, backoff and delay bounds: it can retry after
a bounded delay for a hint over 20 seconds and retain backoff for a zero hint. Eligibility
predicates are shared with the plain-fetch paths, not the waiting policy.
`db: { retry: false }` disables automatic data retries on either path.

When a `429` is returned, the query resolves with an `error` whose `code`
is `THROTTLED` (exported as `THROTTLED_ERROR_CODE`) and whose `message` starts
`THROTTLED: too many requests to backend` and names the request ID. Retrying straight away
is likely to be throttled again, so lower the request rate instead:

```js
import { THROTTLED_ERROR_CODE } from '@aws-amplifygen3/backend-client-js'

const { error } = await backend.from('widgets').insert(rows)
if (error?.code === THROTTLED_ERROR_CODE) {
  // Slow down: batch rows into fewer requests, or cap concurrency.
}
```

Any other error response the backend sends without a JSON body also gets a `message` naming
its HTTP status, rather than an empty string.

### Blocked by a firewall in front of the backend

When the app reaches the backend through a CDN, a firewall rule there can refuse a request
before the backend sees it. The client recognizes the HTML page CloudFront returns for an AWS
WAF block: the query resolves with an `error` whose `code` is `REQUEST_BLOCKED` (exported as
`REQUEST_BLOCKED_ERROR_CODE`), whose `message` says the backend never received the request and
names the CloudFront request ID, and whose `hint` names the common causes. The AWS managed
common rule set blocks a request body of 8 KB or more, and body text that looks like script or
markup. `details` keeps the page. Splitting a large insert into smaller batches avoids the size
rule:

```js
import { REQUEST_BLOCKED_ERROR_CODE } from '@aws-amplifygen3/backend-client-js'

const { error } = await backend.from('notes').insert(rows)
if (error?.code === REQUEST_BLOCKED_ERROR_CODE) {
  // The backend never saw this request: send smaller batches, or change the CDN's rule.
}
```

Any other HTML error page gets a `message` saying that the CDN (CloudFront) or a proxy in front
of the backend answered, with an empty `code`. The client reads only the page, not the headers:
CloudFront puts its own headers on every response it relays, the backend's included.

### Finding a failed request in the logs

Every backend response carries an `x-request-id` header, and the backend's access logs are
searchable by it. An `error` from a response the backend sent has it as `error.requestId`, for
data requests and auth calls alike:

```js
const { data, error } = await backend.from('notes').select('*')
if (error) console.error(`${error.message} (request ${error.requestId})`)
```

`requestId` is undefined when no response arrived (a network failure, `status: 0`) and when a
CDN in front of the backend answered without forwarding the request. The error that
`throwOnError()` throws does not carry it: catch the `{ error }` result instead when you need it.

## Status caveats

- **`backend.auth` targets the backend's BetterAuth surface.**
  `@aws-amplifygen3/auth-js` is `BackendAuthClient`, built on the real `better-auth`
  client (cookie session -> JWT). Its behaviour is
  covered by unit tests against a mocked auth server but has not yet been
  exercised against a live backend. See its
  [README](../auth-js/README.md).

## Runtime support

`engines.node` is `>=22.0.0`; native `fetch` is required (no polyfill ships).
Modern browsers are supported.

## Known build warnings

### `UNUSED_EXTERNAL_IMPORT` in Vite / Rollup / Nuxt

When bundling your app you may see:

```
"PostgrestError" is imported from external module "@aws-amplifygen3/postgrest-js" but never used in "...dist/index.mjs".
```

**This is a false positive — your bundle is fine.** `@aws-amplifygen3/backend-client-js`
re-exports symbols like `PostgrestError` so you can import them from one place,
and the build merges all imports from a package into a single import statement.
Your bundler then sees a name that appears only in an `export`, not in the code
body, and flags it. The export _is_ the usage; downstream bundlers do not track
this. It is a known Rollup/Vite limitation with re-exported external imports.
Tree-shaking and bundle size are unaffected.

To suppress it:

**Vite / Rollup (`vite.config.js` or `rollup.config.js`):**

```js
export default {
  build: {
    rollupOptions: {
      onwarn(warning, warn) {
        if (
          warning.code === 'UNUSED_EXTERNAL_IMPORT' &&
          warning.exporter?.includes('@aws-amplifygen3/')
        )
          return
        warn(warning)
      },
    },
  },
}
```

**Nuxt (`nuxt.config.ts`):**

```ts
export default defineNuxtConfig({
  vite: {
    build: {
      rollupOptions: {
        onwarn(warning, warn) {
          if (
            warning.code === 'UNUSED_EXTERNAL_IMPORT' &&
            warning.exporter?.includes('@aws-amplifygen3/')
          )
            return
          warn(warning)
        },
      },
    },
  },
})
```

## Development

Run from the monorepo root; `--filter` takes the npm name.

```bash
# Build (from the monorepo root)
pnpm --filter @aws-amplifygen3/backend-client-js run build
pnpm --filter @aws-amplifygen3/backend-client-js run build:watch

pnpm --filter @aws-amplifygen3/backend-client-js run lint
pnpm --filter @aws-amplifygen3/backend-client-js run typecheck
```

There is no npm publish step in this repo: `pnpm run pack:registry` builds the
registry tarballs a release uploads.

### Testing

`pnpm --filter @aws-amplifygen3/backend-client-js run test:unit` is the backend-free unit run and is what
you want locally. Note that the plain `test` target also runs `test:types`, which
invokes `jsr publish --dry-run` — there is no JSR publishing in this repository.

The in-browser UMD bundle check (`test:node:playwright`) needs Playwright. See [`../../../docs/TESTING.md`](../../../docs/TESTING.md) for
each target and what currently runs against what.

## License

Apache-2.0; see [`../../../LICENSE`](../../../LICENSE). Third-party attributions
are in [`../../../NOTICE`](../../../NOTICE).
