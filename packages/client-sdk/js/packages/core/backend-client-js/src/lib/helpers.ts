// helpers.ts
import { assertSecureTransport } from '@aws-amplifygen3/auth-js'
import { LOCAL_SIGNING_REGION } from '@aws-amplifygen3/auth-js'
import { localPlaceholderCredentialsProvider } from '@aws-amplifygen3/auth-js'

import { parseApiKey } from './apiKey'
import { type BackendCredentials } from './fetch'
import { BearerCredentials } from './fetch'
import { SigV4Credentials } from './fetch'
import { AwsCredentialsProvider } from './types'
import { BackendClientOptions } from './types'
import { RefusedTokenHandler } from './types'
import { WebTokenProvider } from './types'

export function ensureTrailingSlash(url: string): string {
  return url.endsWith('/') ? url : url + '/'
}

/** True in a browser (a global `window` exists), false under Node. */
export const isBrowser = () => typeof window !== 'undefined'

// Local-backend detection is keyed off the URL (a loopback host), not the key value. The
// implementation lives in `@aws-amplifygen3/auth-js` so `createClient` (here) and `createServerAdmin`
// (there) share ONE detector; re-exported so this module's own callers/tests still reach it via
// `./helpers`.
export { isLoopbackHost } from '@aws-amplifygen3/auth-js'
export { isLocalMode } from '@aws-amplifygen3/auth-js'

export type ResolvedBackendClientOptions<SchemaName> = Omit<
  Required<BackendClientOptions<SchemaName>>,
  'webTokenProvider' | 'awsCredentialsProvider' | 'local'
> & {
  // All credential inputs stay optional (at most one is supplied; see validateAuthProviders).
  webTokenProvider?: WebTokenProvider
  awsCredentialsProvider?: AwsCredentialsProvider
}

/**
 * Validates the authentication providers on the client options.
 *
 * `webTokenProvider` and `awsCredentialsProvider` are mutually exclusive — supply at most one.
 * Supplying neither makes the client `anon` until a BetterAuth session provides a bearer token.
 *
 * @throws {Error} when both providers are combined.
 */
export function validateAuthProviders(options: {
  webTokenProvider?: WebTokenProvider
  awsCredentialsProvider?: AwsCredentialsProvider
}): void {
  if (options.awsCredentialsProvider != null && options.webTokenProvider != null) {
    throw new Error(
      '`awsCredentialsProvider` and `webTokenProvider` cannot be used together; supply at most one.'
    )
  }
}

/** The trimmed value of environment variable `name`, or `undefined` when unset, blank, or there
 * is no `process`. */
export function readOptionalEnv(name: string): string | undefined {
  const value = typeof process !== 'undefined' ? process.env[name]?.trim() : undefined
  return value || undefined
}

/**
 * Read a required, non-blank environment variable for `caller`, throwing an error that names the
 * missing variable. Guarded so a browser bundle (no `process`) gets the same clear error rather
 * than a `ReferenceError`.
 */
export function readRequiredEnv(name: string, caller: string): string {
  const value = readOptionalEnv(name)
  if (!value) {
    throw new Error(`${caller} requires the ${name} environment variable to be set.`)
  }
  return value
}

/**
 * Resolve the client's credential options into a single {@link BackendCredentials} value for
 * {@link fetchWithAuth} (or `undefined` for a bare-`apikey` / `anon` request).
 *
 * SigV4 is the SERVICE scheme and a bearer JWT is the END-USER scheme. An explicit
 * `awsCredentialsProvider` is the service credential: the signature makes the caller
 * `service_role`, whatever key rides as `apikey`. Without one, the caller is an end user: a bearer
 * JWT when a token is available, else `anon`. A user JWT is never STS-federated into SigV4.
 *
 * | Key / option | Local? | Resolved credentials |
 * |---|---|---|
 * | `awsCredentialsProvider` | no | {@link SigV4Credentials} — signs as the given provider (`service_role`) |
 * | `awsCredentialsProvider` | yes | {@link SigV4Credentials} — signs with placeholder credentials (`service_role`); the provider is not called |
 * | a secret key (`apikeyType: 'secret'`) | either | throws — secret keys were removed; pass `awsCredentialsProvider` |
 * | any other key | either | {@link BearerCredentials} when a token is available (`webTokenProvider`, else the implicit session), else `undefined` (`anon`) |
 *
 * OPTIONAL bearer: an explicit `webTokenProvider` is REQUIRED (an empty token errors at request
 * time), but the implicit BetterAuth session is OPTIONAL — no active session means `anon`, so one
 * client is `anon` before sign-in and `authenticated` after. Locally the request shape is the same
 * as on a deployed backend; only the signer differs, because a local gateway (no IAM) checks only
 * that a request is signed.
 *
 * @param publishableKey - the configured client key, absent for a SigV4 service client; parsed only to refuse a removed secret key (see `apiKey.ts`).
 * @param ctx - `sessionTokenProvider`, the implicit BetterAuth-session token source; it returns an
 *   empty string when there is no active session, so the optional bearer falls through to `anon`.
 *   `sessionTokenRefused` re-reads that session after the backend refused its token
 *   ({@link BearerCredentials.onRefused}).
 */
export function resolveCredentials(
  settings: Pick<
    ResolvedBackendClientOptions<string>,
    'awsCredentialsProvider' | 'webTokenProvider'
  >,
  publishableKey: string | undefined,
  localMode: boolean,
  ctx: {
    sessionTokenProvider?: WebTokenProvider
    sessionTokenRefused?: RefusedTokenHandler
  } = {}
): BackendCredentials | undefined {
  // Secret keys were removed: service_role is the SigV4 signature, not a key. Refuse one loudly
  // rather than sending it, so a caller learns what replaced it.
  if (publishableKey && parseApiKey(publishableKey)?.apikeyType === 'secret') {
    throw new Error(
      'Secret API keys were removed. Pass the branch publishable key, and for ' +
        'service_role access pass `awsCredentialsProvider`: the SigV4 signature grants it.'
    )
  }

  // SERVICE: SigV4. A LOCAL backend (loopback URL, or `local: true`) has no IAM to verify a
  // signature against, so it signs with placeholder credentials in a fixed region and never calls
  // the provider -- the same code then runs against a local and a deployed backend, and local
  // service code needs no AWS credentials.
  if (settings.awsCredentialsProvider) {
    return localMode
      ? new SigV4Credentials(localPlaceholderCredentialsProvider, LOCAL_SIGNING_REGION)
      : new SigV4Credentials(settings.awsCredentialsProvider)
  }

  // END USER: optional bearer -- authenticated when a token is available, `anon` otherwise. Locally
  // the gateway validates the bearer against the local auth server's JWKS.
  return optionalBearer(
    settings.webTokenProvider,
    ctx.sessionTokenProvider,
    ctx.sessionTokenRefused
  )
}

/**
 * The bearer credential for an end-user request. An EXPLICIT `webTokenProvider` is a REQUIRED bearer
 * (an empty token errors at request time). The IMPLICIT BetterAuth `sessionTokenProvider` is an
 * OPTIONAL bearer -- no active session means the request is `anon` -- which is what lets one client
 * be `anon` before sign-in and `authenticated` after; `sessionTokenRefused` is its
 * {@link BearerCredentials.onRefused}. With neither source the request is `anon` (bare `apikey`).
 */
function optionalBearer(
  webTokenProvider: WebTokenProvider | undefined,
  sessionTokenProvider: WebTokenProvider | undefined,
  sessionTokenRefused: RefusedTokenHandler | undefined
): BearerCredentials | undefined {
  if (webTokenProvider) return new BearerCredentials(webTokenProvider, false)
  if (sessionTokenProvider) {
    return new BearerCredentials(sessionTokenProvider, true, sessionTokenRefused)
  }
  return undefined
}

export function applySettingDefaults<
  Database = any,
  SchemaName extends string & keyof Database = 'public' extends keyof Database
    ? 'public'
    : string & keyof Database,
>(
  options: BackendClientOptions<SchemaName>,
  defaults: BackendClientOptions<any>
): ResolvedBackendClientOptions<SchemaName> {
  const { db: dbOptions, auth: authOptions, global: globalOptions } = options
  const {
    db: DEFAULT_DB_OPTIONS,
    auth: DEFAULT_AUTH_OPTIONS,
    global: DEFAULT_GLOBAL_OPTIONS,
  } = defaults

  const result: ResolvedBackendClientOptions<SchemaName> = {
    db: {
      ...DEFAULT_DB_OPTIONS,
      ...dbOptions,
    },
    auth: {
      ...DEFAULT_AUTH_OPTIONS,
      ...authOptions,
    },
    global: {
      ...DEFAULT_GLOBAL_OPTIONS,
      ...globalOptions,
      headers: {
        ...(DEFAULT_GLOBAL_OPTIONS?.headers ?? {}),
        ...(globalOptions?.headers ?? {}),
      },
    },
  }

  // Auth providers are mutually exclusive (see validateAuthProviders); pass
  // through whichever one the caller supplied.
  if (options.webTokenProvider) {
    result.webTokenProvider = options.webTokenProvider
  }
  if (options.awsCredentialsProvider) {
    result.awsCredentialsProvider = options.awsCredentialsProvider
  }

  return result
}

/**
 * Validates a backend URL.
 *
 * @param {string} backendUrl - The backend URL string. (Named for the
 *   `BackendClient` constructor parameter it validates.)
 * @param {boolean} [local] - The `local` client option; `true` permits plaintext `http:` to a
 *   non-loopback (aliased local) host.
 * @returns {URL} - The validated base URL.
 * @throws {Error}
 */
export function validateBackendUrl(backendUrl: string, local?: boolean): URL {
  const trimmedUrl = backendUrl?.trim()

  if (!trimmedUrl) {
    throw new Error(
      'backendUrl is required. If you pass AMPLIFY_BACKEND_URL, it is empty: run the app with ' +
        '"aws amplifygen3 local run", or deploy it with "aws amplifygen3 deploy".'
    )
  }

  if (!trimmedUrl.match(/^https?:\/\//i)) {
    throw new Error('Invalid backendUrl: Must be a valid HTTP or HTTPS URL.')
  }

  let url: URL
  try {
    url = new URL(ensureTrailingSlash(trimmedUrl))
  } catch {
    throw Error('Invalid backendUrl: Provided URL is malformed.')
  }
  assertSecureTransport(
    url,
    'backendUrl',
    local === true,
    'For an aliased local backend, pass `local: true`.'
  )
  return url
}
