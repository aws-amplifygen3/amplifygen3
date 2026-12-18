/**
 * `Uint8Array` as returned by `.slice()`.
 *
 * Kept as an alias because TypeScript's DOM and Node lib definitions disagree on
 * `Uint8Array`'s type parameter across versions; deriving it from `slice` keeps the
 * signatures below portable.
 */
export type Uint8Array_ = ReturnType<Uint8Array['slice']>

import type { AuthenticationResponseJSON } from '@simplewebauthn/browser'
import type { PublicKeyCredentialCreationOptionsJSON } from '@simplewebauthn/browser'
import type { PublicKeyCredentialRequestOptionsJSON } from '@simplewebauthn/browser'
import type { RegistrationResponseJSON } from '@simplewebauthn/browser'

import { AuthError } from './errors'
import type { SessionStorageChoice } from './token-mode'

// Re-export the WebAuthn ceremony JSON shapes so callers driving
// `navigator.credentials.*` themselves (via {@link PasskeyApi.startRegistration} /
// {@link PasskeyApi.startAuthentication}) get the option/response types from one
// place without adding a direct `@simplewebauthn/browser` import of their own.
export type {
  AuthenticationResponseJSON,
  PublicKeyCredentialCreationOptionsJSON,
  PublicKeyCredentialRequestOptionsJSON,
  RegistrationResponseJSON,
}

type Fetch = typeof fetch

/**
 * The minimal AWS credential shape `@smithy/signature-v4` needs to sign a request.
 * A real AWS SDK credential-provider return value (`AwsCredentialIdentity`) is
 * structurally assignable to this, so callers pass `fromNodeProviderChain()`,
 * `fromEnv()`, etc. directly.
 */
export interface AwsCredentials {
  accessKeyId: string
  secretAccessKey: string
  sessionToken?: string
  expiration?: Date
}

/**
 * A parameterless function resolving to a set of AWS credentials — the type the
 * factories in `@aws-sdk/credential-providers` return. Owned here so both the
 * data client (`@aws-amplifygen3/backend-client-js`) and the server admin surface sign
 * service_role requests through one shared signer and one type.
 */
export type AwsCredentialsProvider = () => Promise<AwsCredentials>

/**
 * The events {@link BackendAuthClient#onAuthStateChange} delivers, each with the session as it
 * stands after the change:
 *
 * - `INITIAL_SESSION`: once, right after subscribing, with the cached session (`null` until
 *   something has read it).
 * - `SIGNED_IN`: a password, emailed-code, passkey or two-factor sign-in, a sign-up that starts a
 *   session, or, in token mode, a redirect sign-in's `amplifygen3_code` exchange.
 * - `TOKEN_REFRESHED`: `refreshSession()` minted a new JWT.
 * - `USER_UPDATED`: `updateUser()` or `changePassword()`.
 * - `SIGNED_OUT`: `signOut()`, `revokeSessions()`, or a `revokeSession()` after which this
 *   client's cookie session reads as gone. It also fires when a re-read of the cookie session
 *   finds none where this client held one: `getSession()` at the cached JWT's expiry, or the
 *   composed client after the backend refused that JWT on a data request. The session is `null`.
 *
 * `getSession()` emits no `SIGNED_IN`, so a cookie-mode redirect sign-in (the backend's cookie,
 * no `amplifygen3_code`) is seen by the next `getSession()` without an event. A session that ends on
 * the server (it expires, or another device revokes it) emits nothing until such a re-read finds
 * it gone, and `refreshSession()` finding the cookie gone returns an error without an event. A
 * password reset emits nothing: the emailed link brings a token to the app's page, and
 * `resetPassword({ token, newPassword })` completes it. With `crossTabSync`, a sign-in, profile
 * update or sign-out made in another tab of the app is delivered here too, as `SIGNED_IN`,
 * `USER_UPDATED` or `SIGNED_OUT`; a session another tab only found gone is not.
 */
export type AuthChangeEvent =
  | 'INITIAL_SESSION'
  | 'SIGNED_IN'
  | 'SIGNED_OUT'
  | 'TOKEN_REFRESHED'
  | 'USER_UPDATED'

/**
 * Options for {@link BackendAuthClient}.
 *
 * Deliberately small: the backend's BetterAuth session is exchanged for a short-lived JWT, so
 * there is no refresh token to rotate and no auto-refresh ticker to schedule. In a browser the
 * client whose backend is on another host keeps the session itself (`authMode: 'token'`);
 * elsewhere it is the backend's cookie.
 */
export type BackendAuthClientOptions = {
  /** Base URL of the backend's auth service, e.g. `https://<backend>/auth`. */
  url?: string
  /** Additional headers to send with every auth request. */
  headers?: { [key: string]: string }
  /**
   * The language the backend's emails and error messages are in, as a language tag (`'es'`,
   * `'pt-BR'`). Sent as the `X-AmplifyGen3-Locale` header on every auth request, over one set in
   * `headers`. Unset, the backend uses the browser's `Accept-Language`, else English. The backend
   * refuses a language it does not serve with a 400 `UNSUPPORTED_LOCALE`; `getMethods()` lists
   * the ones it does in `locales`. A value that is no language tag throws.
   */
  locale?: string
  /**
   * Names this client's cross-tab channel (`backend-auth:<storageKey>`, see `crossTabSync`), so
   * two clients on one origin for different backends do not hear each other, and prefixes the
   * token-mode storage keys (`<storageKey>:session`, `<storageKey>:pkce-verifier`). The JWT itself
   * is held in memory only. Defaults to `backend-auth-token`.
   */
  storageKey?: string
  /**
   * Keep every tab of this app in step: a sign-in, sign-out or profile update in one tab is
   * announced on a `BroadcastChannel` (named from `storageKey`), and the other tabs drop their
   * cached JWT and re-read the cookie session the tabs share. Only the event name is sent, never
   * a token. Defaults to `true`; it is active only in a browser (a `window` with
   * `BroadcastChannel`), so a server process that serves many users never shares one.
   */
  crossTabSync?: boolean
  /** Custom `fetch` implementation. */
  fetch?: Fetch
  /**
   * How the session travels between this client and the backend:
   *
   * - `'token'`, the default in a browser when the backend is on another host than the page: the
   *   client keeps the backend's session cookies itself (see `sessionStore`) and sends them in the
   *   `X-AmplifyGen3-Session` header, with no browser cookies. The backend's cookie is third-party to an
   *   app on another site, and browsers drop or block third-party cookies, so this is what keeps a
   *   session working on any frontend host. Redirect sign-ins (OAuth, magic link, email
   *   verification) come back with a single-use `amplifygen3_code` that the client exchanges when the
   *   page loads; an OAuth one is bound to a PKCE verifier only this browser holds. The stored
   *   session is readable by any script on the page, unlike an HTTP-only cookie.
   * - `'cookie'`, the default outside a browser and when the backend is on the page's own host
   *   (any port: a local backend on `localhost:3000` behind a dev server on `localhost:5173`):
   *   the backend's HTTP-only cookie, as set by the backend, which the browser keeps because it
   *   is first-party. A deployed backend is on a host of its own, so a deployed app's browser
   *   client gets `'token'`.
   */
  authMode?: 'token' | 'cookie'
  /**
   * Where token mode keeps the session: `'cookie'` (the default: a first-party cookie on the app's
   * host, `__Host-<storageKey>.session` on an `https:` page, shared by the app's tabs and kept
   * across reloads, which the app's own server can read, so a server-rendered page sees the
   * session: see `createServerAuth` in `/server`), `'localStorage'` (shared by the app's tabs and
   * kept across reloads, but never sent to the app's server), `'sessionStorage'` (one tab),
   * `'memory'` (this page only), or an object with `getItem`/`setItem`/`removeItem`. Left unset,
   * the cookie holds at most one cookie's worth (about 3 KB, since it rides every request to the
   * app's host); a larger session is kept in `localStorage` instead, with a console warning, and
   * the app's server does not see it. Set `'cookie'` to split a large session across several
   * cookies. Left unset on a page whose cookies are blocked, it is `'localStorage'`; a session an
   * earlier version kept in `localStorage` moves into the cookie when the client is created.
   * A chosen store reads only itself: with `'cookie'` a session in `localStorage` is not read. Its `getItem` must be synchronous (an `async` one
   * cannot be read in time: the client warns and keeps the session in memory); `setItem` and
   * `removeItem` may return a Promise, which is not awaited. When the chosen store is unavailable (private browsing,
   * blocked site data or cookies) the client falls back to memory and warns. Anything
   * that runs script on the app's origin can read a stored session, as with any token kept by
   * the page; keep the app free of injected script (a Content-Security-Policy helps). Ignored in
   * cookie mode.
   */
  sessionStore?: SessionStorageChoice
}

const WeakPasswordReasons = ['length', 'characters', 'pwned'] as const

export type WeakPasswordReasons = (typeof WeakPasswordReasons)[number]

/** The `weak_password` payload a server may attach to a rejected password. */
export type WeakPassword = {
  reasons: WeakPasswordReasons[]
  message: string
}

/**
 * Resolve mapped types and show the derived keys and their types when hovering in
 * VS Code, instead of just showing the names those mapped types are defined with.
 */
// eslint-disable-next-line @typescript-eslint/no-unsafe-function-type -- `Function` is the intended "any callable" guard that keeps Prettify from expanding function types into a mapped type.
export type Prettify<T> = T extends Function ? T : { [K in keyof T]: T[K] }

/**
 * A stricter version of TypeScript's Omit that only allows omitting keys that actually exist.
 * This prevents typos and ensures type safety at compile time.
 * Unlike regular Omit, this will error if you try to omit a non-existent key.
 */
export type StrictOmit<T, K extends keyof T> = Omit<T, K>

/**
 * a shared result type that encapsulates errors instead of throwing them, allows you to optionally specify the ErrorType
 */
export type RequestResult<T, ErrorType extends Error = AuthError> =
  | {
      data: T
      error: null
    }
  | {
      data: null
      error: Error extends AuthError ? AuthError : ErrorType
    }

/**
 * similar to RequestResult except it allows you to destructure the possible shape of the success response
 *  {@link RequestResult}
 */
export type RequestResultSafeDestructure<T> =
  | { data: T; error: null }
  | {
      data: T extends object ? { [K in keyof T]: null } : null
      error: AuthError
    }

export type AuthResponse = RequestResultSafeDestructure<{
  user: User | null
  session: Session | null
}>

/**
 * A signed-in session: a short-lived JWT minted from the backend's session cookie
 * (`GET /auth/token`), plus the signed-in user.
 *
 * `getSession()` returns it at `data.session`, so the user is `data.session.user`;
 * signed out is `data.session === null`. This is not upstream better-auth's
 * `getSession()` shape, which puts the user at `data.user`.
 *
 * @example
 * ```ts
 * const { data, error } = await auth.getSession()
 * if (error) throw error
 * if (!data.session) return showSignIn()
 * render(data.session.user)
 * ```
 */
export interface Session {
  /** The JWT to send as `Authorization: Bearer`. Held in memory only, re-minted from the session cookie. */
  access_token: string
  /**
   * Always the empty string: the backend issues no refresh token. A new `access_token` is
   * minted from the session cookie instead. Never treat this field as a credential.
   */
  refresh_token: string
  /** Seconds until `access_token` expires, computed when the session was read. `0` if the JWT has no `exp`. */
  expires_in: number
  /** When `access_token` expires, in seconds since the Unix epoch (the JWT's `exp` claim). */
  expires_at?: number
  token_type: 'bearer'
  /** The signed-in user. */
  user: User
}

export const AMRMethods = [
  'password',
  'otp',
  'oauth',
  'totp',
  'mfa/totp',
  'mfa/phone',
  'mfa/webauthn',
  'anonymous',
  'sso/saml',
  'magiclink',
  'web3',
  'oauth_provider/authorization_code',
] as const

export type AMRMethod = (typeof AMRMethods)[number] | (string & {})

/**
 * An authentication method reference (AMR) entry.
 *
 * An entry designates what method was used by the user to verify their
 * identity and at what time.
 *
 * Note: Custom access token hooks can return AMR claims as either:
 * - An array of AMREntry objects (detailed format with timestamps)
 * - An array of strings (RFC-8176 compliant format)
 */
export interface AMREntry {
  /** Authentication method name. */
  method: AMRMethod

  /**
   * Timestamp when the method was successfully used. Represents number of
   * seconds since 1st January 1970 (UNIX epoch) in UTC.
   */
  timestamp: number
}

/**
 * A provider account linked to the signed-in user, as returned by
 * {@link BackendAuthClient#identities}.`list` (BetterAuth `GET /auth/list-accounts`).
 *
 * For a password-only user this is the single `credential` account; a user who has
 * linked a social provider (once OAuth linking ships) gets one entry per provider.
 * `unlink` takes the `accountId` of the entry to remove.
 */
export interface UserAccount {
  /** The BetterAuth account record id. Pass this to `identities.unlink` / `unlinkAccount`. */
  id: string
  /** The provider this account is for (`credential` for email+password, else the social provider id). */
  providerId: string
  /** The provider's own id for the user (e.g. the OIDC `sub`). Not what unlink takes. */
  accountId: string
  /** OAuth scopes granted to this account, when any. */
  scopes?: string[]
  createdAt?: string
  updatedAt?: string
}

export interface UserAppMetadata {
  [key: string]: any
}

export interface UserMetadata {
  [key: string]: any
}

/**
 * The signed-in user: `session.user`, and `data.user` from `getUser()`, the sign-ins and
 * `updateUser()`.
 *
 * The fields come from the backend's user record (`GET /auth/get-session`); timestamps are
 * ISO-8601 strings. When that read fails but the JWT exchange succeeds, the user is built from
 * the JWT's claims instead, and only `id`, `email` and `name` carry the user's own values.
 *
 * The timestamps are `createdAt` and `updatedAt`, as on the backend's user record and every other
 * auth type. `created_at` and `updated_at` hold the same values under the legacy names and are
 * deprecated. The last five fields hold fixed or derived values, kept for code written against
 * that session shape: `role` and `aud` (`'authenticated'`), two empty metadata objects, and
 * `email_confirmed_at`. Read `name`, `image` and `emailVerified` instead.
 */
export interface User {
  /** The user's id (the JWT's `sub` claim). */
  id: string
  /** The user's email address. */
  email?: string
  /** The user's display name. */
  name?: string
  /** Profile image URL; absent when none is set (`updateUser({ image })` sets one). */
  image?: string
  /** Whether the email address is verified. */
  emailVerified?: boolean
  /** Whether two-factor is on for this user (a backend with `plugins.twoFactor`). */
  twoFactorEnabled?: boolean
  /**
   * When the account was created; the empty string when the user was built from the JWT claims.
   * The SDK always sets it.
   *
   * It is optional only so that a `User` literal setting just `created_at`, such as a test mock,
   * still type-checks. Building a `User` that way is deprecated: set `createdAt`. It becomes
   * required when `created_at` and `updated_at` are removed.
   */
  createdAt?: string
  /** When the user's record last changed; absent when the user was built from the JWT claims. */
  updatedAt?: string
  /** @deprecated The same value as {@link User.createdAt}, under the legacy name. Read `createdAt`. */
  created_at: string
  /** @deprecated The same value as {@link User.updatedAt}, under the legacy name. Read `updatedAt`. */
  updated_at?: string
  /**
   * `updatedAt` (or `createdAt`) when `emailVerified` is true, else absent. The backend does
   * not record when the address was confirmed, so this is not that time: read `emailVerified`.
   */
  email_confirmed_at?: string
  /**
   * Always `'authenticated'`: the database role a signed-in user's requests run as, not an
   * application role.
   */
  role?: string
  /** Always `'authenticated'`. */
  aud: string
  /** Always `{}`. */
  app_metadata: UserAppMetadata
  /** Always `{}`. The display name is `name` and the picture is `image`. */
  user_metadata: UserMetadata
}

/**
 * One of a user's active sessions, as returned by
 * {@link BackendAuthClient#listSessions} (`GET /auth/list-sessions`).
 *
 * The `token` identifies the session and is what {@link BackendAuthClient#revokeSession}
 * takes to sign a specific one out. Timestamps are ISO-8601 strings as the auth
 * server emits them.
 */
export interface UserSession {
  /** Opaque session id. */
  id: string
  /** The session token — pass this to `revokeSession` to end this session. */
  token: string
  /** The owning user's id. */
  userId: string
  /** When the session expires (ISO-8601). */
  expiresAt: string
  /** When the session was created (ISO-8601). */
  createdAt: string
  /** When the session was last updated (ISO-8601). */
  updatedAt: string
  /** Originating IP, when the server recorded one. */
  ipAddress?: string
  /** Originating user agent, when the server recorded one. */
  userAgent?: string
}

/** A sign-in provider listed by {@link AuthMethods}: sign in with `signIn.social({ provider: id })`. */
export interface AuthMethodProvider {
  id: string
  name: string
}

/** Where passkey sign-in can work: a browser refuses a WebAuthn ceremony outside these. */
export interface PasskeyRelyingParty {
  rpId: string
  origins: string[]
}

/**
 * The sign-in methods the backend serves, from `GET /auth/methods` (the same snapshot the hosted
 * sign-in page renders), so a custom login screen can show exactly those. Display data only.
 */
export interface AuthMethods {
  emailAndPassword: {
    enabled: boolean
    /** False when the backend is invite-only (`disableSignUp`). */
    signUp: boolean
    minPasswordLength: number
    maxPasswordLength: number
    requireEmailVerification: boolean
    /**
     * Whether sign-up emails a verification link. True with `requireEmailVerification` false
     * means the link is sent but sign-in does not wait on it. Absent from backends that predate it.
     */
    verificationEmailOnSignUp?: boolean
    /** Whether "forgot password" works (it needs email delivery). */
    passwordReset: boolean
  }
  /** Built-in social providers (Google, GitHub, ...). */
  social: AuthMethodProvider[]
  /** `genericOAuth` providers; they also sign in through `signIn.social({ provider: id })`. */
  oauth: AuthMethodProvider[]
  magicLink: boolean
  emailOtp: boolean
  passkey: boolean
  /**
   * With `passkey`: the relying party. Passkey sign-in works only on a page whose origin is in
   * `origins` and whose host is `rpId` or under it; null without the passkey plugin.
   */
  passkeyRelyingParty: PasskeyRelyingParty | null
  twoFactor: {
    totp: boolean
    /** The emailed code as a second factor (needs email delivery). */
    emailOtp: boolean
  }
  /**
   * Whether the hosted sign-in pages (`hostedSignInUrl`) are served: only when the backend's auth
   * config sets `platform.hostedUi.enabled: true`. Otherwise the pages answer 404.
   */
  hostedUi: boolean
  /**
   * The languages a client may name in its `locale` option, as base language codes (`'es'`,
   * `'zh'`). Absent from backends that predate it.
   */
  locales?: string[]
}

/** A second factor BetterAuth offers at a two-factor-gated sign-in (its `twoFactorMethods`). */
export type TwoFactorMethod = 'totp' | 'otp'

/**
 * Data of a password or emailed-code sign-in, or of an emailed link's landing
 * (`BackendAuthClient.getRedirectResult`). For a user with two-factor on, the right password, code
 * or link does not establish a session yet: `session` is null, `twoFactorRedirect` is `true`, and
 * `twoFactorMethods` lists the factors this user can complete it with (`totp`: an authenticator
 * app, `otp`: an emailed code via {@link TwoFactorApi.sendOtp}). A backup code
 * ({@link TwoFactorApi.verifyBackupCode}) always works too. Finish with the matching
 * `twoFactor.verify*` call, which establishes the session. A sign-in that came from the user's
 * email (an emailed code or link) never offers `otp`: the second step must not come from the same
 * mailbox.
 */
export interface PasswordSignInData {
  user: User | null
  session: Session | null
  /** Present (and `true`) only when a second factor is required. */
  twoFactorRedirect?: true
  /** With {@link twoFactorRedirect}: the factors BetterAuth offers this user. */
  twoFactorMethods?: TwoFactorMethod[]
}

/**
 * Result of {@link TwoFactorApi.enable}: the authenticator provisioning URI plus
 * the one-time recovery codes, both shown once at enrolment.
 */
export interface TwoFactorEnableResult {
  /** `otpauth://` provisioning URI to render as a QR code for an authenticator app. */
  totpURI: string
  /** One-time backup recovery codes. Shown once here; the server stores them encrypted. */
  backupCodes: string[]
}

/**
 * Two-factor authentication surface (BetterAuth `two-factor` plugin: TOTP, an
 * emailed one-time code, and encrypted backup codes), shared by {@link BackendAuthClient} and the
 * better-auth-idiom {@link createAuthClient} so both expose one contract.
 *
 * BetterAuth-native by design: there is no factor id, challenge id, or
 * assurance-level (AAL). `enable`/`disable`/`getTotpUri`/`generateBackupCodes`
 * are account-management calls guarded by the current password; `verifyTotp` and
 * `verifyBackupCode` complete a 2FA-gated sign-in and so return the resulting
 * session. `sendOtp`/`verifyOtp` are the emailed-code factor: during a 2FA-gated
 * sign-in they complete it; for a signed-in user they also arm two-factor with no
 * authenticator app (BetterAuth turns it on at the first verified code). Served only when the backend enables `plugins.twoFactor`; otherwise
 * calls come back as an `error` (unregistered route), not a throw.
 */
export interface TwoFactorApi {
  /** Begins enrolment: returns the TOTP URI + backup codes. The factor is not armed until {@link TwoFactorApi.verifyTotp}. Maps to `POST /auth/two-factor/enable`. */
  enable(params: {
    password: string
    issuer?: string
  }): Promise<{ data: TwoFactorEnableResult | null; error: AuthError | null }>
  /** Turns two-factor off. Maps to `POST /auth/two-factor/disable`. */
  disable(params: { password: string }): Promise<{ data: { status: boolean } | null; error: AuthError | null }>
  /** Re-reads the TOTP provisioning URI. Maps to `POST /auth/two-factor/get-totp-uri`. */
  getTotpUri(params: { password: string }): Promise<{ data: { totpURI: string } | null; error: AuthError | null }>
  /** Verifies a TOTP code, completing enrolment or a 2FA-gated sign-in. Maps to `POST /auth/two-factor/verify-totp`. */
  verifyTotp(params: {
    code: string
    trustDevice?: boolean
  }): Promise<{ data: { session: Session | null }; error: AuthError | null }>
  /** Issues a fresh set of backup codes, invalidating the previous set. Maps to `POST /auth/two-factor/generate-backup-codes`. */
  generateBackupCodes(params: { password: string }): Promise<{ data: { backupCodes: string[] } | null; error: AuthError | null }>
  /**
   * Emails a one-time code to the user, for the emailed-code factor. Needs the backend's
   * `plugins.twoFactor.otp` and email delivery. Maps to `POST /auth/two-factor/send-otp`.
   */
  sendOtp(params?: { trustDevice?: boolean }): Promise<{ data: { status: boolean } | null; error: AuthError | null }>
  /**
   * Verifies an emailed code from {@link TwoFactorApi.sendOtp}, completing a 2FA-gated
   * sign-in (or arming two-factor for a signed-in user). Maps to `POST /auth/two-factor/verify-otp`.
   */
  verifyOtp(params: {
    code: string
    trustDevice?: boolean
  }): Promise<{ data: { session: Session | null }; error: AuthError | null }>
  /** Verifies a backup recovery code, completing a 2FA-gated sign-in. Maps to `POST /auth/two-factor/verify-backup-code`. */
  verifyBackupCode(params: {
    code: string
    trustDevice?: boolean
    disableSession?: boolean
  }): Promise<{ data: { session: Session | null }; error: AuthError | null }>
}

/**
 * A passkey (WebAuthn credential) registered to the signed-in user, as returned
 * by `GET /auth/passkey/list-user-passkeys`. Mirrors the row the BetterAuth
 * `@better-auth/passkey` plugin stores; every field is optional here because the
 * SDK passes the server payload through untouched.
 */
export interface Passkey {
  /** Server row id. */
  id: string
  /** Human-friendly label, if one was given at registration. */
  name?: string
  /** Owning user's id. */
  userId?: string
  /** The authenticator's credential id (base64url). */
  credentialID?: string
  /** The credential public key (base64-encoded COSE key). */
  publicKey?: string
  /** Signature counter last seen from the authenticator. */
  counter?: number
  /** `singleDevice` / `multiDevice`, per the WebAuthn credential-device-type. */
  deviceType?: string
  /** Whether the credential is backed up (synced) across the user's devices. */
  backedUp?: boolean
  /** Comma-separated transports the authenticator advertised (e.g. `internal,hybrid`). */
  transports?: string
  /** Authenticator model identifier, when the authenticator reported one. */
  aaguid?: string
  /** When the passkey was registered (ISO-8601). */
  createdAt?: string
  /** When the passkey row was last updated (ISO-8601). */
  updatedAt?: string
}

/**
 * Options for beginning a passkey registration ceremony
 * ({@link PasskeyApi.register} / {@link PasskeyApi.startRegistration}). Passed
 * through to `GET /auth/passkey/generate-register-options` as query parameters.
 */
export interface PasskeyRegisterOptions {
  /** Optional label stored with the new passkey. */
  name?: string
  /** Constrain the authenticator kind: `platform` (this device) or `cross-platform` (roaming key). */
  authenticatorAttachment?: 'platform' | 'cross-platform'
}

/**
 * Passkey / WebAuthn surface (BetterAuth `@better-auth/passkey` plugin), shared by
 * {@link BackendAuthClient} so the passwordless ceremony is exposed with one
 * contract.
 *
 * BetterAuth-native and passwordless: this is **not** the Supabase `mfa.webauthn`
 * second-factor model. `register`/`signIn` are one-shot helpers that run the
 * browser ceremony (`@simplewebauthn/browser`) between the two server calls; the
 * `start*`/`verify*` pairs are the split for callers that drive
 * `navigator.credentials.*` themselves. `signIn`/`verifyAuthentication` complete a
 * sign-in, so on success the cookie session is re-exchanged for a fresh JWT and
 * `SIGNED_IN` is emitted. Served only when the backend enables `plugins.passkey`;
 * otherwise calls come back as an `error` (unregistered route), not a throw.
 */
export interface PasskeyApi {
  /**
   * One-shot registration: fetches creation options, runs the browser
   * attestation ceremony, then verifies the new credential. Requires a session.
   * `GET /auth/passkey/generate-register-options` → `startRegistration` →
   * `POST /auth/passkey/verify-registration`.
   */
  register(
    options?: PasskeyRegisterOptions
  ): Promise<{ data: Passkey | null; error: AuthError | null }>
  /**
   * Step 1 of registration: fetches WebAuthn creation options to hand to
   * `navigator.credentials.create` (or `startRegistration`). Maps to
   * `GET /auth/passkey/generate-register-options`.
   */
  startRegistration(
    options?: PasskeyRegisterOptions
  ): Promise<{ data: PublicKeyCredentialCreationOptionsJSON | null; error: AuthError | null }>
  /**
   * Step 2 of registration: submits the attestation the authenticator produced.
   * Maps to `POST /auth/passkey/verify-registration`.
   */
  verifyRegistration(
    credential: RegistrationResponseJSON,
    options?: { name?: string }
  ): Promise<{ data: Passkey | null; error: AuthError | null }>
  /**
   * One-shot passwordless sign-in: fetches authentication options, runs the
   * browser assertion ceremony, verifies it, and establishes the session.
   * `GET /auth/passkey/generate-authenticate-options` → `startAuthentication` →
   * `POST /auth/passkey/verify-authentication`.
   */
  signIn(options?: {
    autoFill?: boolean
  }): Promise<{ data: { session: Session | null }; error: AuthError | null }>
  /**
   * Step 1 of sign-in: fetches WebAuthn request options to hand to
   * `navigator.credentials.get` (or `startAuthentication`). Maps to
   * `GET /auth/passkey/generate-authenticate-options`.
   */
  startAuthentication(): Promise<{
    data: PublicKeyCredentialRequestOptionsJSON | null
    error: AuthError | null
  }>
  /**
   * Step 2 of sign-in: submits the assertion, establishing the session on
   * success (`SIGNED_IN` is emitted). Maps to
   * `POST /auth/passkey/verify-authentication`.
   */
  verifyAuthentication(
    credential: AuthenticationResponseJSON
  ): Promise<{ data: { session: Session | null }; error: AuthError | null }>
  /** Lists the signed-in user's passkeys. Maps to `GET /auth/passkey/list-user-passkeys`. */
  list(): Promise<{ data: { passkeys: Passkey[] }; error: AuthError | null }>
  /** Deletes one passkey by its server id. Maps to `POST /auth/passkey/delete-passkey`. */
  delete(id: string): Promise<{ data: { status: boolean } | null; error: AuthError | null }>
  /**
   * Renames one of the signed-in user's passkeys; returns the updated passkey. The name is
   * trimmed and must not be empty. Maps to `POST /auth/passkey/update-passkey`.
   */
  update(id: string, name: string): Promise<{ data: Passkey | null; error: AuthError | null }>
}

export interface Subscription {
  /**
   * A unique identifier for this subscription, set by the client.
   * This is an internal identifier used for managing callbacks and should not be
   * relied upon by application code. Use the unsubscribe() method to remove listeners.
   */
  id: string | symbol
  /**
   * The function to call every time there is an event. eg: (eventName) => {}
   */
  callback: (event: AuthChangeEvent, session: Session | null) => void
  /**
   * Call this to remove the listener.
   */
  unsubscribe: () => void
}

export type AuthenticatorAssuranceLevels = 'aal1' | 'aal2' | (string & {})

export type JwtHeader = {
  alg: 'RS256' | 'ES256' | 'HS256' | (string & {})
  kid: string
  typ: string
}

export type RequiredClaims = {
  iss: string
  sub: string
  aud: string | string[]
  exp: number
  iat: number
  role: string
  aal: AuthenticatorAssuranceLevels
  session_id: string
}

/**
 * JWT Payload containing claims for backend authentication tokens.
 *
 * Required claims (iss, aud, exp, iat, sub, role, aal, session_id) are inherited from RequiredClaims.
 * All other claims are optional as they can be customized via Custom Access Token Hooks.
 */
export interface JwtPayload extends RequiredClaims {
  // Standard optional claims (can be customized via custom access token hooks)
  email?: string
  phone?: string
  is_anonymous?: boolean

  // Optional claims
  jti?: string
  nbf?: number
  app_metadata?: UserAppMetadata
  user_metadata?: UserMetadata
  /**
   * Authentication Method References.
   * Supports both RFC-8176 compliant format (string[]) and detailed format (AMREntry[]).
   * - String format: ['password', 'otp'] - RFC-8176 compliant
   * - Object format: [{ method: 'password', timestamp: 1234567890 }] - includes timestamps
   */
  amr?: AMREntry[] | string[]

  // Special claims (only in anon/service role tokens)
  ref?: string

  // Allow custom claims via custom access token hooks
  [key: string]: any
}

/** A key as served by `GET /auth/jwks`. */
export interface JWK {
  kty: 'RSA' | 'EC' | 'oct' | (string & {})
  key_ops: string[]
  alg?: string
  kid?: string
  [key: string]: any
}
