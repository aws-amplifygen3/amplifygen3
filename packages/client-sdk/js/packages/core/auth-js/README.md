# `@aws-amplifygen3/auth-js`

Auth client for the Backend Client SDK.

> ## Status
>
> This package is built on the **real [`better-auth`](https://www.better-auth.com/)
> npm package**, pinned to the exact version the backend auth server runs. The request
> paths, cookie handling, and `{ data, error }` envelope come from upstream rather
> than being reimplemented here; what this package adds is the imperative
> Supabase-idiom `BackendAuthClient`, the better-auth-idiom client over it (which is
> what `createClient(...).auth` returns -- see "better-auth-idiom client" below),
> the backend's `Session`/`User` projection, the reactive store, and the
> `AuthPluginNotEnabledError` diagnostics.
>
> Its behaviour is covered by unit tests against a mocked auth server, and against
> live backends by a separate end-to-end suite (Jest plus real-browser specs for OAuth,
> passkeys and account linking) that runs outside this repository.

## The target: the backend auth surface

The backend auth service is **[BetterAuth](https://www.better-auth.com/)**, mounted
at `<baseUrl>/auth` — and this client is better-auth's own client, configured for
that mount point.

| Method | Path                          | Purpose                                            |
| ------ | ----------------------------- | -------------------------------------------------- |
| POST   | `/auth/sign-up/email`         | register with email + password                     |
| POST   | `/auth/sign-in/email`         | sign in; sets the session cookie                   |
| POST   | `/auth/sign-out`              | sign out                                           |
| GET    | `/auth/get-session`           | read the current session                           |
| GET    | `/auth/token`                 | exchange the session cookie for a short-lived JWT  |
| GET    | `/auth/jwks`                  | public keys for JWT verification                   |
| GET    | `/auth/health`                | liveness                                           |
| POST   | `/auth/change-password`       | change the signed-in user's password               |
| POST   | `/auth/update-user`           | update the signed-in user's profile (`name`/`image`) |
| GET    | `/auth/list-sessions`         | list the user's active sessions                     |
| POST   | `/auth/revoke-session`        | revoke one session by token                         |
| POST   | `/auth/revoke-other-sessions` | revoke every session except the current one         |
| POST   | `/auth/revoke-sessions`       | revoke all sessions, including the current one      |
| POST   | `/auth/request-password-reset`| send a password-reset email                         |
| POST   | `/auth/reset-password`        | complete a reset with the emailed token             |
| POST   | `/auth/send-verification-email`| (re)send the email-verification message            |
| POST   | `/auth/change-email`          | request an email change (confirmation emailed)      |
| POST   | `/auth/email-otp/send-verification-otp`| send a sign-in one-time password           |
| POST   | `/auth/sign-in/email-otp`     | verify an email OTP; sets the session cookie (a two-factor user: see "Two-factor") |
| POST   | `/auth/sign-in/magic-link`    | send a magic sign-in link                           |

### First-person account management

A signed-in user can manage their own account over BetterAuth's base endpoints —
no plugin to enable, no email involved:

- `changePassword({ currentPassword, newPassword, revokeOtherSessions? })`
- `updateUser({ name?, image? })` — profile only; does **not** change email or password
- `listSessions()` / `revokeSession({ token })` / `revokeOtherSessions()` / `revokeSessions()`

These are on `BackendAuthClient` and, with the same names, on the better-auth-idiom
client (`createClient(...).auth.*`).

### Mail-dependent account flows

Served when the email bridge is configured (the auth server wires
`sendResetPassword`, `sendVerificationEmail`, and `user.changeEmail`). Same
`{ data, error }` convention:

- `resetPasswordForEmail(email, { redirectTo? })` — initiate a password reset
  (`POST /auth/request-password-reset`)
- `resetPassword({ token, newPassword })` — complete it with the emailed token
- `resendVerificationEmail(email, { callbackURL? })`
- `changeEmail({ newEmail, callbackURL? })` — confirmation is emailed; the address
  changes only after the link is followed. A user whose email is not verified yet is
  refused (403 `EMAIL_NOT_VERIFIED`): they verify their current address first
- `signInWithOtp({ email })` — send a sign-in one-time password
  (`POST /auth/email-otp/send-verification-otp`); complete with `verifyOtp`
- `verifyOtp({ email, token })` — verify the code and sign in, establishing the
  cookie session (`POST /auth/sign-in/email-otp`); for a two-factor user, see "Two-factor"
- `signInWithMagicLink({ email, callbackURL? })` — send a magic sign-in link
  (`POST /auth/sign-in/magic-link`); the session is established when the link is followed,
  except for a two-factor user (see "Two-factor")

On the better-auth-idiom client (`createClient(...).auth`) every call takes one object:
`requestPasswordReset({ email, redirectTo? })` (not `resetPasswordForEmail`),
`resendVerificationEmail({ email, callbackURL? })` (same name, object argument),
`resetPassword` and `changeEmail` as above, `signIn.emailOtp({ email, otp })`,
`signIn.magicLink({ email, callbackURL? })`, and `emailOtp.sendVerificationOtp({ email })`.

Account deletion is served when the backend enables `user.deleteUser`
(`POST /auth/delete-user`, confirmed by an emailed link), but this package has no
method for it yet; call it through `$fetch`.

### Two-factor (TOTP, emailed code, backup codes)

Served when the backend enables `plugins.twoFactor` in its auth settings (`backend.auth` in `amplify.jsonc`).
BetterAuth-native — no factor id, challenge id, or assurance-level (AAL) model.
TOTP needs no email/SMS transport, so it works on any backend that turns the
plugin on; the emailed code also needs `plugins.twoFactor.otp` and email delivery.
Same `{ data, error }` convention:

Signing in with a password as a user who has two-factor on does **not** return an error
(earlier versions returned `AuthSessionMissingError`, "Auth session missing!"):
`signIn.email` / `signInWithPassword` resolve with `session: null`, `twoFactorRedirect: true`
and `twoFactorMethods` (`'totp'`, `'otp'`; a backup code always works too). Show the matching
input, then finish with `twoFactor.verifyTotp`, `twoFactor.sendOtp` + `twoFactor.verifyOtp`,
or `twoFactor.verifyBackupCode`, which establishes the session:

```ts
const { data, error } = await auth.signIn.email({ email, password })
if (data.twoFactorRedirect) {
  // data.twoFactorMethods, e.g. ['totp', 'otp']
  const { data: verified } = await auth.twoFactor.verifyTotp({ code })
}
```

- `twoFactor.enable({ password })` — begins enrolment; returns `{ totpURI, backupCodes }`.
  The factor is not armed until the user proves possession with `verifyTotp`
- `twoFactor.getTotpUri({ password })` — re-reads the provisioning URI
- `twoFactor.verifyTotp({ code, trustDevice? })` — verifies a TOTP code, completing
  enrolment or a 2FA-gated sign-in; on success the session is (re)established and
  `SIGNED_IN` is emitted
- `twoFactor.generateBackupCodes({ password })` — issues a fresh set of recovery codes
- `twoFactor.sendOtp({ trustDevice? })` — emails the user a one-time code
- `twoFactor.verifyOtp({ code, trustDevice? })` — verifies the emailed code, completing a
  2FA-gated sign-in; for a signed-in user, the first verified code also turns two-factor on
  with no authenticator app
- `twoFactor.verifyBackupCode({ code, trustDevice?, disableSession? })` — verifies a
  recovery code, completing a 2FA-gated sign-in
- `twoFactor.disable({ password })` — turns two-factor off

These are on `BackendAuthClient` and, with the same shape, on the better-auth-idiom
client (`createClient(...).auth.twoFactor.*`).

For a user who turned two-step verification on, the passwordless sign-ins keep both factors:

- An emailed sign-in code or link never signs them in without the second step. A backend that
  refuses it answers `signIn.emailOtp` with the error `TWO_FACTOR_REQUIRES_PASSWORD` (403), and
  the emailed link lands on its error page with that code: they sign in with their password,
  which then asks for the second factor. A backend that asks for the second step after it answers
  as after a password: `signIn.emailOtp` / `verifyOtp` resolve with `session: null`,
  `twoFactorRedirect: true` and `twoFactorMethods`; finish with `twoFactor.verifyTotp` or
  `twoFactor.verifyBackupCode`. That second step never offers `'otp'`, since it must not come from
  the same inbox: `twoFactor.sendOtp` and `twoFactor.verifyOtp` answer
  `EMAILED_SECOND_FACTOR_REFUSED` (403) on it. A user without two-step verification signs in with
  the code or link as before.
- From a backend that asks for the second step, an emailed link for a two-factor user comes back
  to its `errorCallbackURL` (else its `callbackURL`) without a session, its address carrying
  `error=TWO_FACTOR_REQUIRED`. On that page
  `getRedirectResult()` (no request) returns the second step in cookie mode. In token mode the
  step's cookie is in the browser, out of the client's reach, so it returns an `error` with
  `code: 'TWO_FACTOR_REQUIRED'` that says to sign in with the password or an emailed code, whose
  second step the client finishes from its jar. The first client created on the page removes the
  markers from the address bar, and every client created on that address reports what they said
  until a client on the page signs in to that backend:

  ```ts
  const { data: step, error } = auth.getRedirectResult()
  if (step?.twoFactorRedirect) showTwoStep(step.twoFactorMethods)
  else if (error?.code === 'TWO_FACTOR_REQUIRED') showSignIn(error.message)
  ```

  On the better-auth-idiom client (`createClient(...).auth`) it is `getRedirectResult?.()`: the
  member is optional, so an adapter or test double written before it still type-checks.
- A user whose only second factor is the emailed code has nothing else to finish with after an
  emailed sign-in: `signIn.emailOtp` returns the error `TWO_FACTOR_REQUIRES_PASSWORD` (403), and
  their emailed link lands on the backend's error page with that code. They sign in with their
  password, which then asks for the emailed code.
- **Check `twoFactorRedirect`, not only `error`.** From a backend that asks for the second step,
  `signIn.emailOtp` and `verifyOtp` resolve for a two-factor user with `error: null` and
  `session: null`. An app that treats `error: null` as
  signed in must read `data.twoFactorRedirect` and show the second step, as it does for
  `signIn.email`.
- Every passkey must verify its user with a PIN, fingerprint or face. A device that does not is
  refused with `PASSKEY_USER_VERIFICATION_REQUIRED` (401), on registration and on sign-in.

### OAuth sign-in and account linking

Served when the backend configures a provider: a built-in `socialProviders` entry
(`google`, `github`, `apple`, …) or a `plugins.genericOAuth` provider. Both are invoked the
same way, by provider id:

- `signInWithOAuth({ provider, callbackURL? })` (`POST /auth/sign-in/social`) — returns the
  provider's authorization `url`; redirect the browser there. The auth server owns the
  callback (`/auth/callback/<providerId>`, the redirect URI to register with the provider),
  sets the session cookie, and redirects to `callbackURL`. On the better-auth-idiom client
  this is `signIn.social({ provider, callbackURL? })` (better-auth's name for a built-in
  provider) or `signIn.oauth2({ providerId, callbackURL? })` (for a generic one); both
  reach the same route.
- `identities.list()` / `identities.link({ provider, callbackURL? })` /
  `identities.unlink({ accountId })` — the user's linked accounts (`listAccounts` /
  `linkAccount` / `unlinkAccount` on the idiom client). `link` returns a provider URL to
  follow, like sign-in. To unlink, pass the listed account's `id` as `accountId`; the
  account's own `accountId` field is the provider's id for the user.

### Hosted sign-in pages

A branch can serve ready-made sign-in, sign-up and password-reset pages (`/auth/ui/*`) your app
can send users to, so you need not build those screens. They show your app's display name
(`backend.auth.appName` in `amplify.jsonc`) in the tab title and headings, and their look is fixed: for your
own look, build your sign-in screen with this SDK (`signIn`, `signUp`, and `getMethods()` below to
show the methods your backend serves).

The pages are off by default (they answer 404). Turn them on in the auth config:

```jsonc
"platform": { "hostedUi": { "enabled": true } }
```

They show exactly the sign-in methods the backend enables: the configured social and
generic-OAuth providers, email/password sign-in and sign-up, forgot / reset password, emailed
sign-in codes and links, passkeys, and the two-step verification step (authenticator app,
emailed code, or backup code). Send the browser there:

```ts
location.assign(backend.auth.hostedSignInUrl({ redirectUri: 'https://app.example.com/' }))
// back at redirectUri, signed in:
const { data } = await backend.auth.getSession()
```

- `hostedSignInUrl({ redirectUri, page?, lang? })` (idiom client) builds
  `<auth url>/ui/sign-in?key=<publishable key>&redirect_uri=<redirectUri>` locally; it makes
  no request. `page: 'sign-up'` opens the sign-up page instead.
- `lang: 'en' | 'es' | 'zh'` shows the pages in English, Spanish or Simplified Chinese, and they
  keep that language as the user moves between them. Without `lang` they follow the browser's
  language, and English when it prefers none of the three. Any other value throws.
- `redirectUri` must be an absolute URL on one of the backend's `trustedOrigins`; the page
  refuses any other with a 400. The page accepts a `*` match, but in token mode (the browser
  default) it hands the session back only to an exact entry: at a `*` match, a password,
  passkey or code sign-in shows an error on the page, and an OAuth sign-in returns signed out.
  Use an exact entry. The host must match as written: `http://localhost:5173` does not
  cover `http://127.0.0.1:5173`, a different origin. If you open the app at `127.0.0.1`, add that
  origin too.
- In token mode the page returns to the **root** of `redirectUri`'s origin (`/`), whatever path
  `redirectUri` names: `hostedSignInUrl` sends the root, marked, and carries the rest of
  `redirectUri` (path, query and fragment) as `amplifygen3_return`, in base64url. The client
  created on the root spends the sign-in code, removes both from the address bar, then goes on to
  that path; a return that brought no code (a verification link, which signs nobody in) goes on
  to it too. It follows only a path on the page's own origin. With
  `sessionStore: 'memory'` it shows that path in the address bar without loading it
  (`history.replaceState`), because a page load would lose the session. It does so as it is
  created, before the sign-in completes, so create the client before the app's router mounts: the
  router and every `SIGNED_IN` listener then read that path.
  So the app's root must load this client: an app served under a sub-path, or whose root is a
  server-rendered page without it, stays signed out. A backend whose page predates this rule
  returns to the root with the same parameters, so the client goes on in the same way.
- The page is gated by the publishable key, which rides in the URL because a redirect cannot
  set a header. The client must have been created with the key (`createClient(url, key)`).
- Its passkey button appears only where passkeys can work: the page's own origin (the backend's)
  must be in `plugins.passkey.origins`, with `rpId` covering its host.
- `getMethods()` reports whether they are on (`hostedUi`). The pages a sign-in returns to
  (`/auth/callback/*`) are served either way.

### Build your own sign-in screen

To build your own screen instead of the hosted pages above, use these calls. Read what the
backend serves once, show only that, and finish whichever flow the user picks; every call returns `{ data, error }`:

```ts
const backend = createClient(url, publishableKey)
const { data: methods } = await backend.auth.getMethods()
if (!methods) throw new Error('no /auth/methods') // older backend, or the key is wrong

// 1. Providers: one button each, then follow the provider URL.
for (const p of methods.social) addButton(p.name, async () => {
  const { data } = await backend.auth.signIn.social({ provider: p.id, callbackURL: location.href })
  if (data?.url) location.assign(data.url)
})
// (generic OAuth: methods.oauth, with signIn.oauth2({ providerId: p.id }))

// 2. Email and password, when methods.emailAndPassword.enabled.
const { data, error } = await backend.auth.signIn.email({ email, password })
if (data?.twoFactorRedirect) {
  // 3. Two-step: one input per data.twoFactorMethods ('totp', 'otp'; a backup code always works).
  await backend.auth.twoFactor.verifyTotp({ code })            // authenticator app
  // or: await backend.auth.twoFactor.sendOtp(); then twoFactor.verifyOtp({ code })
  // or: await backend.auth.twoFactor.verifyBackupCode({ code })
}

// 4. Passwordless, when served: passkey, emailed code, magic link. For a two-factor user the
//    emailed code and link can stop at the two-step too: handle data.twoFactorRedirect as in 3.
if (methods.passkey) await backend.auth.signIn.passkey()       // only on methods.passkeyRelyingParty origins
if (methods.emailOtp) {
  await backend.auth.emailOtp.sendVerificationOtp({ email })
  await backend.auth.signIn.emailOtp({ email, otp })
}
if (methods.magicLink) await backend.auth.signIn.magicLink({ email, callbackURL: location.href })
// On the page the link comes back to: backend.auth.getRedirectResult?.() (see "Two-factor").
```

- **Sign-up:** `signUp.email({ email, password, name, callbackURL })`, shown only when
  `methods.emailAndPassword.signUp` (an invite-only backend sets `disableSignUp`). Show the rule
  from `minPasswordLength` / `maxPasswordLength`. When the backend emails a verification link on
  sign-up (`requireEmailVerification` or `sendOnSignUp` in its auth config), `callbackURL` is
  where that link sends the user once the address is verified. Without it, the link ends on the
  backend's own confirmation page. The server checks a `callbackURL` on every sign-up, whether
  or not it sends that email: it must be on the backend's `trustedOrigins`, and any other URL
  fails the sign-up with `INVALID_CALLBACK_URL` and creates no account.
- **Forgot password:** offer it only when `methods.emailAndPassword.passwordReset`; then
  `requestPasswordReset({ email, redirectTo })` and, on the page the emailed link opens,
  `resetPassword({ token, newPassword })`.
- **Errors:** `error.code` carries BetterAuth's code (`INVALID_EMAIL_OR_PASSWORD`,
  `INVALID_CODE`, ...); word them for your users rather than showing the raw message.
- **After sign-in:** `getSession()` reads the session (see "Reading the session" below); the
  sections below cover two-factor enrolment, passkey registration, account linking and the
  session model.

### Reading the session

`getSession()` returns `{ data: { session }, error }` on both `backend.auth` and the
`createAuthClient` idiom client. `data` is never `null`: signed out is `data.session === null`,
and the user is `data.session.user`.

```ts
const { data, error } = await backend.auth.getSession()
if (error) throw error
if (!data.session) return showSignIn()
render(data.session.user)
```

This is not the upstream better-auth shape. There, `getSession()` puts the user at `data.user`
and returns `data: null` when signed out. A guard copied from the better-auth docs, such as
`if (!data?.user) redirect('/sign-in')`, sends every signed-in user back to the sign-in page.

The reactive session state is different: `useSession()` (React) and `$store` hold
`data: { session, user } | null`, upstream's shape. There the user is `data.user` and signed
out is `data === null`. Do not move a guard between `getSession()` and `useSession()` without
changing it.

The session's JWT is `data.session.access_token` (the token sent to the data API). There is no
`session.token`.

The session (the `Session` type) holds:

| Field                      | Value                                                                           |
| -------------------------- | ------------------------------------------------------------------------------- |
| `access_token`             | The JWT the data API takes as `Authorization: Bearer`.                          |
| `expires_at`, `expires_in` | When that JWT expires (its `exp`, in epoch seconds), and the seconds left then. |
| `token_type`               | `'bearer'`.                                                                     |
| `refresh_token`            | Always `''`: there is no refresh token (see "Session model").                   |
| `user`                     | The signed-in user, below.                                                      |

The user (the `User` type, also `data.user` from `getUser()` and the sign-ins) holds:

| Field                           | Value                                                                              |
| ------------------------------- | ---------------------------------------------------------------------------------- |
| `id`                            | The user's id (the JWT's `sub`).                                                   |
| `email`, `name`                 | The email address and the display name.                                            |
| `image`                         | The profile picture URL; absent when none is set.                                  |
| `emailVerified`                 | Whether the email address is verified.                                             |
| `twoFactorEnabled`              | Whether two-factor is on (a backend that enables two-factor).                      |
| `createdAt`, `updatedAt`        | ISO-8601 strings: when the account was created and last changed.                   |
| `created_at`, `updated_at`      | Deprecated: the same values under the legacy names. Read `createdAt`.              |
| `role`, `aud`                   | Always `'authenticated'`: fixed values, not application roles.                     |
| `app_metadata`, `user_metadata` | Always `{}`: the backend keeps no per-user metadata.                               |
| `email_confirmed_at`            | `updatedAt` (or `createdAt`) when the address is verified: read `emailVerified`.   |

When the server's record cannot be read as the session is minted, the user is built from the
JWT alone. Only `id`, `email` and `name` come from it, and `createdAt` (and `created_at`) is `''`.
`role`, `aud` and the two metadata fields hold the fixed values above. `image`, `emailVerified`,
`twoFactorEnabled`, `updatedAt`, `updated_at` and `email_confirmed_at` are absent.

The `User` type marks `createdAt` optional, though the SDK always sets it, so that a `User`
built by hand with only `created_at` (a test mock, say) still type-checks. That is deprecated:
set `createdAt`. It becomes required when `created_at` and `updated_at` are removed.

There is no phone number, last sign-in time, or list of linked identities on the user. Linked
accounts come from `identities.list()` (`listAccounts()` on the `createAuthClient` client), and
each active session, with when it started, from `listSessions()`.

To decide what a user may do, call `getUser()` instead (`data.user`). It reads the server's
record; `getSession()` returns the client-cached session and its JWT claims, unverified.

`BackendAuthClient.onAuthStateChange((event, session) => ...)` delivers `INITIAL_SESSION` once on
subscribing, then `SIGNED_IN`, `TOKEN_REFRESHED`, `USER_UPDATED` and `SIGNED_OUT` (the
`AuthChangeEvent` TSDoc says which call fires each). `getSession()` fires no `SIGNED_IN`, so a
cookie-mode redirect sign-in shows up on the next `getSession()` without an event. A session that
expires or is revoked from another device fires `SIGNED_OUT` only once the client re-reads the
session and finds it gone ("A session that ends elsewhere", under "Session model"). A password
reset fires none: the emailed link brings a token to your page, and
`resetPassword({ token, newPassword })` completes it. On the `createAuthClient` client, subscribe
to `$store` instead.

### Sign-in methods (`getMethods`)

For a custom login screen, `getMethods()` returns what the backend serves (`GET /auth/methods`,
the same snapshot the hosted page renders), so the screen shows exactly those:

```ts
const { data: methods } = await backend.auth.getMethods()
methods?.social          // [{ id: 'google', name: 'Google' }, ...] -> signIn.social({ provider: id })
methods?.emailAndPassword.signUp
methods?.passkeyRelyingParty // { rpId, origins } or null: passkeys work only on those origins
```

It is display data only (no secrets), gated by the publishable key like the rest of `/auth`.

### Language of emails and errors (`locale`)

Set `locale` to a language tag (`'es'`, `'pt-BR'`) and the backend sends its auth emails and its
error messages in that language. The client sends it on every auth request in the
`X-AmplifyGen3-Locale` header (exported as `LOCALE_HEADER` for server code that calls the auth
API directly). Error codes do not change, so code that checks `error.code` keeps working.

```ts
const auth = new BackendAuthClient({ url, locale: 'es' })
```

- Unset, nothing is sent, and the backend uses the browser's `Accept-Language`, else English.
- `getMethods()` lists the languages the backend serves in `locales`. A request that names any
  other gets a 400 with the code `UNSUPPORTED_LOCALE`, and no email is sent.
- A value that is not a language tag (`'es_MX'`, `'english'`) throws when the client is built.
- To switch language, build a new client with the new `locale`.

### Passkeys (WebAuthn)

Served when the backend enables `plugins.passkey`. A signed-in user registers a passkey,
then can sign in passwordlessly with it:

- `passkey.register({ name? })`, `passkey.list()`, `passkey.update(id, name)`,
  `passkey.delete(id)`, and `passkey.signIn()` on `BackendAuthClient`
- `passkey.addPasskey()`, `passkey.listUserPasskeys()`, `passkey.updatePasskey({ id, name })`,
  `passkey.deletePasskey({ id })`, and `signIn.passkey()` on the idiom client

`update` / `updatePasskey` renames one of the signed-in user's own passkeys and returns it.

These need a browser (`navigator.credentials`).

### Session model

The session is the backend's **session cookie** — `__Host-amplifygen3.session_token` on a deployed
backend (`__Secure-amplifygen3.session_token` with `crossSubDomainCookies`, `amplifygen3.session_token`
locally) — which you exchange for a short-lived
JWT via `GET /auth/token`. That JWT is what you send as
`Authorization: Bearer …` to the data API.

There is **no access/refresh token pair**: no `refresh_token`, no refresh grant,
no `expires_at`-driven auto-refresh ticker. When the JWT is stale you re-hit
`GET /auth/token`.

**A session that ends elsewhere.** `getSession()` serves the cached JWT until it nears its
expiry, so on its own it does not notice a session that ended on the server (revoked, expired,
or a local backend recreated with new signing keys). Two things catch it. When a re-read of the
cookie session finds none where one was cached, the client drops it and emits `SIGNED_OUT`, in
that tab only: each tab finds out from its own session. Only a definite answer signs out: a read
that fails (the auth server or its database down) keeps the session and reports the error.
And the composed client (`@aws-amplifygen3/backend-client-js`) re-reads the session as soon as
the backend refuses its JWT on a data request: with a live session of the same user it re-sends
that request once with a fresh JWT; with none it returns the refusal and later requests go out
as `anon`. The refused request is never re-sent as `anon` or as another user, so a signed-in
user's request never comes back with row-level-security-filtered rows that look complete.

The JWT is held **in memory only** — never written to `localStorage` or any other
storage. The session is what survives a reload, and the JWT is re-minted from it on
demand, so storing it too would only widen the XSS surface. Where the session lives
depends on the mode: in cookie mode it is the backend's HTTP-only cookie, which page
script cannot read; in token mode it is in page-readable storage (see "The XSS tradeoff"
below).

**Token mode (the default in a browser when the backend is on another host).** To an app on
another site the backend's cookie is third-party: Chrome does not keep the default
`SameSite=Lax` cookie set by a cross-site request, and Safari and Firefox block third-party
cookies. So when the backend is on another host than the page, the client keeps the backend's
session cookies itself and sends them on every `/auth` request in the `X-AmplifyGen3-Session`
header, with no browser cookies (`credentials: 'omit'`); the backend returns the cookies it
sets in `X-AmplifyGen3-Set-Session`. This works on any frontend host, with no proxy. A backend on
the page's own host, on any port, keeps its cookie first-party, so the client uses the
browser's cookies there: a dev server on `http://localhost:5173` with a local backend on
`http://localhost:3000`. A deployed backend is always on a host of its own, never under the
app's host, so a deployed app runs in token mode in every environment.

- `authMode: 'token' | 'cookie'` — left unset, `'token'` in a browser whose backend is on
  another host, `'cookie'` for a backend on the page's own host and outside a browser. Set it
  to pin a mode.
- `sessionStore` — where token mode keeps the session: `'cookie'` (the default: a first-party
  cookie on the app's host, shared by the app's tabs, kept across reloads, and sent to the app's
  own server, so `createServerAuth` sees the session; see "SSR with a backend on another host"),
  `'localStorage'` (shared by the app's tabs and kept across reloads, but never seen by the app's
  server), `'sessionStorage'` (one tab), `'memory'` (this page only), or your own
  `{ getItem, setItem, removeItem }`. Left unset, the cookie holds at most one cookie's worth
  (about 3 KB, since it rides every request to the app's host); a larger session goes to
  `localStorage`, with a console warning, and the app's server does not see it. Set `'cookie'`
  to split a large session across several cookies instead. Left unset on a page whose cookies
  are blocked, it is `'localStorage'`; a session an earlier version kept in `localStorage` moves
  into the cookie when the client is created. Its `getItem` must be
  synchronous, like `localStorage`'s: if it returns a Promise the client logs a warning and
  keeps the session in memory for the page, so it does not survive a reload. `setItem` and
  `removeItem` may return a Promise; it is not awaited, and a rejection is logged once. When the chosen storage is
  unavailable (private browsing, blocked site data) the client keeps the session in memory
  and logs a warning.
- **The XSS tradeoff.** In token mode the session is not an HTTP-only cookie: with the
  default store it sits in a script-written cookie on the app's host, `<storageKey>.session`
  (`__Host-` on `https:`), where any script
  running on the app's origin can read it and use it until it expires or is revoked.
  `'sessionStorage'` and `'memory'` shorten how long it is kept, not who can read it. Keep
  injected script out of the app (a strict Content-Security-Policy helps). A deployed app
  cannot move the session out of script's reach: its backend is on a host of its own, so
  there is no HTTP-only-cookie mode to turn on. Only a backend on the page's own host (the
  local stack) gets cookie mode. A backend on a same-site subdomain (`api.example.com` for an
  app on `example.com`) is not detected as such; pin `authMode: 'cookie'` for it.
- **Redirect sign-ins** (OAuth, magic links, email verification, the hosted sign-in page)
  cannot carry a header. The backend hands a redirect's sign-in only to the **root** (`/`) of
  the return URL's origin, whatever path that URL names, so whoever asks for a sign-in link
  cannot choose the page its code lands on. So the client sends that root, marked
  `amplifygen3_mode=token`, with the rest of the URL (the `callbackURL` you pass, or the current
  page; a sign-up's link is marked only when you pass one) as `amplifygen3_return`, in
  base64url; a page of the backend's own origin keeps its path, since no code goes there. The backend redirects back to the root with a single-use, short-lived
  `?amplifygen3_code=`; a client created there exchanges it (`POST /auth/token-mode/exchange`),
  removes it from the address bar, then goes on to the path, and `getSession()` waits for it.
  An OAuth flow comes back to the root with its resume handle, and goes on the same way once it
  is resumed, or signed out if the resume is refused or fails. The client follows only a path
  on the page's own origin, and with `sessionStore: 'memory'` it shows the path in the address
  bar without loading it, as the client is created and before the sign-in completes, because a
  page load would lose the session. So
  the app's root must load this client, as for the hosted sign-in pages: an app served under a
  sub-path, or whose root is a server-rendered page without it, stays signed out. A backend that
  predates the root rule returns to the same root URL, so the client goes on in the same way. An
  OAuth or hosted-page code is bound to a PKCE verifier the client keeps in `localStorage`
  (`<storageKey>:pkce-verifier`), so only this browser can redeem it; an email-link code is not
  bound, so a link opened on another device signs that device in. The code only ever goes to an
  exact trusted origin of the backend's auth config, never a wildcard one.
- **When the return address cannot take a code.** A token-mode OAuth sign-in whose
  `callbackURL` (or `newUserCallbackURL`) is not a marked URL on an exact trusted origin is
  refused at the start with a 400, code `TOKEN_MODE_CALLBACK_REQUIRED`: add the app's origin to
  the backend's `trustedOrigins`. If the backend still finds at the callback that the address
  cannot take a code, it redirects to the error URL with `error=token_mode_redirect_refused`
  instead of signing the browser in; the hosted error page says the app's address is not trusted.
- `exchangeCodeForSession(code)` does that exchange by hand; it returns a
  `token_mode_required` error in cookie mode.
- **Token mode needs a backend that serves it.** When a call that sets cookies the client needs
  succeeds but its response carries no `X-AmplifyGen3-Set-Session`, the call returns an
  `AuthSessionMissingError` with code `token_mode_unsupported` and logs a warning, instead of
  leaving the page signed out or failing a later step. Those calls are a password sign-in
  (including its two-factor step), an email-code sign-in (or its two-factor step), a passkey
  sign-in's start, and a sign-up that creates a session. The backend's auth server predates token mode, or a proxy in
  front of it drops that header. After a sign-up the account exists, so sign in rather than
  signing up again once the backend serves token mode. A local backend from `aws amplifygen3 local run` serves it once the CLI runs a
  current local backend image: update the CLI. A sign-up that waits for email verification
  creates no session and is not checked. A redirect sign-in against such a backend comes back
  with no `amplifygen3_code` and stays signed out; this check does not cover it.

The stored session is a credential: anything that runs script on the app's origin can read
it, as with any token a page keeps. Keep the app free of injected script (a
Content-Security-Policy helps), or choose `'sessionStorage'` or `'memory'` to narrow how
long it lives.

**Cross-tab sync.** In a browser, a sign-in, sign-out, or profile update in one tab is
announced to the app's other tabs over a `BroadcastChannel` named from `storageKey`
(`backend-auth:<storageKey>`). The message carries only the event name, never a token: each
receiving tab drops its cached JWT and re-reads the cookie session the tabs share, then
emits the same `onAuthStateChange` event. `TOKEN_REFRESHED` is not announced (each tab mints
its own JWT). It is on by default; pass `crossTabSync: false` to opt out. It never runs
outside a browser, and the `/server` helpers turn it off.

### Rate limits

A deployed backend rate-limits every auth endpoint, per client address (a test backend can turn
this off with `rateLimit.enabled: false` in `backend.auth` of `amplify.jsonc`). Each endpoint
counts on its own, in a fixed 60-second window that starts with its first request:

- **Endpoints that send an email** (password reset, verification email, magic link, email code,
  two-factor code, email change, account deletion): 100 a minute, or 300 when the backend sends through its own
  SMTP server.
- **Endpoints that check a credential** (sign-in, sign-up, two-factor and email-code
  verification, password change and reset): 600 a minute.
- **Everything else**, the session reads a server render makes included: 6,000 a minute.

Users behind one address (one network, or one app server that signs everyone in) share these.

On top of them, the endpoints that send an email share **one budget per email address**, whatever
address the caller comes from: a handful of requests for an email to one address a minute, counting
a magic link, an email code, a password reset, a verification link and an email change together.
The emailed second-factor code has a window of its own, so a burst of magic-link requests for an
address cannot stop a user who has already given the right password from finishing a sign-in; an
account deletion is not counted at all, since it needs that account's own session and password.
It is what stops anyone flooding a user's inbox, or spending the backend's daily email budget,
from many addresses at once. A request past it sends nothing and returns the same 429
below; the code or link already emailed stays valid, so a user who waits a moment and asks again
gets their email. Sign-in and sign-up are not counted against it, so a user mistyping their
password is never refused for it. There is no other limit per account.

A limited call returns `error.status === 429` with `error.code === 'over_request_rate_limit'`, and
`error.retryAfter` is the number of seconds to wait. Show it to the user ("try again in 40 seconds") rather than retrying a sign-in on their
behalf.

### Requests a firewall blocked

A CDN or firewall in front of the backend can refuse a request itself. When CloudFront answers
with its AWS WAF "Request blocked" page, the call returns an `error` with
`code === 'request_blocked'` and that status (usually 403). Its message says the backend never
received the request, names the CloudFront request ID, and names the common causes (a request
body of 8 KB or more, or body text that looks like script or markup). Any other HTML error page
gets a message saying that the CDN or a proxy answered. The backend's own errors are unchanged.

### Finding a failed call in the logs

An `error` from a response the backend sent carries the response's `x-request-id` as
`error.requestId` (also in `toJSON()`); the backend's access logs are searchable by it. It is
undefined when no response arrived, or when a CDN answered on the backend's behalf.

### Not available on the backend

None of the following are configured on the backend. The corresponding methods are
**present and throw `AuthPluginNotEnabledError`** — on `BackendAuthClient` and on the
better-auth-idiom client (`organization`, `admin`, …) alike — naming the BetterAuth
plugin an operator would have to enable. They are present rather than omitted so
a caller gets an actionable error instead of `undefined is not a function`:

- an MFA factor/challenge/AAL model (**TOTP two-factor is served** when the
  backend enables `plugins.twoFactor` — see "Two-factor (TOTP)" above)
- phone and SMS OTP (email OTP and magic links **are** served — see "Mail-dependent account flows")
- SSO / SAML
- Web3 / SIWE
- admin user CRUD from client code (it is server-only: `createServerAdmin` in `/server`)
- an anonymous sign-in endpoint

"Anonymous" on the backend is a **gateway** behaviour, not an auth call: a request that
carries no token is treated as the `anon` role (on the Aurora and Local engines
only).

### Roles

| Credential                                       | Gateway role    | Effect                        |
| ------------------------------------------------ | --------------- | ----------------------------- |
| none                                             | `anon`          | Aurora and Local engines only |
| valid user JWT (Bearer)                          | `authenticated` | subject to RLS                |
| SigV4-signed request (`awsCredentialsProvider`)  | `service_role`  | bypasses RLS                  |

Every request also carries the branch publishable key as `apikey`; that key alone
grants `anon`, never `service_role`.

## Installation

```bash
npm install --save @aws-amplifygen3/auth-js
```

The AWS SDK packages that SigV4 signing needs (`createServerAdmin`, and the data client's
`awsCredentialsProvider`) are regular dependencies, so no extra install is needed. They are
dynamic-imported, so they load only when a request is signed.

### Supported runtimes and bundlers

The package is built to ES2022 (class and private fields, optional chaining, `??`, `||=`), so a
bundler must parse ES2022 in `node_modules`:

- **Supported:** webpack 5, Next.js 15.5+ (webpack or Turbopack), Vite, esbuild, Rollup, Parcel 2,
  and React Native through Metro (its Babel transform covers `node_modules`).
- **Node:** 22.12 or later (`engines`).
- **Browsers:** Chrome 85+, Edge 85+, Firefox 90+, Safari 14.1+ (private fields, logical assignment).
- **Not supported:** webpack 4 and other tools on its older parser, unless they transpile
  `node_modules` with Babel; the build fails with `Module parse failed: Unexpected token`.

Most callers reach this package through
[`@aws-amplifygen3/backend-client-js`](../backend-client-js/README.md) as `backend.auth`, which
constructs it against `<baseUrl>/auth`. Given the status caveat above, if you
already hold a JWT you are better off passing the composed client's `webTokenProvider`
option and bypassing this client entirely:

```js
import { createClient } from '@aws-amplifygen3/backend-client-js'

const backend = createClient('https://<backend-id>.backend.<domain>', '<publishable-key>', {
  webTokenProvider: async () => myJwtFromAuthToken,
})
```

### Custom `fetch`

The client uses the runtime's global `fetch`; supply your own when the global is
unavailable or you need to customize request behaviour:

```js
import { BackendAuthClient } from '@aws-amplifygen3/auth-js'

const auth = new BackendAuthClient({
  url: 'https://<backend-id>.backend.<domain>/auth',
  fetch: fetch,
})
```

## Using the stock `better-auth` client

Because the backend auth service **is** BetterAuth, you can drive it with the
upstream [`better-auth/client`](https://better-auth.com/docs/concepts/client)
(`createAuthClient`) directly, without this SDK. Two things must be configured:

1. **Point it at `/auth`.** The stock client defaults its request path to
   `/api/auth`, but the backend mounts BetterAuth at `/auth`. Set it EITHER with a full
   `baseURL` ending in `/auth`, OR the origin plus an explicit `basePath: "/auth"`:

   ```js
   import { createAuthClient } from 'better-auth/client'

   // full URL...
   const authClient = createAuthClient({ baseURL: 'https://<backend-id>.backend.<domain>/auth' })
   // ...or origin + basePath — equivalent:
   const authClient = createAuthClient({
     baseURL: 'https://<backend-id>.backend.<domain>',
     basePath: '/auth',
   })
   ```

   The default (origin only) targets `/api/auth/*`, which the backend does not serve.

2. **Send the branch publishable key as `apikey`.** The backend gateway gates every
   non-public `/auth` route on it (just as it gates `/rest`), so it must ride every
   request. In the browser the session cookie is sent automatically; in a Node
   runtime supply a `fetch` that adds the header and keeps a cookie jar:

   ```js
   const authClient = createAuthClient({
     baseURL: 'https://<backend-id>.backend.<domain>/auth',
     fetchOptions: {
       // browser: a default `apikey` header is enough (the browser carries the cookie).
       headers: { apikey: '<publishable-key>' },
     },
   })
   ```

Everything else is stock BetterAuth: `authClient.signUp.email(...)`,
`authClient.signIn.email(...)`, `authClient.getSession()`, `authClient.signOut()`,
and the `{ data, error }` result shape. This client is upstream's, so its `getSession()` has
upstream's shape (`data.user`, `data: null` when signed out), not this SDK's `data.session`
(see "Reading the session"). Only the plugins the backend enables are served
(see "Not available on the backend" above); the session is the same cookie described in
"Session model", exchanged for a data API JWT via `GET /auth/token`.

This interop is guarded by a live regression test in the end-to-end suite.

## Entry points: SSR, reactive components, and idioms

`BackendAuthClient` (the default export) is the imperative,
[supabase-js](https://github.com/supabase/supabase-js)-shaped transport. On top
of the **same** proven cookie→JWT transport, this package also ships thin
additional surfaces so app authors can pick the one they already know. The
default entry point never pulls React in — only the React surface does.

> **Breaking:** the `AuthClient` export has been removed. It was a bare alias for
> `BackendAuthClient` and carried no behaviour of its own, so the fix is to import
> the class by its own name:
>
> ```diff
> - import { AuthClient } from '@aws-amplifygen3/auth-js'
> - const auth = new AuthClient({ url })
> + import { BackendAuthClient } from '@aws-amplifygen3/auth-js'
> + const auth = new BackendAuthClient({ url })
> ```

| Surface                    | For                                                      | Ships                                  |
| -------------------------- | -------------------------------------------------------- | -------------------------------------- |
| `@aws-amplifygen3/auth-js`        | the imperative client                                    | `BackendAuthClient`, types, errors      |
| `@aws-amplifygen3/auth-js/client` | [better-auth](https://www.better-auth.com/)-idiom client | `createAuthClient`                     |
| `@aws-amplifygen3/auth-js/react`  | React components                                         | `createAuthClient` + `useSession()`    |
| `@aws-amplifygen3/auth-js/server` | SSR + server-only admin (SigV4 `service_role`)           | `createServerAuth`, `getSessionCookie`, `createServerAdmin`, `defaultChainCredentialsProvider` |
| `@aws-amplifygen3/auth-js/core`   | framework-neutral reactive engine                        | `ReactiveAuth`, the session store      |

> **Clean subpath specifiers resolve.** Each surface above is a real
> `package.json` `exports` entry backed by a `tsdown` dual build — ESM
> (`.mjs` + `.d.mts`) and CJS (`.cjs` + `.d.cts`) — so the specifiers below work
> under both native-Node ESM and CJS, mirroring the sibling core packages. A
> module-resolution test in `test/module-resolution.test.ts` proves every subpath
> resolves so the table and examples cannot drift from what the package exposes.
>
> TypeScript projects on the legacy `"moduleResolution": "node"` ignore `exports`;
> a `typesVersions` map points each subpath at its `.d.cts` declarations so the
> specifiers typecheck there too.
>
> **Only `/server` may reach Node-only code.** The AWS default credential chain
> (`defaultChainCredentialsProvider`, which loads `@aws-sdk/credential-providers`)
> is exported from `/server` alone: a bundler follows even a lazy `import()`, so on
> any other entry it would pull Node builtins into a browser bundle.
> `test/browser-bundle.test.ts` bundles every other entry for the browser and fails the
> build if one reaches it or any other Node-only module. It also builds each one with Vite
> (Rollup), which fails on a named import from a module a dependency's `browser` field maps to
> `false`, and with webpack, which fails on any `node:` import, even one inside `try`.

### better-auth-idiom client

The backend auth server _is_ better-auth, so its client idiom maps 1:1 to what the
server actually serves:

```ts
import { createAuthClient } from '@aws-amplifygen3/auth-js/client'

const authClient = createAuthClient({ baseURL: 'https://<backend>/auth' })

const { data, error } = await authClient.signIn.email({ email, password })
await authClient.signUp.email({ email, password, name: 'Ada' })
await authClient.signOut()

// Arbitrary passthrough over the backend transport (credentials: 'include', cookie→JWT):
await authClient.$fetch('/health')
```

Surfaces whose better-auth plugin is not enabled on the backend
(`organization`, `admin`, …) are
**present and throw** `AuthPluginNotEnabledError` naming the plugin — the same
discoverable pattern `BackendAuthClient` uses for its ported surfaces — rather
than being absent.

### React (`useSession`)

```tsx
import { isAuthRetryableFetchError } from '@aws-amplifygen3/auth-js'
import { createAuthClient } from '@aws-amplifygen3/auth-js/react'

const authClient = createAuthClient({ baseURL: 'https://<backend>/auth' })

function App() {
  const { data, isPending, likelySignedIn, error, refetch } = authClient.useSession()
  if (isPending) {
    // Before the first read settles, the stored session says which page to draw.
    if (likelySignedIn === false) return <SignIn />
    if (likelySignedIn === null) return <p>Loading…</p> // cookie mode: nothing to read
    return <Home user={null} /> // the read fills in the user, or switches to <SignIn />
  }
  if (!data && isAuthRetryableFetchError(error)) {
    return <button onClick={() => void refetch()}>Retry</button>
  }
  return data ? <Home user={data.user} /> : <SignIn />
}
```

`likelySignedIn` lets a reload draw the right page before the session check answers. In token
mode (a backend on another host than the page, the default there) the client reads it from its
session store when it is created: `true` when the store holds a session cookie, `false` when it
holds none. It is `null` when the client cannot tell: in cookie mode, whose session cookie is
HTTP-only, while a `amplifygen3_code` sign-in is still being exchanged, and on the server. A `true` can
still turn out signed out (the session expired or was revoked), so the page must follow `data`
once the check settles; after that, `likelySignedIn` follows `data`. It is a rendering hint, never
an authorization decision. Without React, `auth.hasStoredSession()` returns the same value.

Apply anything else the page needs before its first paint, such as a saved color theme, without
waiting on the session: read it in a script in `index.html`, not in a component that renders
after the session check.

When a session check (the one a client starts when it is created, or a `refetch()`) gets no
response, `error` is an `AuthRetryableFetchError` with status 0. That covers offline, DNS, CORS,
and a timeout or abort. Every other auth method, `getSession()` and `signIn.email()` included,
reports it the same way: it resolves to `{ error }` rather than rejecting. A `refetch()` reuses the cached JWT while that is still valid, so offline
it then keeps the session and reports no error. After a failed `refetch()`, `data` keeps the last
session, and its JWT may have expired. If the first check failed, `data` stays `null`, which then
means the session is unknown, not signed out.

An error response on the check sets an `AuthError` with its HTTP `status`, and also leaves the
session unknown. A signed-out session is not an error: the check reports signed out. A 401 or
403 on `GET /auth/get-session` is an error, though: signed out is a 200 there, so it means the
backend refused the request itself (usually a wrong publishable key). The example above
retries only the no-response case. To also offer a retry after a 5xx, make its check
`!data && (isAuthRetryableFetchError(error) || (error?.status ?? 0) >= 500)`. Any other failure
of the check sets an `AuthUnknownError`.

Create the client **once** for the app, not inside a component: a client starts one session
check when it is created, so one per render (or per React StrictMode double mount, or one in
`useMemo`) means one check each. Module scope works; in an app whose router imports every page up
front, create it lazily on first use so pages that never touch the backend do not check the session:

```ts
let client: ReturnType<typeof createClient> | null = null
export const backendAuth = () => (client ??= createClient(url, publishableKey)).auth
```

`useSession()` is built on `useSyncExternalStore`; its `getServerSnapshot`
returns a seeded `{ data: null, isPending: true, likelySignedIn: null }` so the server render and the
first client render agree and hydration is safe. React is an **optional peer
dependency** (`react >= 18`) — installing it is only required if you import this
subpath.

### Server-side rendering

On a server there is no browser to attach the HTTP-only `__Host-amplifygen3.session_token`
cookie, so pass the incoming request's cookies and the helper forwards them. It also
needs the branch's publishable key, the same one the browser client uses: a deployed
backend refuses any auth request without it, so the key is required.

```ts
import { createServerAuth, getSessionCookie } from '@aws-amplifygen3/auth-js/server'
import { cookies } from 'next/headers'

// In a React Server Component or route handler:
const auth = createServerAuth({
  baseUrl: 'https://<backend>/auth',
  publishableKey: process.env.AMPLIFY_BACKEND_PUBLISHABLE_KEY!,
  cookies: await cookies(),
})
const { data } = await auth.getSession()

// In middleware, an existence-only check (does not validate):
export function middleware(request: Request) {
  if (!getSessionCookie(request)) return Response.redirect(new URL('/login', request.url))
}
```

`createServerAuth` accepts a raw `Cookie` header, a `Headers`/`Request`, a plain
record, or a Next.js `cookies()` jar. It is read-only (no store, no
subscription) — a server render is a single pass. It acts as the signed-in user,
not as `service_role`: it sends the publishable key plus the user's session cookie
and is never SigV4-signed (that is `createServerAdmin`, below). A publishable key the
backend refuses comes back as a 401 `error` from `getSession()` and `getUser()`, not as a
signed-out session.

#### SSR with a backend on another host (`sessionStore: 'cookie'`)

When the backend is on another host than the app, the browser client runs in token mode, and by
default (`sessionStore: 'cookie'`) keeps the session in a first-party cookie on the app's own
host, so the app's server sees it with no option set: `__Host-<storageKey>.session` (`Secure; SameSite=Lax; Path=/`) on an `https:` page, split
into `.0`, `.1`, ... cookies if it grows past about 3 KB. `createServerAuth` and `getSessionCookie`
find that cookie and send it to the backend in `X-AmplifyGen3-Session`, the header the browser
sends, so the server reads the same session.

```ts
// Browser: the default sessionStore is 'cookie'
const backend = createClient(process.env.NEXT_PUBLIC_AMPLIFY_BACKEND_URL!, publishableKey)

// middleware.ts: read the session and persist one the backend extended
import { NextResponse, type NextRequest } from 'next/server'
import { createServerAuth, type SessionCookie } from '@aws-amplifygen3/auth-js/server'

export async function middleware(request: NextRequest) {
  const written: SessionCookie[] = []
  const auth = createServerAuth({
    baseUrl: `${process.env.AMPLIFY_BACKEND_URL}/auth`,
    publishableKey: process.env.AMPLIFY_BACKEND_PUBLISHABLE_KEY!,
    cookies: request.cookies,
    setCookies: (cookies) => void written.push(...cookies),
  })
  const { data } = await auth.getUser()
  const response = data.user
    ? NextResponse.next()
    : NextResponse.redirect(new URL('/login', request.url))
  // Every response carries the writes, so a session the backend ended is removed on the redirect too.
  for (const { name, value, options } of written) response.cookies.set(name, value, options)
  return response
}
```

- **Name the same key on both sides.** The cookie is named from the browser client's
  `storageKey`. Left unset, `createServerAuth` and `getSessionCookie` look under the key
  `createClient` picks for the backend's host (pass `baseUrl` to `getSessionCookie` for that),
  then under the bare auth client's default. Pass `storageKey` when the app sets its own.
- **Writing back.** A read can change the session (the backend extends one nearing expiry, or
  ends one); `setCookies` receives the cookies to write. Write them onto whichever response you return. A
  server with no cookie API sends `serializeCookie(cookie)` (from `/server`) as one `Set-Cookie`
  line per cookie. A React Server Component cannot set
  cookies; a `setCookies` that throws there does not fail the read, so let middleware persist it.
- **A write can race the browser.** The server writes back the jar it was sent. If the user signs in
  or out in the browser while that request is in flight, the response's cookie lands last and
  replaces the newer jar. Keep `setCookies` to the responses of navigations, not background
  fetches, so the window is one page load.
- **A live jar decides alone.** When a request carries a jar the server's clock does not call
  expired, the server reads only that jar, even if the backend's own session cookie is there too. A
  jar the backend no longer honours reads as signed out until the browser replaces it; a neighbour
  on the app's site cannot plant a backend cookie that would be read in its place. A jar the clock
  calls expired is sent once, as stored; if the backend refuses it, or a live jar exists, the server
  reads that instead. `getSessionCookie` is an existence check: it returns the first live jar's
  token, else the backend cookie, and reads an expired jar as no session.
- **Plain `http:` in development.** On `http://localhost` Chrome and Firefox keep the `__Host-`
  cookie, so nothing changes. On another `http:` host, or in Safari, the cookie has no `__Host-`
  prefix and no `Secure`. The server reads the unprefixed cookie only with `secureCookies: false`, since any
  other host on the app's site could set a cookie by that name.
- **The XSS tradeoff is unchanged.** The cookie is written by script, so it is not HTTP-only:
  page script can read the session, exactly as it can read the `localStorage` jar. The server
  trusts the backend's answer (`getUser`, `getSession`), never the cookie's contents.
- **Reads only.** The server's reads are GETs, which the backend's cross-site check passes. A
  server POST that carries the session is a cookie request to the backend, so it must name a
  trusted `Origin`.
- Redirect sign-ins still finish in the browser: the page exchanges `amplifygen3_code` as before,
  and the client writes the cookie. The PKCE verifier stays in `localStorage`.

### Signing in from server code

A web function or route handler can call `POST /auth/sign-up/email` and
`POST /auth/sign-in/email` directly, with the publishable key in `apikey` and no `Origin`
header; Node's built-in `fetch` works as is. The session comes back in the response's
`Set-Cookie`. The backend's cross-site request protection applies to browsers, so a request
that looks like one must name a trusted origin: one that sends `Origin`, `Referer`,
`Sec-Fetch-Site` or a cookie is checked against the backend's `trustedOrigins` and refused with
403 when it names no trusted origin.

```ts
const res = await fetch(`${process.env.AMPLIFY_BACKEND_URL}/auth/sign-in/email`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', apikey: process.env.AMPLIFY_BACKEND_PUBLISHABLE_KEY! },
  body: JSON.stringify({ email, password }),
})
```

### Server-only admin (`createServerAdmin`)

Cross-user administration — create / list / get / update / delete users — over the
auth server's `/auth/admin/*` routes, authorized as **`service_role`** (NOT a user session).
Because `service_role` bypasses RLS, this is **server-only**: it lives behind `/server` (the
eslint guardrail forbids importing it from a client entry).

Against a deployed backend the **AWS SigV4 signature** grants `service_role`: any principal in
the backend's owning account with `amplifygen3:Connect`. No key is needed. Signing is resolved once:

- **default (no `awsCredentialsProvider`)** — signs with the ambient default credential chain;
- **explicit `awsCredentialsProvider`** — signs as that identity instead.

Against a **local** backend (`aws amplifygen3 local run`, detected from a loopback `baseUrl`) the same call
works unchanged: requests are signed with fixed placeholder credentials, because a local gateway
checks only that a request is signed. No AWS credentials are needed locally, and
`awsCredentialsProvider` is ignored there. There is no `secretKey` option.

**Sign against the backend's own URL.** A SigV4 signature covers the host and path it is sent
to, so `baseUrl` must be the backend's own endpoint plus `/auth`. Through a proxy that strips a
path the backend refuses every admin call with a 401, so against a deployed backend, an admin
whose `baseUrl` has any other path
returns an `AuthError` with code `unsignable_base_url` (no HTTP status) from each call, without
sending it; constructing it does not throw.

```ts
import { createServerAdmin } from '@aws-amplifygen3/auth-js/server'

// The ambient credential chain signs by default (pass awsCredentialsProvider to override).
const admin = createServerAdmin({ baseUrl: 'https://<backend>/auth' })

const { data, error } = await admin.createUser({ email, password, name: 'Ada', role: 'user' })
await admin.listUsers({ limit: 50 })
// Find users: case-insensitive, `value` matched literally; `total` counts the matches.
await admin.listUsers({ search: { field: 'email', value: 'ada' }, sortBy: 'email', limit: 50 })
await admin.updateUser({ userId, data: { name: 'Ada L.' } })
await admin.deleteUser({ userId })

// Break-glass password reset: no current password, no emailed token. Does NOT revoke the
// user's sessions -- pair it with revokeUserSessions when resetting a stolen password.
await admin.setUserPassword({ userId, newPassword })
await admin.revokeUserSessions({ userId })

// One user's sessions, a page at a time; `total` counts all of them.
const { data: page } = await admin.listUserSessions({ userId, limit: 50, offset: 0 })

// Ban until unbanned: refuses every sign-in and signs the user out everywhere.
await admin.banUser({ userId, reason: 'abuse report 123' })
await admin.unbanUser({ userId })
```

`banUser` refuses every later sign-in (password, emailed link or code, OAuth) with `403`
`BANNED_USER`, ends all of the user's sessions and revokes their OAuth-provider tokens, long-lived
`offline_access` refresh tokens included. A JWT they already hold stays valid until it expires. A
ban has no expiry; `unbanUser` lifts it. `reason` is an operator note (`banReason`, null when
omitted, at most 1024 characters) that the user never sees: they get the auth server's fixed
banned-user message. `updateUser` refuses the ban fields, so a ban always signs the user out.

`listUsers` searches `email` or `name` (`operator`: `contains`, the default, or `starts_with`;
`value` at most 256 characters, with `%` and `_` taken literally) and sorts by `createdAt`, `email`
or `name` (`sortDirection` `asc`, the default, or `desc`). Any other value is a 400 `error`. To
page through a search without repeats, sort by `email`: it is unique, where ties in `name` or
`createdAt` can fall either side of a page boundary.

`listUserSessions` pages one user's sessions in id order: `limit` from 0 to 1000 (at most 100 per
page when omitted) and `offset` from 0 to 1,000,000. Any other value is a 400 `error`. `total`
counts all of the user's sessions, so there are more while `offset + sessions.length` is below it.
An auth server that predates paging ignores `limit` and `offset`, returns its default page in no
set order, and sends no `total`. The SDK then leaves `total` out rather than guess it. Read a
missing `total` as a server that cannot page: a later `offset` returns the same sessions again, so
stop there.

`setUserPassword` is the only way an operator changes an existing password: `updateUser` writes
the user row, and a password lives on the user's credential account, so passing `data.password`
there is refused with a 400 rather than silently accepted. The new password must satisfy the
backend's length policy (8–128 by default) — the same bound sign-up and `changePassword` hold.

Email-dependent admin flows (invite, generate-link) are intentionally not exposed —
they are not wired end to end on the backend. The client-reachable `BackendAuthClient.admin.*`
members stay throwing stubs: admin operations must go through `/server`.

## What is reusable today

Independent of the endpoint layer, these primitives are backend-agnostic
and expected to survive the re-derivation:

- JWT decoding and `base64url` helpers
- the error taxonomy in [`src/lib/errors.ts`](./src/lib/errors.ts)

Read [`src/`](./src/) for the canonical API — every public method and type carries
TSDoc.

## Requirements

- **Node.js 22.12 or later** (`engines.node >= 22.12.0`); native `fetch` required.
- Modern browsers are supported. The `better-auth/client` entry point references no
  Node built-ins, so it bundles cleanly for the browser (~30 kB minified, ~11 kB
  gzipped, including the `jwtClient` plugin).
- **`better-auth` is bundled into both the CJS and the ESM build**, so neither loads
  it at runtime and CommonJS consumers work without `require()` of an ES module. It is
  still declared in `dependencies`, pinned to the exact version the backend auth server
  runs, so dependency scanners report the version that ships; the build fails if the
  bundled copy differs from that pin. A client on a different version than the server
  is a silent wire mismatch, so upgrade the two together, and a better-auth security
  fix needs a new release of this package. Because it is declared, `npm`/`pnpm` still
  install its dependencies (`kysely`, `jose`, the database adapters) into your
  `node_modules`, even though nothing loads them.

## Development

Run from the monorepo root; `--filter` takes the npm name.

```bash
pnpm --filter @aws-amplifygen3/auth-js run build
pnpm --filter @aws-amplifygen3/auth-js run lint
pnpm --filter @aws-amplifygen3/auth-js run typecheck
```

Build outputs: CommonJS in `dist/main/`, ES modules in `dist/module/`, type
definitions at `dist/module/index.d.ts`. The additional surfaces
(`core`, `client`, `server`, `react`) emit alongside the root under
each of `dist/main/` and `dist/module/`, and are imported today via those built
paths (see the provisional-import note above). `tsconfig.json` sets
`jsx: "react-jsx"` so the React surface compiles; it is harmless for the
non-React files. A `package.json` `exports` map exposing clean subpath
specifiers is deferred until the package moves to a dual-ESM/CJS build.

### Testing

The suite is **backend-free and runs anywhere** — every test is a unit test over
`BackendAuthClient` and the `src/lib/` helpers, with `fetch` mocked:

```bash
pnpm --filter @aws-amplifygen3/auth-js run test
```

See [`test/README.md`](./test/README.md) for the suite layout.

## License

Apache-2.0; see [`../../../LICENSE`](../../../LICENSE). Third-party attributions
are in [`../../../NOTICE`](../../../NOTICE).
