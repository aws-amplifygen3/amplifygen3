import type { SessionState } from '../core/session-store'
import type { Store } from '../core/session-store'
import type { AuthError } from '../lib/errors'
import type { AuthMethods } from '../lib/types'
import type { BackendAuthClientOptions } from '../lib/types'
import type { Passkey } from '../lib/types'
import type { PasskeyRegisterOptions } from '../lib/types'
import type { PasswordSignInData } from '../lib/types'
import type { Session } from '../lib/types'
import type { TwoFactorApi } from '../lib/types'
import type { User } from '../lib/types'
import type { UserAccount } from '../lib/types'
import type { UserSession } from '../lib/types'

export type { Session, User, UserSession, AuthError }
export type { SessionState, Store }

/**
 * Options for {@link createAuthClient}.
 *
 * Named after better-auth's `createAuthClient({ baseURL, fetchOptions })` so a
 * caller arriving from better-auth passes the same options. `baseURL` is the
 * auth base (`https://<backend>/auth`); everything else is this SDK's cookie→JWT
 * transport under the hood.
 */
export interface ClientOptions<TAdapterApi = unknown> {
  /**
   * Base URL of the backend's auth service, e.g. `https://<backend>/auth`.
   * Named `baseURL` (better-auth spelling); `url` is accepted as an alias for
   * callers coming from {@link BackendAuthClient}.
   */
  baseURL?: string
  /** Alias for {@link ClientOptions.baseURL}. */
  url?: string
  /** Custom `fetch` implementation; defaults to the global. */
  fetch?: typeof fetch
  /** Extra headers merged into every auth request. */
  headers?: { [key: string]: string }
  /**
   * Schedule the initial session fetch on construction (browser only). Defaults
   * to `true`, matching better-auth's mount-time fetch.
   */
  fetchOnInit?: boolean
  /**
   * Names the cross-tab channel (see `crossTabSync`); the JWT is held in memory only.
   * Defaults to `backend-auth-token`.
   */
  storageKey?: string
  /**
   * Keep this app's tabs in step over a `BroadcastChannel`: a sign-in, sign-out or profile
   * update in one tab updates the others (they re-read the shared cookie session; no token is
   * sent). Defaults to `true`, browser only.
   */
  crossTabSync?: boolean
  /** The language of the backend's emails and errors: see {@link BackendAuthClientOptions.locale}. */
  locale?: BackendAuthClientOptions['locale']
  /** How the session travels: see {@link BackendAuthClientOptions.authMode}. */
  authMode?: BackendAuthClientOptions['authMode']
  /** Where token mode keeps the session: see {@link BackendAuthClientOptions.sessionStore}. */
  sessionStore?: BackendAuthClientOptions['sessionStore']

  /**
   * Selects a different idiom for the returned client, as an adapter factory call
   * (e.g. `BetterAuthAdapter()`). Omit it for the default, which is that same
   * better-auth adapter -- there is no non-adapter path.
   *
   * The return type of `createAuthClient` becomes the adapter's own API.
   */
  adapter?: import('../adapters/types').AuthAdapter<TAdapterApi>
}

/** Parameters for `signIn.email(...)`. */
export interface SignInEmailParams {
  email: string
  password: string
}

/** Parameters for `signUp.email(...)`. */
export interface SignUpEmailParams {
  email: string
  password: string
  /**
   * Optional display name. When omitted, this SDK sends the email's local part: the backend's
   * `POST /auth/sign-up/email` requires a name, so a raw call without one is refused.
   */
  name?: string
  /**
   * Where the emailed verification link sends the user after the server verifies the address.
   * Must be a trusted origin: the server refuses any other URL with `INVALID_CALLBACK_URL` and
   * creates no account. Without it, the link ends on the backend's own confirmation page.
   */
  callbackURL?: string
}

/**
 * The better-auth `{ data, error }` result convention. This SDK's existing client
 * already returns this shape, so the two conventions align.
 */
export type ClientResult<T> = { data: T; error: AuthError | null }

/** Options accepted by {@link AuthClientApi.$fetch}. */
export interface FetchOptions {
  method?: 'GET' | 'POST'
  /** JSON body; serialized and sent with `Content-Type: application/json`. */
  body?: Record<string, unknown>
  /** Extra headers for this call. */
  headers?: Record<string, string>
}

/**
 * The surface returned by {@link createAuthClient}, shaped after better-auth's
 * client so components and agents that know better-auth need to learn the least.
 */
export interface AuthClientApi {
  /** `signIn.email({ email, password })` — maps to `POST /auth/sign-in/email`. */
  signIn: {
    /**
     * For a user with two-factor on, resolves with `session: null`, `twoFactorRedirect: true` and
     * the `twoFactorMethods` to offer (not an error); finish with a `twoFactor.verify*` call.
     */
    email(params: SignInEmailParams): Promise<ClientResult<PasswordSignInData>>
    /**
     * Built-in `socialProviders` sign-in (google/github/…) — maps to `POST /auth/sign-in/social`
     * by `provider`. Returns the provider authorization `url` to redirect to, like {@link oauth2};
     * a provider the backend has not configured comes back in `error`.
     */
    social(params: {
      provider: string
      callbackURL?: string
    }): Promise<ClientResult<{ provider: string; url: string | null }>>
    /**
     * Generic OAuth/OIDC sign-in — maps to `POST /auth/sign-in/social` by `providerId`.
     * Returns the provider authorization `url` to redirect to (no session yet); the auth
     * server owns the callback + cookie, then the app mints the JWT via `getSession()`.
     * Served when the backend configures a `plugins.genericOAuth` provider.
     */
    oauth2(params: {
      providerId: string
      callbackURL?: string
    }): Promise<ClientResult<{ provider: string; url: string | null }>>
    /**
     * Passwordless passkey sign-in (WebAuthn). Runs the browser assertion ceremony
     * and establishes the session. Served when the backend enables
     * `plugins.passkey`; otherwise returns an `error`, not a throw.
     */
    passkey(options?: {
      autoFill?: boolean
    }): Promise<ClientResult<{ session: Session | null }>>
    /** Sends a magic sign-in link — maps to `POST /auth/sign-in/magic-link`. Success = "link sent". */
    magicLink(params: {
      email: string
      callbackURL?: string
    }): Promise<ClientResult<Record<string, unknown> | null>>
    /**
     * Verifies an email OTP and signs in — `POST /auth/sign-in/email-otp`. Send the code first via
     * {@link AuthClientApi.emailOtp}. For a user with two-factor on, a backend that asks for the
     * second step resolves with `session: null`, `twoFactorRedirect: true` and the
     * `twoFactorMethods` (never `'otp'`) instead; finish with `twoFactor.verifyTotp` or
     * `twoFactor.verifyBackupCode`. One that refuses it answers `TWO_FACTOR_REQUIRES_PASSWORD`.
     */
    emailOtp(params: {
      email: string
      otp: string
    }): Promise<ClientResult<PasswordSignInData>>
  }
  /** `signUp.email({ email, password, name?, callbackURL? })` — maps to `POST /auth/sign-up/email`. */
  signUp: {
    email(
      params: SignUpEmailParams
    ): Promise<ClientResult<{ user: User | null; session: Session | null }>>
  }
  /** Signs out — maps to `POST /auth/sign-out`. */
  signOut(): Promise<{ error: AuthError | null }>
  /**
   * Reads the current session.
   *
   * The result is `{ data: { session }, error }`, the same as `BackendAuthClient.getSession`.
   * `data` is never `null`: signed out is `data.session === null`, and the user is
   * `data.session.user`. This is NOT upstream better-auth's shape (`data.user`, `data: null`
   * when signed out), so a guard copied from the better-auth docs treats every user as
   * signed out. The reactive `$store` / `useSession()` state DOES use upstream's shape
   * (`data: { session, user } | null`; see {@link SessionState}), so a guard cannot move
   * between the two unchanged.
   *
   * @example
   * ```ts
   * const { data } = await authClient.getSession()
   * if (!data.session) return showSignIn()
   * render(data.session.user)
   * ```
   */
  getSession(): Promise<ClientResult<{ session: Session | null }>>
  /**
   * What the sign-in redirect this page loaded from left the app to do, read without a request.
   * An emailed (magic) link for a user with two-factor on comes back with no session: in cookie
   * mode this is that second step (`twoFactorRedirect: true`, `twoFactorMethods`; finish with a
   * `twoFactor.verify*` call), in token mode an `error` (`code: 'TWO_FACTOR_REQUIRED'`) saying to
   * sign in with the password or an emailed code. `{ data: null, error: null }` on any other page. Optional, so an
   * adapter or test double written before it still type-checks; the better-auth adapter has it.
   *
   * @example
   * ```ts
   * const result = authClient.getRedirectResult?.()
   * if (result?.data?.twoFactorRedirect) showTwoStep(result.data.twoFactorMethods)
   * else if (result?.error) showSignIn(result.error.message)
   * ```
   */
  getRedirectResult?(): ClientResult<PasswordSignInData | null>
  /**
   * Re-reads the session from the server and updates the store. Never rejects: a
   * failed read sets the store's `error` and keeps the prior `data` (see
   * {@link SessionState}).
   */
  refetch(): Promise<SessionState>
  /**
   * Mints a fresh JWT from the session cookie — maps to `GET /auth/token`, as better-auth's
   * jwt plugin serves it. A plain read: it neither updates the store nor emits an auth-state
   * event. The backend issues no refresh token: call this again for a new JWT.
   */
  token(): Promise<ClientResult<{ token: string } | null>>
  /** The key set session JWTs are signed with — maps to `GET /auth/jwks` (`jwtClient().jwks()`). */
  jwks(): Promise<ClientResult<{ keys: unknown[] } | null>>
  /**
   * Changes the signed-in user's password — maps to `POST /auth/change-password`.
   * A wrong current password comes back as an `error`, not a throw.
   */
  changePassword(params: {
    currentPassword: string
    newPassword: string
    revokeOtherSessions?: boolean
  }): Promise<ClientResult<{ user: User | null }>>
  /**
   * Updates the signed-in user's profile (`name`, `image`) — maps to
   * `POST /auth/update-user`. Does not change email or password.
   */
  updateUser(params: { name?: string; image?: string }): Promise<ClientResult<{ user: User | null }>>
  /** Lists the user's active sessions — maps to `GET /auth/list-sessions`. */
  listSessions(): Promise<ClientResult<{ sessions: UserSession[] }>>
  /** Lists the user's linked provider accounts — maps to `GET /auth/list-accounts`. */
  listAccounts(): Promise<ClientResult<{ accounts: UserAccount[] }>>
  /**
   * Links another OAuth/OIDC provider to the signed-in user — maps to `POST /auth/link-social`.
   * Returns the provider authorization `url` for the browser to follow (redirect flow); served
   * when the backend configures a `plugins.genericOAuth` provider.
   */
  linkAccount(params: {
    provider: string
    callbackURL?: string
  }): Promise<ClientResult<{ url: string | null }>>
  /**
   * Unlinks a linked account — maps to `POST /auth/unlink-account`. Pass the account's `id`
   * from `listAccounts()` as `accountId` (not the account's own `accountId` field, which is the
   * provider's id for the user).
   * The server refuses to unlink a user's only account (comes back as an `error`).
   */
  unlinkAccount(params: { accountId: string }): Promise<ClientResult<{ success: boolean }>>
  /** Revokes one session by its token — maps to `POST /auth/revoke-session`. */
  revokeSession(params: { token: string }): Promise<ClientResult<{ success: boolean }>>
  /** Revokes every other session, keeping the current one — `POST /auth/revoke-other-sessions`. */
  revokeOtherSessions(): Promise<ClientResult<{ success: boolean }>>
  /** Revokes all sessions including the current one — `POST /auth/revoke-sessions`. */
  revokeSessions(): Promise<ClientResult<{ success: boolean }>>
  /**
   * The URL of the branch's hosted sign-in pages (for your own screen, use `signIn` / `signUp`):
   * send the user's browser there, and they come back
   * to `redirectUri` signed in (the session cookie set on the backend), ready for
   * `getSession()`. Built locally, no request: `<auth url>/ui/<page>?key=<publishable key>&redirect_uri=...`.
   *
   * `redirectUri` must be an absolute URL on one of the backend's `trustedOrigins`; the page
   * refuses anything else. In token mode (the browser default for a backend on another host) the
   * page returns to the root of `redirectUri`'s origin with a sign-in code, and the client on that
   * page spends it, then goes on to the rest of `redirectUri` (its path, query and fragment), as it
   * does from a return that brought no code (an emailed verification link), so the app's root must
   * load this client. Needs the client's publishable key (`createClient(url, key)` sets it),
   * since the hosted page is gated by it like every other `/auth` route. The pages are served only
   * when the backend's auth config sets `platform.hostedUi.enabled: true`; otherwise they answer
   * 404 (`getMethods()` reports `hostedUi`).
   *
   * `lang` picks the pages' language: `'en'`, `'es'` or `'zh'` (Simplified Chinese), and the
   * pages keep it as the user moves between them. Leave it out to follow the user's browser
   * language (English when the browser prefers none of the three).
   */
  hostedSignInUrl(params: { redirectUri: string; page?: 'sign-in' | 'sign-up'; lang?: 'en' | 'es' | 'zh' }): string
  /**
   * The sign-in methods the backend serves (`GET /auth/methods`), for a custom login screen:
   * which providers and flows are on, and where passkey sign-in can work.
   */
  getMethods(): Promise<ClientResult<AuthMethods | null>>
  /**
   * Requests a password-reset email — maps to `POST /auth/request-password-reset`.
   * Complete the reset with {@link AuthClientApi.resetPassword}. Resolves without error even
   * for an unknown address: the server does not disclose whether an account exists. Served
   * when the backend's email bridge is configured.
   *
   * `redirectTo` is where the emailed link points; it must be on the backend's
   * `trustedOrigins`, and the server appends the reset `token` as a query parameter.
   *
   * `BackendAuthClient` spells this `resetPasswordForEmail(email, { redirectTo })`; this
   * surface takes one object.
   *
   * @example
   * ```ts
   * await backend.auth.requestPasswordReset({ email, redirectTo: `${location.origin}/reset` })
   * ```
   */
  requestPasswordReset(params: {
    email: string
    redirectTo?: string
  }): Promise<ClientResult<Record<string, unknown> | null>>
  /** Completes a password reset with the emailed token — `POST /auth/reset-password`. */
  resetPassword(params: {
    token: string
    newPassword: string
  }): Promise<ClientResult<Record<string, unknown> | null>>
  /**
   * (Re)sends the email-verification message — `POST /auth/send-verification-email`. No
   * verification email is sent on sign-up unless the backend's auth config sets
   * `requireEmailVerification` or `sendOnSignUp`; use this to send one on demand or resend it.
   * Served when the backend's email bridge is configured.
   *
   * `callbackURL` is where the emailed link redirects once the address is verified; it must be
   * on the backend's `trustedOrigins`.
   *
   * `BackendAuthClient` has the same name with positional arguments,
   * `resendVerificationEmail(email, { callbackURL })`; this surface takes one object.
   *
   * @example
   * ```ts
   * await backend.auth.resendVerificationEmail({ email, callbackURL: location.href })
   * ```
   */
  resendVerificationEmail(params: {
    email: string
    callbackURL?: string
  }): Promise<ClientResult<Record<string, unknown> | null>>
  /** Requests an email change (confirmation sent to the old address) — `POST /auth/change-email`. */
  changeEmail(params: {
    newEmail: string
    callbackURL?: string
  }): Promise<ClientResult<Record<string, unknown> | null>>
  /**
   * Sends a sign-in one-time password — maps to `POST /auth/email-otp/send-verification-otp`.
   * Verify + sign in with `signIn.emailOtp`.
   */
  emailOtp: {
    sendVerificationOtp(params: {
      email: string
    }): Promise<ClientResult<Record<string, unknown> | null>>
  }
  /**
   * Thin passthrough to the auth server over this SDK's transport
   * (`credentials: 'include'`, cookie→JWT). Lets better-auth code that calls
   * `authClient.$fetch('/some/route')` work against the backend.
   */
  $fetch(path: string, opts?: FetchOptions): Promise<unknown>
  /** The neutral reactive store, for framework adapters (`get`/`subscribe`). */
  $store: Store<SessionState>
  /**
   * Two-factor authentication (TOTP, an emailed code, and backup codes). Served when the backend
   * enables `plugins.twoFactor`; otherwise calls return an `error`, not a throw.
   */
  twoFactor: TwoFactorApi
  /** Not enabled on the backend — throws `AuthPluginNotEnabledError`. */
  organization: Record<string, (params?: unknown) => Promise<never>>
  /**
   * Server-only — every member throws `AuthPluginNotEnabledError`. It has each method
   * `createServerAdmin` in `@aws-amplifygen3/auth-js/server` offers (where admin calls belong),
   * plus better-auth's `setRole`, `removeUser` and `impersonateUser`.
   */
  admin: Record<string, (params?: unknown) => Promise<never>>
  /**
   * Passkey (WebAuthn) management. Served when the backend enables
   * `plugins.passkey`; otherwise calls return an `error`, not a throw.
   * Passwordless sign-in itself is {@link AuthClientApi.signIn}`.passkey`.
   */
  passkey: PasskeyClientApi
}

/**
 * Passkey management surface on {@link createAuthClient}, using better-auth's
 * client idiom names (`addPasskey`, `listUserPasskeys`, `deletePasskey`, `updatePasskey`) over
 * this SDK's underlying passkey client. Passwordless sign-in is `signIn.passkey`.
 */
export interface PasskeyClientApi {
  /**
   * Registers a passkey for the signed-in user: fetches creation options, runs
   * the browser attestation ceremony, and verifies the credential.
   */
  addPasskey(options?: PasskeyRegisterOptions): Promise<ClientResult<Passkey | null>>
  /** Lists the signed-in user's passkeys. Maps to `GET /auth/passkey/list-user-passkeys`. */
  listUserPasskeys(): Promise<{ data: { passkeys: Passkey[] }; error: AuthError | null }>
  /** Deletes a passkey by id. Maps to `POST /auth/passkey/delete-passkey`. */
  deletePasskey(params: {
    id: string
  }): Promise<{ data: { status: boolean } | null; error: AuthError | null }>
  /** Renames a passkey; returns the updated passkey. Maps to `POST /auth/passkey/update-passkey`. */
  updatePasskey(params: {
    id: string
    name: string
  }): Promise<{ data: Passkey | null; error: AuthError | null }>
}
