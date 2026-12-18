import type { AdapterContext } from '@aws-amplifygen3/auth-js'
import type { AuthClientApi } from '@aws-amplifygen3/auth-js'
import { BetterAuthAdapter } from '@aws-amplifygen3/auth-js'
import { createAuthClient } from '@aws-amplifygen3/auth-js'
import { defaultStorageKey } from '@aws-amplifygen3/auth-js'
import { signedBaseUrlRefusal } from '@aws-amplifygen3/auth-js'
import { PostgrestClient } from '@aws-amplifygen3/postgrest-js'
import { type PostgrestFilterBuilder } from '@aws-amplifygen3/postgrest-js'
import { type PostgrestQueryBuilder } from '@aws-amplifygen3/postgrest-js'

import { AUTH_PATH } from './lib/constants'
import { DEFAULT_AUTH_OPTIONS } from './lib/constants'
import { DEFAULT_DB_OPTIONS } from './lib/constants'
import { DEFAULT_GLOBAL_OPTIONS } from './lib/constants'
import { REST_PATH } from './lib/constants'
import { withReadableErrors } from './lib/error-body'
import { fetchWithAuth } from './lib/fetch'
import { SigV4Credentials } from './lib/fetch'
import { applySettingDefaults } from './lib/helpers'
import { isLocalMode } from './lib/helpers'
import { resolveCredentials } from './lib/helpers'
import { type ResolvedBackendClientOptions } from './lib/helpers'
import { validateAuthProviders } from './lib/helpers'
import { validateBackendUrl } from './lib/helpers'
import { wrapFetchForNode } from './lib/node-fetch'
import { GetRpcFunctionFilterBuilderByArgs } from './lib/rest/types/common/rpc'
import type { BackendAuthClientOptions } from './lib/types'
import type { BackendClientOptions } from './lib/types'
import type { Fetch } from './lib/types'
import type { GenericSchema } from './lib/types'
import type { UpstreamSchemaName } from './lib/types'

/**
 * Backend client.
 *
 * An isomorphic Javascript client for interacting with Postgres.
 */
export default class BackendClient<
  Database = any,
  // The second type parameter is also used for specifying db_schema, so we
  // support both cases.
  // TODO: Allow setting db_schema from ClientOptions.
  SchemaNameOrClientOptions extends
    | (string & keyof Omit<Database, '__InternalAmplify'>)
    | { PostgrestVersion: string } = 'public' extends keyof Omit<Database, '__InternalAmplify'>
    ? 'public'
    : string & keyof Omit<Database, '__InternalAmplify'>,
  SchemaName extends string & keyof Omit<Database, '__InternalAmplify'> =
    SchemaNameOrClientOptions extends string & keyof Omit<Database, '__InternalAmplify'>
      ? SchemaNameOrClientOptions
      : 'public' extends keyof Omit<Database, '__InternalAmplify'>
        ? 'public'
        : string & keyof Omit<Omit<Database, '__InternalAmplify'>, '__InternalAmplify'>,
  Schema extends Omit<Database, '__InternalAmplify'>[SchemaName] extends GenericSchema
    ? Omit<Database, '__InternalAmplify'>[SchemaName]
    : never = Omit<Database, '__InternalAmplify'>[SchemaName] extends GenericSchema
    ? Omit<Database, '__InternalAmplify'>[SchemaName]
    : never,
  ClientOptions extends { PostgrestVersion: string } = SchemaNameOrClientOptions extends string &
    keyof Omit<Database, '__InternalAmplify'>
    ? // If the version isn't explicitly set, look for it in the __InternalAmplify object to infer the right version
      Database extends { __InternalAmplify: { PostgrestVersion: string } }
      ? Database['__InternalAmplify']
      : // otherwise default to 14, the highest version upstream postgrest-js types recognize
        { PostgrestVersion: '14' }
    : SchemaNameOrClientOptions extends { PostgrestVersion: string }
      ? SchemaNameOrClientOptions
      : never,
> {
  /**
   * Backend auth allows you to create and manage user sessions for access to data that is secured by access policies.
   *
   * The [better-auth](https://www.better-auth.com/)-idiom surface -- `signIn.email`,
   * `signUp.email`, `getSession`, `$store` -- because the backend's auth service **is**
   * BetterAuth. Identical to what `createAuthClient` returns, and built by the same
   * adapter, so the composed client and a standalone one cannot disagree about the
   * session.
   */
  auth: AuthClientApi

  protected authUrl: URL
  protected rest: PostgrestClient<
    Database,
    ClientOptions,
    UpstreamSchemaName<Database, SchemaName>,
    Schema
  >
  protected storageKey: string
  protected fetch?: Fetch
  protected headers: Record<string, string>
  protected settings?: ResolvedBackendClientOptions<SchemaName>

  /**
   * Create a new client for use in the browser.
   *
   * @category Initializing
   *
   * @param backendUrl The backend URL, e.g. `https://<backend-host>`.
   * @param publishableKey The key sent as the `apikey` header on every request. Normally the branch's publishable key (Amplify injects it as `AMPLIFY_BACKEND_PUBLISHABLE_KEY`, and `aws amplifygen3 local run` prints the local one): safe to embed in frontend code: it grants the `anon` role and is subject to row-level security. `authenticated` is a user's bearer JWT (the BetterAuth session, or `webTokenProvider`) alongside the publishable key. `service_role` (RLS bypass) is an AWS SigV4 signature (`awsCredentialsProvider`), which needs no key: pass `undefined` with an `awsCredentialsProvider` (or call `createClient(backendUrl, { awsCredentialsProvider })`). Without one the key is required and its absence throws; a removed secret key passed here throws.
   * @param options Optional configuration for the client:
   * - `db.schema` — You can switch in between schemas. The schema needs to be on the list of exposed schemas in your backend.
   * - `auth.crossTabSync` — Keep this app's tabs in step: a sign-in, sign-out or profile update in one tab makes the others re-read the shared cookie session (no token crosses tabs). Defaults to `true`, browser only. The minted JWT is always held in memory only.
   * - `auth.storageKey` — Names the cross-tab channel. Defaults to one namespaced by the backend host.
   * - `auth.authMode` — `'token'` keeps the session in the client and sends it in a header, so it works when the backend is third-party to the app; `'cookie'` uses the backend's cookie. Unset, a browser uses `'cookie'` for a backend on the page's own host (any port) and `'token'` for one on another host; outside a browser it is `'cookie'`.
   * - `auth.sessionStore` — Where token mode keeps the session: `'cookie'` (default: a first-party cookie on the app's host that `createServerAuth` reads, so server-rendered pages see the session), `'localStorage'`, `'sessionStorage'`, `'memory'`, or a custom store.
   * - `auth.locale` — The language of the backend's auth emails and error messages, as a language tag (`'es'`, `'pt-BR'`). Unset, the backend uses the browser's `Accept-Language`, else English.
   * - `global.fetch` — Custom fetch used as the transport layer (auth headers already set).
   * - `global.headers` — Static headers sent on every request; included in SigV4 signing.
   * - `local` — Force local mode on/off. Defaults to auto-detect (true when `backendUrl` is a
   *   loopback host). In local mode a SigV4-signed (`awsCredentialsProvider`) request is signed
   *   with placeholder credentials, since the local gateway does not verify signatures. Set it
   *   explicitly for a local host that is an alias a synchronous check cannot recognize as loopback.
   *
   * @example Creating a client
   * ```js
   * import { createClient } from '@aws-amplifygen3/backend-client-js'
   *
   * // Create a single client for interacting with your database
   * const backend = createClient('https://backend.example.com', '<publishable-key>')
   * ```
   *
   * @example With a custom domain
   * ```js
   * import { createClient } from '@aws-amplifygen3/backend-client-js'
   *
   * // Use a custom domain as the base URL
   * const backend = createClient('https://my-custom-domain.com', '<publishable-key>')
   * ```
   *
   * @example With additional parameters
   * ```js
   * import { createClient } from '@aws-amplifygen3/backend-client-js'
   *
   * const options = {
   *   db: {
   *     schema: 'public',
   *   },
   *   auth: {
   *     storageKey: 'my-app-auth',
   *   },
   *   global: {
   *     headers: { 'x-my-custom-header': 'my-app-name' },
   *   },
   * }
   * const backend = createClient("https://backend.example.com", "<publishable-key>", options)
   * ```
   *
   * @exampleDescription With custom schemas
   * By default the API server points to the `public` schema, which is the one the backend
   * exposes through PostgREST and where your tables live. Other schemas must be added to
   * your backend's list of exposed schemas before they can be queried through the data API.
   *
   * Note: each client connection can only access a single schema, so the code above can access the `other_schema` schema but cannot access the `public` schema.
   *
   * @example With custom schemas
   * ```js
   * import { createClient } from '@aws-amplifygen3/backend-client-js'
   *
   * const backend = createClient('https://backend.example.com', '<publishable-key>', {
   *   // Provide a custom schema. Defaults to "public".
   *   db: { schema: 'other_schema' }
   * })
   * ```
   *
   * @exampleDescription Custom fetch implementation
   * `@aws-amplifygen3/backend-client-js` uses the runtime's global `fetch` to make HTTP requests,
   * but an alternative `fetch` implementation can be provided as an option.
   * This is useful in environments where the global `fetch` is unavailable or where you want to customize request behavior.
   *
   * @example Custom fetch implementation
   * ```js
   * import { createClient } from '@aws-amplifygen3/backend-client-js'
   *
   * const backend = createClient('https://backend.example.com', '<publishable-key>', {
   *   global: { fetch: fetch.bind(globalThis) }
   * })
   * ```
   *
   * @example With a database query
   * ```ts
   * import { createClient } from '@aws-amplifygen3/backend-client-js'
   *
   * const backend = createClient('https://backend.example.com', '<publishable-key>')
   *
   * const { data } = await backend.from('profiles').select('*')
   * ```
   */
  constructor(
    protected backendUrl: string,
    protected publishableKey: string | undefined,
    options?: BackendClientOptions<SchemaName>
  ) {
    const baseUrl = validateBackendUrl(backendUrl, options?.local)
    if (!publishableKey && !options?.awsCredentialsProvider) {
      throw new Error(
        'publishableKey is required unless `awsCredentialsProvider` is set: a SigV4-signed ' +
          '(service_role) client needs no key, every other client sends the branch publishable key.'
      )
    }

    // Validate provider combinations before reading further options.
    validateAuthProviders(options ?? {})

    this.authUrl = new URL(AUTH_PATH, baseUrl)

    // Namespace the storage key (it names the cross-tab channel) by host so two
    // backends (or two branches, which are addressed as distinct subdomains) in the same
    // browser origin don't hear each other's auth events.
    const storageKey = defaultStorageKey(baseUrl.hostname)
    const DEFAULTS = {
      db: DEFAULT_DB_OPTIONS,
      auth: { ...DEFAULT_AUTH_OPTIONS, storageKey },
      global: DEFAULT_GLOBAL_OPTIONS,
    }

    const settings = applySettingDefaults(options ?? {}, DEFAULTS)
    this.settings = settings

    this.storageKey = settings.auth.storageKey ?? ''
    this.headers = settings.global.headers ?? {}

    // Local-mode detection is by the BACKEND URL, not the key: a loopback host is a local stack
    // (`aws amplifygen3 local run`). An explicit `local` option overrides it (the escape hatch for
    // an aliased local host a synchronous, browser-safe check cannot resolve). In local mode SigV4
    // signs with placeholder credentials (there is no IAM locally) -- see resolveCredentials.
    const localMode = isLocalMode(baseUrl, options?.local)

    // Under Node, default the Origin header and keep a per-client cookie jar so an
    // idiomatic createClient works with no glue (a browser does both itself). One
    // wrapper is shared by the auth and data fetch, so the session cookie set on
    // an /auth/* call is resent when /auth/token is exchanged for a JWT.
    const nodeAwareFetch = wrapFetchForNode(settings.global.fetch, baseUrl.href)

    // Resolve the public option names to a single internal BackendCredentials value. Without an
    // `awsCredentialsProvider` the scheme is bearer, and with no explicit `webTokenProvider` the token comes
    // implicitly from the BetterAuth session via `sessionTokenProvider` (resolved lazily per
    // request, after `this.auth` is initialized below). It returns '' when there is no active
    // session, so the OPTIONAL bearer falls through to `anon` rather than erroring.
    const credentials = resolveCredentials(settings, publishableKey, localMode, {
      sessionTokenProvider: () => this._getSessionTokenOrEmpty(),
      sessionTokenRefused: (token) => this._sessionTokenAfterRefusal(token),
    })
    // A deployed signature covers this host and path, so a base URL with a path can never
    // verify. Refused per signed request, not here: apps build the client at module load, and the
    // unsigned `.auth` surface still works through such a proxy.
    const unsignable =
      credentials instanceof SigV4Credentials && !localMode
        ? signedBaseUrlRefusal(baseUrl, {
            rootPath: '',
            label: 'backendUrl',
          })
        : null

    this.auth = this._initAuthClient(settings.auth ?? {}, this.headers, nodeAwareFetch)

    // The fetch wrapper sends `publishableKey`, when set, as `apikey`; `authenticated` comes from a bearer JWT and
    // `service_role` from SigV4 credentials (placeholder ones against a local backend).
    // It is also the data path's one retry layer, so `db.retry` switches it and PostgrestClient's
    // own retry stays off: left on, each of its attempts would be retried again underneath.
    const authFetch = fetchWithAuth(publishableKey, nodeAwareFetch, credentials, {
      retry: settings.db.retry !== false,
      unsignable,
    })
    this.fetch = authFetch
    this.rest = new PostgrestClient(new URL(REST_PATH, baseUrl).href, {
      headers: this.headers,
      schema: settings.db.schema as UpstreamSchemaName<Database, SchemaName> | undefined,
      fetch: withReadableErrors(this.fetch),
      timeout: settings.db.timeout,
      urlLengthLimit: settings.db.urlLengthLimit,
      retry: false,
    })
  }

  // NOTE: signatures must be kept in sync with PostgrestClient.from
  from<
    TableName extends string & keyof Schema['Tables'],
    Table extends Schema['Tables'][TableName],
  >(relation: TableName): PostgrestQueryBuilder<ClientOptions, Schema, Table, TableName>
  from<ViewName extends string & keyof Schema['Views'], View extends Schema['Views'][ViewName]>(
    relation: ViewName
  ): PostgrestQueryBuilder<ClientOptions, Schema, View, ViewName>
  /**
   * Perform a query on a table or a view.
   *
   * @param relation - The table or view name to query
   */
  from(relation: string): PostgrestQueryBuilder<ClientOptions, Schema, any> {
    return this.rest.from(relation)
  }

  // NOTE: signatures must be kept in sync with PostgrestClient.schema
  /**
   * Select a schema to query or perform an function (rpc) call.
   *
   * The schema needs to be on the list of exposed schemas in your backend.
   *
   * @param schema - The schema to query
   */
  schema<DynamicSchema extends string & keyof Omit<Database, '__InternalAmplify'>>(
    schema: DynamicSchema
  ): PostgrestClient<
    Database,
    ClientOptions,
    UpstreamSchemaName<Database, DynamicSchema>,
    Database[DynamicSchema] extends GenericSchema ? Database[DynamicSchema] : any
  > {
    return this.rest.schema<UpstreamSchemaName<Database, DynamicSchema>>(
      schema as UpstreamSchemaName<Database, DynamicSchema>
    )
  }

  // NOTE: signatures must be kept in sync with PostgrestClient.rpc
  /**
   * Perform a function call.
   *
   * @param fn - The function name to call
   * @param args - The arguments to pass to the function call
   * @param options - Named parameters
   * @param options.head - When set to `true`, `data` will not be returned.
   * Useful if you only need the count.
   * @param options.get - When set to `true`, the function will be called with
   * read-only access mode.
   * @param options.count - Count algorithm to use to count rows returned by the
   * function. Only applicable for [set-returning
   * functions](https://www.postgresql.org/docs/current/functions-srf.html).
   *
   * `"exact"`: Exact but slow count algorithm. Performs a `COUNT(*)` under the
   * hood.
   *
   * `"planned"`: Approximated but fast count algorithm. Uses the Postgres
   * statistics under the hood.
   *
   * `"estimated"`: Uses exact count for low numbers and planned count for high
   * numbers.
   */
  rpc<
    FnName extends string & keyof Schema['Functions'],
    Args extends Schema['Functions'][FnName]['Args'] = never,
    FilterBuilder extends GetRpcFunctionFilterBuilderByArgs<Schema, FnName, Args> =
      GetRpcFunctionFilterBuilderByArgs<Schema, FnName, Args>,
  >(
    fn: FnName,
    args: Args = {} as Args,
    options: {
      head?: boolean
      get?: boolean
      count?: 'exact' | 'planned' | 'estimated'
    } = {
      head: false,
      get: false,
      count: undefined,
    }
  ): PostgrestFilterBuilder<
    ClientOptions,
    Schema,
    FilterBuilder['Row'],
    FilterBuilder['Result'],
    FilterBuilder['RelationName'],
    FilterBuilder['Relationships'],
    'RPC'
  > {
    return this.rest.rpc(fn, args, options) as unknown as PostgrestFilterBuilder<
      ClientOptions,
      Schema,
      FilterBuilder['Row'],
      FilterBuilder['Result'],
      FilterBuilder['RelationName'],
      FilterBuilder['Relationships'],
      'RPC'
    >
  }

  /**
   * The signed-in user's JWT, or `null` when there is no session.
   */
  private async _getSessionToken(): Promise<string | null> {
    const { data, error } = await this.auth.getSession()
    // A lookup that failed is not a signed-out one: {@link _getSessionTokenOrEmpty} decides.
    if (error) throw error
    return data?.session?.access_token ?? null
  }

  /** Whether the last implicit session lookup found a session; see {@link _getSessionTokenOrEmpty}. */
  private _hadSession = false

  /**
   * The bearer token pulled implicitly from the BetterAuth session — the token source for a
   * non-secret key with no explicit `webTokenProvider`. Returns '' when there is no active session,
   * so the OPTIONAL bearer falls through to `anon` (only the `apikey` is sent) rather than
   * erroring: one client is `anon` before sign-in and `authenticated` after.
   *
   * A lookup that fails (the auth server unreachable, blocked by CORS, or answering an error) also
   * means `anon` while this client holds no session, so a public read never depends on `/auth`.
   * Once a session was found the failure is rethrown instead: silently dropping a signed-in user
   * to `anon` would return RLS-filtered results as if they were complete.
   */
  private async _getSessionTokenOrEmpty(): Promise<string> {
    let token: string | null
    try {
      token = await this._getSessionToken()
    } catch (error) {
      if (this._hadSession) throw error
      return ''
    }
    this._hadSession = token != null
    return token ?? ''
  }

  /** The reactive core {@link auth} is built over; see {@link _initAuthClient}. */
  private authCore: AdapterContext['core'] | null = null

  /**
   * The token to send after the backend refused `token`, the implicit session's JWT: a fresh one,
   * or `null` once the session has ended, when `auth.$store` reads signed out and later requests
   * go out as `anon`. Rejects when the session cannot be read; see
   * `ReactiveAuth.sessionAfterRefusal`.
   */
  private async _sessionTokenAfterRefusal(token: string): Promise<string | null> {
    const session = await this.authCore?.sessionAfterRefusal(token)
    return session?.access_token ?? null
  }

  private _initAuthClient(
    { storageKey, crossTabSync, authMode, sessionStore, locale }: BackendAuthClientOptions,
    headers?: Record<string, string>,
    fetch?: Fetch
  ) {
    // The backend's auth server authenticates the *cookie* session, so no Authorization
    // header is sent here: a Bearer would make every /auth call look like a
    // service-token request and defeat cookie-based sign-in. There are no
    // refresh/redirect-flow options (autoRefreshToken, detectSessionInUrl, flowType,
    // lock) because BetterAuth has no analogue - see BackendAuthClient for why there
    // is no refresh grant to schedule.
    //
    // Built through `createAuthClient` rather than assembled here, so the composed
    // client goes through the SAME adapter (and the same reactive core) as a
    // standalone one -- the property that keeps the two from disagreeing about the
    // session.
    return createAuthClient({
      baseURL: this.authUrl.href,
      // The gateway requires the branch publishable key as an apikey HEADER on every
      // /auth/* request; without it BetterAuth calls are refused (401). The apikey is
      // the client credential, so seed it here — a caller's `global.headers.apikey`
      // still wins. A keyless service client sends none (`/auth` calls are not SigV4-signed),
      // so the gateway refuses its key-gated ones; `createServerAdmin` is the signed admin surface.
      headers: { ...(this.publishableKey ? { apikey: this.publishableKey } : {}), ...headers },
      storageKey,
      crossTabSync,
      authMode,
      sessionStore,
      locale,
      fetch,
      // The default adapter, keeping the core it is built over so a data request whose session
      // JWT the backend refused can re-read the session through it (`_sessionTokenAfterRefusal`).
      adapter: (context) => {
        this.authCore = context.core
        return BetterAuthAdapter()(context)
      },
    })
  }
}
