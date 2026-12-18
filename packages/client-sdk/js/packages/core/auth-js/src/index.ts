import BackendAuthClient from './BackendAuthClient'

export { BackendAuthClient }
export * from './lib/types'
export type { SessionStorageChoice, StorageLike } from './lib/token-mode'
// Idiom adapters. Every auth client here is built by one; BetterAuthAdapter is the
// default and the only implemented idiom. Safe to export as a value from the root:
// it adds no dependency beyond better-auth, which the client already loads.
export { BetterAuthAdapter } from './adapters'
export type { AuthAdapter, AdapterContext } from './adapters'
// The better-auth-idiom factory, on the same terms as the adapter above: same module,
// same dependencies, no React. Re-exported from the root because `@aws-amplifygen3/backend-client-js`
// builds its `backend.auth` with it, and a consumer compiling with classic `Node`
// moduleResolution cannot reach the `./client` subpath (it does not read `exports`
// maps). `@aws-amplifygen3/auth-js/client` remains the canonical entry point.
export { createAuthClient } from './client/createAuthClient'
export type { AuthClientApi, ClientOptions, ClientResult } from './client/types'
export * from './lib/errors'
// The header the `locale` option sets, for server code that calls the auth API directly.
export { LOCALE_HEADER } from './lib/locale'
// Intentionally public so backend-client-js can reuse this parser through the package entry point.
// Parses retry hints for auth error metadata and plain-fetch data retries.
// SigV4 requests use Smithy's own hint parser and retry strategy.
export { parseRetryAfter } from './lib/better-auth-client'
// The shared signed data-plane transport + its pluggable auth schemes, re-exported by
// @aws-amplifygen3/backend-client-js's lib/sigv4 so both packages send service_role requests through one
// implementation (no circular dep). The transport signs + retries via the @smithy stack; the
// auth scheme decides HOW the caller credential is applied (SigV4 today; bearer is a drop-in).
export { sendSigned, isTransientRetryable, isRetryableSendError } from './lib/signed-transport'
export type { SendSignedOptions, SendSignedResult } from './lib/signed-transport'
export { sigV4Scheme } from './lib/request-auth'
export type { BackendAuthScheme, RequestAuthApplier, SignableRequest } from './lib/request-auth'
export { queryFromRawSearch, methodOf, isRequest, resolveSignableBody } from './lib/sigv4'
// The base64url -> UTF-8 decoder, re-used by @aws-amplifygen3/backend-client-js's bearer-token and API-key
// parsers so every JWT segment the SDK reads is decoded (and alphabet-checked) the same way.
export { stringFromBase64URL } from './lib/base64url'
// The local-backend signer (placeholder credentials + a fixed region), shared so
// `createClient` and `createServerAdmin` sign local service_role requests identically.
export { LOCAL_SIGNING_REGION, localPlaceholderCredentialsProvider } from './lib/aws-credentials'
// The shared loopback/local-backend detector, re-used by @aws-amplifygen3/backend-client-js's `resolveCredentials`
// and this package's `createServerAdmin` so both decide "is this a local backend?" off the URL,
// identically, rather than off the key value.
export { isLoopbackHost } from './lib/helpers'
// The one local-mode rule (`local` when given, else a loopback host) every entry point decides by.
export { isLocalMode } from './lib/helpers'
export type { LocalModeOption } from './lib/helpers'
// The default storage key, shared so the composed client's browser auth and `createServerAuth`
// name the token-mode session cookie the same way.
export { defaultStorageKey } from './lib/helpers'
// The shared plaintext-transport guard both entry points apply to their base URL.
export { assertSecureTransport } from './lib/helpers'
// The shared check both entry points make before a deployed SigV4-signed call: the base URL must
// be the backend's own root; any other path cannot carry a signature.
export { signedBaseUrlRefusal } from './lib/helpers'
// The reader of a proxy's HTML error page (a CloudFront firewall block), shared so the data client's
// errors and this package's name who refused a request the same way.
export { proxyErrorPage } from './lib/proxy-error-page'
export type { ProxyErrorPage } from './lib/proxy-error-page'
