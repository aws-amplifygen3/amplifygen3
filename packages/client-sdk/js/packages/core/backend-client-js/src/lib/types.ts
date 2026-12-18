import type { AwsCredentialsProvider } from '@aws-amplifygen3/auth-js'
import { BackendAuthClientOptions } from '@aws-amplifygen3/auth-js'
import { PostgrestError } from '@aws-amplifygen3/postgrest-js'

import type { GenericFunction } from './rest/types/common/common'
import type { GenericNonUpdatableView } from './rest/types/common/common'
import type { GenericRelationship } from './rest/types/common/common'
import type { GenericSchema } from './rest/types/common/common'
import type { GenericTable } from './rest/types/common/common'
import type { GenericUpdatableView } from './rest/types/common/common'
import type { GenericView } from './rest/types/common/common'
export type {
  GenericSchema,
  GenericRelationship,
  GenericTable,
  GenericUpdatableView,
  GenericNonUpdatableView,
  GenericView,
  GenericFunction,
}

export type { BackendAuthClientOptions }

export type Fetch = typeof fetch

/**
 * Supplies a JSON Web Token (JWT) used to authenticate requests to the backend.
 *
 * A parameterless function returning the token, either synchronously or as a
 * promise. Provide this when your application already holds a JWT minted by a
 * web/browser identity provider.
 */
export type WebTokenProvider = () => string | Promise<string>

/**
 * Resolves the token to send after the backend refused `token` as a credential, or `null` when
 * there is none.
 */
export type RefusedTokenHandler = (token: string) => Promise<string | null>

/**
 * An AWS SDK credential provider — a parameterless function resolving to a set of
 * AWS credentials, as `@aws-sdk/credential-providers`' factories
 * (`fromNodeProviderChain()`, `fromEnv()`, ...) return. Owned by `@aws-amplifygen3/auth-js`
 * (which holds the shared SigV4 signer); imported at the top for use below and
 * re-exported here for back-compat.
 */
export type { AwsCredentialsProvider }

export type BackendClientOptions<SchemaName> = {
  /**
   * The Postgres schema which your tables belong to. Must be on the list of exposed schemas in your backend. Defaults to `public` — the schema the backend exposes through PostgREST (`PGRST_DB_SCHEMAS=public`) and where customer tables live; the backend's internal schema is not exposed.
   */
  db?: {
    schema?: SchemaName
    /**
     * Optional timeout in milliseconds for PostgREST requests.
     * When set, requests will automatically abort after this duration to prevent indefinite hangs.
     *
     * @example With timeout
     * ```ts
     * const backend = createClient(url, key, {
     *   db: { timeout: 30000 } // 30 second timeout
     * })
     * ```
     */
    timeout?: number
    /**
     * Maximum URL length in characters before warnings/errors are triggered.
     * Defaults to 8000 characters. Used to provide helpful hints when URLs
     * exceed server limits.
     *
     * @example With custom URL length limit
     * ```ts
     * const backend = createClient(url, key, {
     *   db: { urlLengthLimit: 10000 } // Custom limit
     * })
     * ```
     */
    urlLengthLimit?: number
    /**
     * Enable or disable automatic retries of transient data-API failures. Defaults to `true`.
     *
     * A 429 is retried for any method. A 502/503/504 or a network error is retried only for a
     * GET/HEAD, since a write may already have been applied, unless it is a 503 or 504 carrying
     * `Retry-After` (the gateway's marker that the request did not run). A header on a 502
     * does not authorize a write retry. An aborted request
     * is never retried.
     */
    retry?: boolean
  }

  /**
   * Options passed to the auth client.
   *
   * These are the only two the composed client honours — see
   * `BackendClient#_initAuthClient`, which destructures exactly these and constructs
   * `BackendAuthClient` from them.
   *
   * supabase-js auth options with no BetterAuth analogue are absent rather than
   * silently ignored: `autoRefreshToken`
   * and `lock`/`lockAcquireTimeout` (BetterAuth issues no refresh token, so there is
   * no refresh to schedule or serialize), `detectSessionInUrl` and `flowType` (no
   * redirect-based or PKCE flow), `persistSession` and `storage` (the session is the durable
   * credential and the JWT is re-minted from it on demand, so it is held in memory only; see
   * `sessionStore` for where token mode keeps the session),
   * and `userStorage`, `debug`, `throwOnError`,
   * `experimental`, and `skipAutoInitialize` (no counterpart on `BackendAuthClient`).
   */
  auth?: {
    /**
     * Names the cross-tab channel (see `crossTabSync`). Defaults to one namespaced by the
     * backend host. The minted JWT is held in memory only; nothing is written to storage.
     */
    storageKey?: string
    /**
     * Keep this app's tabs in step over a `BroadcastChannel`: a sign-in, sign-out or profile
     * update in one tab updates the others (they re-read the shared cookie session; no token is
     * sent). Defaults to `true`, browser only.
     */
    crossTabSync?: boolean
    /**
     * How the session travels: `'token'` keeps it in the client and sends it in a header, so it
     * works when the backend is on another site than the app; `'cookie'` uses the backend's
     * cookie. Unset, a browser uses `'cookie'` for a backend on the page's own host (any port) and
     * `'token'` for one on another host; outside a browser it is `'cookie'`. See
     * `BackendAuthClientOptions`.
     */
    authMode?: BackendAuthClientOptions['authMode']
    /** Where token mode keeps the session; `'cookie'` by default, which the app's server reads. */
    sessionStore?: BackendAuthClientOptions['sessionStore']
    /**
     * The language of the backend's auth emails and error messages, as a language tag (`'es'`,
     * `'pt-BR'`). Unset, the backend uses the browser's `Accept-Language`, else English. See
     * `BackendAuthClientOptions`.
     */
    locale?: BackendAuthClientOptions['locale']
  }
  global?: {
    /**
     * A custom `fetch` implementation used as the underlying HTTP transport.
     *
     * `fetchWithAuth` sets all auth headers (`apikey`, and on the SigV4 path the
     * `Authorization` signature) **before** calling this function, so it receives a
     * fully-decorated request. Use it like Express middleware to log, add headers,
     * retry, or instrument — without re-implementing auth. Call `globalThis.fetch`
     * (the platform's native fetch) to make the actual HTTP call:
     *
     * ```ts
     * const backend = createClient(url, key, {
     *   global: {
     *     fetch: async (input, init) => {
     *       // auth headers are already set in init.headers
     *       const res = await globalThis.fetch(input, init)
     *       // The backend assigns each request an id (it ignores one the client sends);
     *       // its access logs are searchable by it.
     *       console.log(res.status, input.toString(), res.headers.get('x-request-id'))
     *       return res
     *     },
     *   },
     * })
     * ```
     */
    fetch?: Fetch
    /**
     * Optional static headers sent on every request.
     *
     * These headers are merged into the request by the PostgREST / auth
     * clients before `fetchWithAuth` is invoked, so they are part of the signed
     * header set on SigV4 requests.
     */
    headers?: Record<string, string>
  }
  /**
   * Supplies a user's JSON Web Token (JWT) explicitly — use it when your app already holds a
   * user token (an external IdP, or a server/SSR context where the BetterAuth session cookie is
   * not ambient). A parameterless function returning the token (see {@link WebTokenProvider}).
   *
   * The JWT is sent verbatim as `Authorization: Bearer <token>` (the data plane validates it);
   * it is never federated into SigV4.
   *
   * Optional: the token otherwise comes implicitly from the BetterAuth session (so a signed-in
   * `backend.auth` client needs no token wiring). Mutually exclusive with
   * {@link BackendClientOptions.awsCredentialsProvider}.
   */
  webTokenProvider?: WebTokenProvider
  /**
   * Supplies AWS credentials used to authenticate requests to the backend via SigV4. A SigV4
   * caller is `service_role` (row-level security bypassed), so use this only server-side.
   *
   * Accepts an AWS SDK credential provider (see {@link AwsCredentialsProvider}) —
   * for example the value returned by `fromNodeProviderChain()` / `fromEnv()`
   * from `@aws-sdk/credential-providers`.
   *
   * Against a LOCAL backend the request is signed with fixed placeholder credentials instead
   * and this provider is never called: a local gateway checks only that a request is signed, so
   * the same code runs locally with no AWS credentials.
   *
   * A signature covers the host and path it is sent to, so against a deployed backend the
   * `backendUrl` must be the backend's own endpoint with no path. With a path each data request fails without being sent,
   * naming the cause; construction and the unsigned `.auth` calls are unaffected.
   *
   * Optional and mutually exclusive with
   * {@link BackendClientOptions.webTokenProvider}: supply at most one. The client
   * throws at construction if both are set.
   */
  awsCredentialsProvider?: AwsCredentialsProvider
  /**
   * Force local mode on or off.
   *
   * A LOCAL backend is an `aws amplifygen3 local run` stack: it has no IAM, so with
   * an `awsCredentialsProvider` the SDK signs with placeholder credentials (`service_role`); a
   * signed-in session, or a `webTokenProvider`, makes the user `authenticated` via a Bearer JWT;
   * otherwise the request is `anon`. Client creation is otherwise IDENTICAL to the deployed case.
   *
   * Defaults to AUTO-DETECT: `true` when `backendUrl` is a loopback host (`localhost`,
   * `*.localhost`, `127.0.0.0/8`, `::1`, `0.0.0.0`), else `false`. Detection is a synchronous,
   * isomorphic check (no DNS), so it does not recognize a custom alias that merely RESOLVES to
   * loopback — set this to `true` for such a host (or `false` to force remote mode).
   *
   * Plaintext `http://` is accepted only for a loopback host or with `local: true`; any other
   * `http://` `backendUrl` throws, since every request carries the key and any session bearer.
   */
  local?: boolean
}

/**
 * Options for a service client: `createClient(backendUrl, options)` with no publishable key. The
 * SigV4 signature from {@link BackendClientOptions.awsCredentialsProvider} grants `service_role`
 * on its own, so the provider is required and no `apikey` is sent.
 */
export type ServiceClientOptions<SchemaName> = Omit<
  BackendClientOptions<SchemaName>,
  'awsCredentialsProvider' | 'webTokenProvider'
> & {
  awsCredentialsProvider: AwsCredentialsProvider
  webTokenProvider?: never
}

/**
 * Helper types for query results.
 */
export type QueryResult<T> = T extends PromiseLike<infer U> ? U : never
export type QueryData<T> = T extends PromiseLike<{ data: infer U }> ? Exclude<U, null> : never
export type QueryError = PostgrestError

declare module '@aws-amplifygen3/postgrest-js' {
  interface PostgrestError {
    /**
     * The backend's `x-request-id` for the request that failed, when the response carried one.
     * Give it to the backend's access logs to find the request. Undefined for an error raised
     * before a response arrived (a network failure, `status: 0`), and on the error
     * `throwOnError()` throws, which keeps only `message`, `details`, `hint` and `code`.
     */
    requestId?: string
  }
}

/**
 * Strips the internal `__InternalAmplify` metadata key from Database types.
 * Useful for libraries defining generic constraints on Database types.
 *
 * @example Stripping internal metadata
 * ```typescript
 * type CleanDB = DatabaseWithoutInternals<Database>
 * ```
 */
export type DatabaseWithoutInternals<DB> = Omit<DB, '__InternalAmplify'>

/**
 * A schema name in the form the upstream `@supabase/postgrest-js` client constrains it to, which
 * excludes upstream's own metadata key. For a generic `DB`, TypeScript cannot prove a key without
 * `__InternalAmplify` also satisfies that constraint, so this intersects the two. For a concrete
 * `DB` it is just `SchemaName`.
 */
export type UpstreamSchemaName<DB, SchemaName extends string> = SchemaName &
  keyof Omit<DB, '__InternalSupabase'>
