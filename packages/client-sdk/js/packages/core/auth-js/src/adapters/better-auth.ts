import type { AuthClientApi } from '../client/types'
import type { FetchOptions } from '../client/types'
import { BETTER_AUTH_ADMIN_ALIASES } from '../lib/admin-methods'
import { SERVER_ADMIN_METHODS } from '../lib/admin-methods'
import { type BetterAuthResult } from '../lib/better-auth-client'
import { normalizeRevivedDates } from '../lib/better-auth-client'
import { unwrap } from '../lib/better-auth-client'
import { AuthError } from '../lib/errors'
import { trimTrailingSlashes } from '../lib/helpers'
import { gatedGroup } from '../lib/plugin-gate'
import type { AdapterContext } from './types'
import type { AuthAdapter } from './types'

/**
 * The better-auth idiom -- this SDK's DEFAULT auth surface, and the one adapter that
 * is actually implemented.
 *
 * The backend's auth server IS better-auth, so this adapter is a thin naming layer over
 * the upstream client rather than a translation: `signIn.email`, `signUp.email`,
 * `getSession`, `signOut`, `$fetch`, `$store` are upstream's own call shapes (but
 * `getSession` resolves to this SDK's `{ data: { session } }`, not upstream's
 * `data.user`; see {@link AuthClientApi.getSession}). That
 * is precisely why it is cheap to maintain, and why it is the only idiom this SDK
 * implements -- an adapter for a DIFFERENT protocol would have to hand-map that
 * protocol's conventions onto BetterAuth's, which is a standing maintenance
 * obligation rather than a one-time mapping.
 *
 * Surfaces whose better-auth plugin the backend does not enable are **present and
 * throw** {@link AuthPluginNotEnabledError} naming the plugin, so a caller gets an
 * actionable error instead of `undefined is not a function`.
 */
export function BetterAuthAdapter(): AuthAdapter<AuthClientApi> {
  return (context: AdapterContext) => buildBetterAuthApi(context)
}

/** The languages the hosted sign-in pages serve; the page refuses any other `lang`. */
const HOSTED_UI_LANGUAGES: readonly string[] = ['en', 'es', 'zh']

/**
 * The hosted sign-in UI URL for this client's backend: `<auth url>/ui/<page>` with the
 * publishable key, the optional `lang` and `redirect_uri` as query params (a redirect cannot
 * carry the `apikey` header, so the Router reads the key from the query on this one route).
 */
function hostedSignInUrl(
  context: AdapterContext,
  params: { redirectUri: string; page?: 'sign-in' | 'sign-up'; lang?: 'en' | 'es' | 'zh' }
): string {
  const apikey = Object.entries(context.headers).find(([name]) => name.toLowerCase() === 'apikey')?.[1]
  if (!apikey) {
    throw new AuthError(
      'hostedSignInUrl needs the publishable key: create the client with createClient(url, publishableKey).'
    )
  }
  let redirect: URL
  try {
    redirect = new URL(params.redirectUri)
  } catch {
    throw new AuthError('hostedSignInUrl needs an absolute redirectUri, e.g. https://app.example.com/.')
  }
  // A plain-JavaScript caller can pass any string; refuse here what the page would refuse.
  if (params.lang !== undefined && !HOSTED_UI_LANGUAGES.includes(params.lang)) {
    throw new AuthError(`hostedSignInUrl lang must be one of ${HOSTED_UI_LANGUAGES.join(', ')}; got ${JSON.stringify(params.lang)}.`)
  }
  const url = new URL(`${trimTrailingSlashes(context.url)}/ui/${params.page ?? 'sign-in'}`)
  url.searchParams.set('key', apikey)
  if (params.lang !== undefined) url.searchParams.set('lang', params.lang)
  // In token mode the page returns to the origin's root with a code, bound to this client's PKCE
  // challenge, and the client goes on to the rest of the redirect from there.
  url.searchParams.set('redirect_uri', context.core.client._hostedRedirectURI(redirect.href))
  return url.href
}

/** Assembles the better-auth-idiom surface over the shared core and upstream client. */
function buildBetterAuthApi(context: AdapterContext): AuthClientApi {
  const core = context.core
  const upstream = context.betterAuth
const api: AuthClientApi = {
  signIn: {
    email: (params) => core.signInEmail(params),
    // Built-in `socialProviders` (google/github/…) in better-auth's call shape. The server
    // registers generic-OAuth providers as first-class social providers too, so `social` and
    // `oauth2` are the same `POST /sign-in/social`, keyed `provider` vs `providerId`. Both
    // return the provider authorization URL to redirect to; the auth server owns the callback.
    social: (params) =>
      core.client.signInWithOAuth({ provider: params.provider, callbackURL: params.callbackURL }),
    oauth2: (params) =>
      core.client.signInWithOAuth({ provider: params.providerId, callbackURL: params.callbackURL }),
    passkey: (params) => core.client.passkey.signIn(params),
    magicLink: (params) => core.client.signInWithMagicLink(params),
    emailOtp: (params) => core.client.verifyOtp({ email: params.email, token: params.otp }),
  },
  signUp: {
    email: (params) => core.signUpEmail(params),
  },
  signOut: () => core.signOut(),
  getSession: () => core.getSession(),
  getRedirectResult: () => core.client.getRedirectResult(),
  refetch: () => core.refetch(),
  // First-person account management: delegate to the shared underlying client
  // (the same instance the reactive store wraps), so the idiom surface stays a
  // thin adapter rather than a second implementation.
  changePassword: (params) => core.client.changePassword(params),
  updateUser: (params) => core.client.updateUser(params),
  listSessions: () => core.client.listSessions(),
  // Account linking. list + unlink are BetterAuth base account endpoints; linkAccount is the
  // OAuth-redirect half (generic-oauth /link-social) — returns a URL the browser follows.
  listAccounts: () => core.client.identities.list(),
  linkAccount: (params) => core.client.identities.link(params),
  unlinkAccount: (params) => core.client.identities.unlink(params),
  // A bare mint, like better-auth's `token()`: no session save and no TOKEN_REFRESHED, so a
  // caller that mints per request does not re-notify every auth-state listener.
  token: async () => {
    try {
      const body = unwrap(
        (await upstream.$fetch('/token', { method: 'GET' })) as BetterAuthResult<{ token?: string }>
      )
      return { data: body?.token ? { token: body.token } : null, error: null }
    } catch (error) {
      if (error instanceof AuthError) return { data: null, error }
      throw error
    }
  },
  jwks: () => core.client.getJwks(),
  revokeSession: (params) => core.client.revokeSession(params),
  revokeOtherSessions: () => core.client.revokeOtherSessions(),
  revokeSessions: () => core.client.revokeSessions(),
  hostedSignInUrl: (params) => hostedSignInUrl(context, params),
  getMethods: () => core.client.getMethods(),
  // Mail-dependent flows: same delegation, over the BetterAuth routes the server
  // serves when the email bridge is configured.
  requestPasswordReset: (params) =>
    core.client.resetPasswordForEmail(params.email, { redirectTo: params.redirectTo }),
  resetPassword: (params) => core.client.resetPassword(params),
  resendVerificationEmail: (params) =>
    core.client.resendVerificationEmail(params.email, { callbackURL: params.callbackURL }),
  changeEmail: (params) => core.client.changeEmail(params),
  // Send-side of passwordless OTP; verify + sign in is signIn.emailOtp above.
  emailOtp: {
    sendVerificationOtp: (params) => core.client.signInWithOtp({ email: params.email }),
  },
  // Date-normalized on the same terms as BackendAuthClient._request: the two are
  // documented to have identical semantics, and upstream revives ISO-8601 strings
  // into Dates, so an un-normalized passthrough would hand back Dates on fields
  // the public types declare as strings.
  $fetch: async (path: string, opts: FetchOptions = {}) => {
    const method = opts.method ?? 'GET'
    return normalizeRevivedDates(
      unwrap(
        (await upstream.$fetch(path, {
          method,
          ...(opts.headers ? { headers: opts.headers } : {}),
          ...(method === 'POST' ? { body: opts.body ?? {} } : {}),
        })) as BetterAuthResult
      )
    )
  },
  $store: core.getStore(),
  // Two-factor delegates to the shared underlying client. verifyTotp /
  // verifyBackupCode establish a session, and the client fires SIGNED_IN, which
  // the reactive bridge writes into the store — so no extra wiring is needed.
  twoFactor: {
    enable: (params) => core.client.twoFactor.enable(params),
    disable: (params) => core.client.twoFactor.disable(params),
    getTotpUri: (params) => core.client.twoFactor.getTotpUri(params),
    verifyTotp: (params) => core.client.twoFactor.verifyTotp(params),
    generateBackupCodes: (params) => core.client.twoFactor.generateBackupCodes(params),
    sendOtp: (params) => core.client.twoFactor.sendOtp(params),
    verifyOtp: (params) => core.client.twoFactor.verifyOtp(params),
    verifyBackupCode: (params) => core.client.twoFactor.verifyBackupCode(params),
  },
  organization: gatedGroup('organization', 'organization', [
    'create',
    'update',
    'delete',
    'list',
    'setActive',
    'inviteMember',
  ]),
  // Server-only: every createServerAdmin method, plus better-auth's own names for them.
  admin: gatedGroup('admin', 'admin', [...SERVER_ADMIN_METHODS, ...BETTER_AUTH_ADMIN_ALIASES]),
  // Passkey (WebAuthn, passwordless) delegates to the shared underlying client,
  // exposing better-auth's client idiom names over this SDK's methods. signIn is on
  // signIn.passkey above; addPasskey establishes a session-scoped credential, so
  // no extra reactive wiring is needed here.
  passkey: {
    addPasskey: (options) => core.client.passkey.register(options),
    listUserPasskeys: () => core.client.passkey.list(),
    deletePasskey: (params) => core.client.passkey.delete(params.id),
    updatePasskey: (params) => core.client.passkey.update(params.id, params.name),
  },
}
  return api
}
