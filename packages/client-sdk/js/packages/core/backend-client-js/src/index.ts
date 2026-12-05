import BackendClient from './BackendClient'
import { AMPLIFY_BACKEND_PUBLISHABLE_KEY_ENV } from './lib/constants'
import { AMPLIFY_BACKEND_URL_ENV } from './lib/constants'
import { readOptionalEnv } from './lib/helpers'
import { readRequiredEnv } from './lib/helpers'
import type { BackendClientOptions } from './lib/types'
import type { ServiceClientOptions } from './lib/types'

export * from '@aws-amplifygen3/auth-js'
export type {
  User as AuthUser,
  Session as AuthSession,
  AuthMethods,
  AuthMethodProvider,
  PasskeyRelyingParty,
} from '@aws-amplifygen3/auth-js'
export type {
  PostgrestResponse,
  PostgrestSingleResponse,
  PostgrestMaybeSingleResponse,
  PostgrestBuilder,
  PostgrestFilterBuilder,
  PostgrestTransformBuilder,
  PostgrestQueryBuilder,
} from '@aws-amplifygen3/postgrest-js'
export { PostgrestError } from '@aws-amplifygen3/postgrest-js'
export { REQUEST_BLOCKED_ERROR_CODE } from './lib/error-body'
export { THROTTLED_ERROR_CODE } from './lib/error-body'
export { BEARER_REFUSED_ERROR_CODE } from './lib/fetch'
export { default as BackendClient } from './BackendClient'
export type {
  BackendClientOptions,
  ServiceClientOptions,
  AwsCredentialsProvider,
  WebTokenProvider,
  QueryResult,
  QueryData,
  QueryError,
  DatabaseWithoutInternals,
} from './lib/types'
export { BearerTokenError, parseBearerToken } from './lib/bearer'
export type { BearerClaims } from './lib/bearer'

/**
 * Creates a new backend client.
 *
 * The second argument is the branch's publishable key (Amplify injects it as
 * `AMPLIFY_BACKEND_PUBLISHABLE_KEY`, and `aws amplifygen3 local run` prints the local one): a static, no-expiry
 * credential that is safe to
 * embed in frontend code and grants the `anon` role. For `service_role` access
 * (server-side only), call `createClient(backendUrl, { awsCredentialsProvider })` with no key: a
 * SigV4-signed request from the backend's owning account with `amplifygen3:Connect` is
 * `service_role`, and needs no key (the backend ignores any key a signed request carries).
 *
 * SigV4 is the service scheme and a bearer JWT is the end-user scheme: a publishable key uses the
 * bearer scheme (a user JWT as `Authorization: Bearer`). So a publishable key is `anon` until a signed-in BetterAuth
 * session provides a bearer token — one client is `anon` before sign-in and `authenticated` after,
 * with nothing to configure. Against a local `aws amplifygen3 local run` stack, client creation
 * is IDENTICAL: pass the key that command printed; the SDK detects the loopback URL and the local
 * gateway resolves the role (with `awsCredentialsProvider`, the SDK signs with placeholder
 * credentials).
 *
 * @example Creating a client
 * ```ts
 * import { createClient } from '@aws-amplifygen3/backend-client-js'
 *
 * const backend = createClient('https://backend.example.com', '<publishable-key>')
 * const { data, error } = await backend.from('profiles').select('*')
 * ```
 *
 * @example Against a local `aws amplifygen3 local run` stack
 * ```ts
 * import { createClient } from '@aws-amplifygen3/backend-client-js'
 *
 * // Same call shape as deployed: pass the key `local run` printed. The loopback URL makes
 * // this local, so a service client (`awsCredentialsProvider`) signs with placeholder credentials.
 * const backend = createClient('http://localhost:5431', '<key-from-local-run>')
 * ```
 *
 * @example Authenticated user — implicit BetterAuth session
 * ```ts
 * import { createClient } from '@aws-amplifygen3/backend-client-js'
 *
 * // A publishable key uses the bearer scheme. Before sign-in the client is `anon`;
 * // after signing in with `backend.auth`, the SDK pulls the session JWT and sends it as
 * // `Authorization: Bearer` on each request. The token is not verified client-side — the data
 * // plane validates it. No auth option to set.
 * const backend = createClient('https://backend.example.com', '<publishable-key>')
 * await backend.auth.signIn.email({ email, password })
 * const { data } = await backend.from('widgets').select('*')
 * ```
 *
 * @example Authenticated user — explicit token (a JWT your app already holds)
 * ```ts
 * const backend = createClient('https://backend.example.com', '<publishable-key>', {
 *   webTokenProvider: () => getSessionJwt(),
 * })
 * ```
 *
 * @example Service client (`service_role`, server-side only) — no key
 * ```ts
 * import { fromNodeProviderChain } from '@aws-sdk/credential-providers'
 *
 * // Every request is SigV4-signed; the signature alone grants service_role (RLS bypassed).
 * const admin = createClient('https://backend.example.com', {
 *   awsCredentialsProvider: fromNodeProviderChain(),
 * })
 * ```
 */
export function createClient<
  Database = any,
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
>(
  backendUrl: string,
  publishableKey: string,
  options?: BackendClientOptions<SchemaName>
): BackendClient<Database, SchemaNameOrClientOptions, SchemaName>
export function createClient<
  Database = any,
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
>(
  backendUrl: string,
  options: ServiceClientOptions<SchemaName>
): BackendClient<Database, SchemaNameOrClientOptions, SchemaName>
export function createClient(
  backendUrl: string,
  options: ServiceClientOptions<'public'>
): BackendClient
// The last overload is the one `ReturnType<typeof createClient>` reads. Without it that
// type fills `Database` with `unknown`, not its `any` default, and every query and rpc()
// on the resulting client is typed `never`.
export function createClient(
  backendUrl: string,
  publishableKey: string,
  options?: BackendClientOptions<'public'>
): BackendClient
export function createClient(
  backendUrl: string,
  publishableKeyOrOptions: string | ServiceClientOptions<any>,
  options?: BackendClientOptions<any>
): BackendClient {
  // A service client passes its options second; the `!= null` keeps a JavaScript caller's
  // `null` key on the key path, where it throws naming the missing key.
  if (typeof publishableKeyOrOptions !== 'object' || publishableKeyOrOptions == null) {
    return new BackendClient(backendUrl, publishableKeyOrOptions, options)
  }
  if (options !== undefined) {
    throw new Error(
      'createClient(backendUrl, options) takes no third argument: put every option in the second.'
    )
  }
  return new BackendClient(backendUrl, undefined, publishableKeyOrOptions)
}

/**
 * Creates a new backend client from the environment: the base URL from `AMPLIFY_BACKEND_URL` and
 * the branch publishable key from `AMPLIFY_BACKEND_PUBLISHABLE_KEY`, the names Amplify injects for
 * an app with a backend. Otherwise identical to {@link createClient}.
 *
 * For a local backend, `aws amplifygen3 local run` prints the key.
 * Without options it is for end-user requests: anonymous, or a signed-in user's once they sign
 * in. Privileged `service_role` access does not come from the environment; it SigV4-signs, via
 * `awsCredentialsProvider` or `createServerAdmin`. With `awsCredentialsProvider`, the key
 * variable is optional, since a signed request needs no key.
 *
 * For server-side runtimes (Node, SSR, Lambda) that expose `process.env`. Browser bundles do not
 * expose it at runtime, so pass the values to {@link createClient} there instead.
 *
 * @throws If `AMPLIFY_BACKEND_URL` is unset or blank, or `AMPLIFY_BACKEND_PUBLISHABLE_KEY` is
 *   and there is no `awsCredentialsProvider`; the error names the missing variable.
 *
 * @example
 * ```ts
 * import { createClientFromEnv } from '@aws-amplifygen3/backend-client-js'
 *
 * // AMPLIFY_BACKEND_URL=<the backend URL Amplify injects>
 * // AMPLIFY_BACKEND_PUBLISHABLE_KEY=<publishable-key>
 * const backend = createClientFromEnv()
 * const { data, error } = await backend.from('profiles').select('*')
 * ```
 */
export function createClientFromEnv<
  Database = any,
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
>(
  options?: BackendClientOptions<SchemaName>
): BackendClient<Database, SchemaNameOrClientOptions, SchemaName>
// Non-generic last overload, for `ReturnType<typeof createClientFromEnv>`; see createClient.
export function createClientFromEnv(options?: BackendClientOptions<'public'>): BackendClient
export function createClientFromEnv(options?: BackendClientOptions<any>): BackendClient {
  const caller = 'createClientFromEnv()'
  const backendUrl = readRequiredEnv(AMPLIFY_BACKEND_URL_ENV, caller)
  // A signed (service_role) client needs no key, so the key variable is optional for it.
  const publishableKey = options?.awsCredentialsProvider
    ? readOptionalEnv(AMPLIFY_BACKEND_PUBLISHABLE_KEY_ENV)
    : readRequiredEnv(AMPLIFY_BACKEND_PUBLISHABLE_KEY_ENV, caller)
  return new BackendClient(backendUrl, publishableKey, options)
}

// Check for Node.js <= 20 deprecation
function shouldShowDeprecationWarning(): boolean {
  // Skip in browser and Deno environments
  if (typeof window !== 'undefined' || (globalThis as any)['Deno'] !== undefined) {
    return false
  }

  // Skip if process is not available (e.g., Edge Runtime)
  // Use dynamic property access to avoid Next.js Edge Runtime static analysis warnings
  const _process = (globalThis as any)['process']
  if (!_process) {
    return false
  }

  const processVersion = _process['version']
  if (processVersion === undefined || processVersion === null) {
    return false
  }

  const versionMatch = processVersion.match(/^v(\d+)\./)
  if (!versionMatch) {
    return false
  }

  const majorVersion = parseInt(versionMatch[1], 10)
  return majorVersion <= 20
}

if (shouldShowDeprecationWarning()) {
  console.warn(
    `⚠️  Node.js 20 and below are deprecated and will no longer be supported in future versions of @aws-amplifygen3/backend-client-js. ` +
      `Please upgrade to Node.js 22 or later.`
  )
}
