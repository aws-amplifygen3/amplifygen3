import { BetterAuthAdapter } from '../adapters/better-auth'
import { ReactiveAuth } from '../core/reactive-auth'
import { resolveAuthHeaders } from '../lib/better-auth-client'
import type { AuthClientApi } from './types'
import type { ClientOptions } from './types'

/**
 * Creates a [better-auth](https://better-auth.com)-idiom auth client backed by
 * this SDK's cookie→JWT transport.
 *
 * This is the better-auth-shaped surface over the same {@link ReactiveAuth} core
 * that the React `useSession` hook uses, so the two stay consistent. Call shapes (`signIn.email`, `signUp.email`, `signOut`,
 * `getSession`, `$fetch`, `$store`) match better-auth's client, and the
 * `{ data, error }` result convention aligns with both better-auth and this SDK's
 * existing `BackendAuthClient`. One result differs: `getSession()` returns this SDK's
 * `{ data: { session } }` (user at `data.session.user`, `data` never `null`), not
 * better-auth's `data.user` / `data: null` -- see {@link AuthClientApi.getSession}.
 *
 * Surfaces whose better-auth plugin is not enabled on the backend (organization,
 * admin) are **present and throw** {@link AuthPluginNotEnabledError} naming the
 * plugin — the same discoverable pattern {@link BackendAuthClient} uses — rather
 * than being absent, so `authClient.organization.create(...)` fails with an
 * actionable error instead of `undefined is not a function`.
 *
 * Every auth client this SDK exposes is an **adapter** over one neutral core; the
 * default is {@link BetterAuthAdapter}, which is currently the only one implemented.
 *
 * A single signature rather than overloads, so an adapter's API type survives even
 * when the options are built as a variable instead of an inline literal.
 * `TAdapterApi` defaults to `never`, which is what distinguishes the two cases:
 * with no adapter there is nothing to infer from, so it stays `never` and the
 * declared surface is {@link AuthClientApi}; with one it infers the adapter's API
 * and that becomes the return type. Overloads could not do this -- the adapter
 * overload had to make `adapter` required to win resolution, which an options
 * variable (where `adapter` is optional) then failed to satisfy, silently falling
 * through to the default surface and mis-typing the result.
 *
 * One consequence worth knowing: options typed as a bare `ClientOptions` (i.e.
 * `ClientOptions<unknown>`) carrying an adapter yield `unknown`, not the adapter's
 * API. That is deliberate -- it forces an annotation rather than handing back a
 * confidently wrong type. Type the variable `ClientOptions<TheAdapterApi>` to get
 * the precise surface, or pass `<never>` to ask for the default explicitly.
 *
 * @example
 * ```ts
 * import { createAuthClient } from '@aws-amplifygen3/auth-js/client'
 *
 * const authClient = createAuthClient({ baseURL: 'https://<backend>/auth' })
 * const { data, error } = await authClient.signIn.email({ email, password })
 * ```
 *
 * @param options See {@link ClientOptions}. `baseURL` (better-auth spelling) or
 * `url` sets the auth base.
 */
export function createAuthClient<TAdapterApi = never>(
  options?: ClientOptions<TAdapterApi>
): [TAdapterApi] extends [never] ? AuthClientApi : TAdapterApi
export function createAuthClient(options: ClientOptions = {}): unknown {
  const baseURL = options.baseURL ?? options.url
  if (!baseURL) {
    throw new Error('createAuthClient requires a baseURL (or url).')
  }

  const core = new ReactiveAuth({
    url: baseURL,
    fetch: options.fetch,
    headers: options.headers,
    fetchOnInit: options.fetchOnInit,
    storageKey: options.storageKey,
    crossTabSync: options.crossTabSync,
    authMode: options.authMode,
    sessionStore: options.sessionStore,
    locale: options.locale,
  })

  // Every surface is built by an adapter over the SAME core and upstream client, so
  // two adapters on one backend cannot disagree about the session. The default is
  // the better-auth idiom because the backend's auth server IS better-auth.
  const adapter = options.adapter ?? BetterAuthAdapter()
  return adapter({
    url: baseURL.replace(/\/$/, ''),
    betterAuth: core.client._betterAuthClient,
    core,
    headers: resolveAuthHeaders(options.headers),
    ...(options.fetch ? { fetch: options.fetch } : {}),
  })
}

export default createAuthClient
