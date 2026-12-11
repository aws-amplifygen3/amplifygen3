# Signed data-plane transport

How the SDK signs and sends SigV4 data-plane requests (`service_role`; end users use a
bearer, not this path): the request flows through the AWS SDK's `@smithy` middleware stack.

## The pieces

| File | Role |
|---|---|
| `sigv4.ts` | Pure request-normalization helpers (`methodOf`, `queryFromRawSearch`, `resolveSignableBody`, `urlOf`). No AWS imports; browser-safe. |
| `request-auth.ts` | The **auth-scheme seam** — HOW a caller credential is applied. Today: `sigV4Scheme` (signs). |
| `signed-transport.ts` | `sendSigned(...)` — builds the request, drives the `@smithy` middleware stack (auth scheme + `StandardRetryStrategy`), sends via the caller's `fetch`. |

Two call sites use it: `@aws-amplifygen3/backend-client-js`'s `fetchWithAuth` (the data plane) and
`createServerAdmin` (`/auth/admin/*`). Both build a `sigV4Scheme` from their credential provider
and call `sendSigned`; neither applies signing headers itself.

## Why an auth scheme

The scheme is the pluggable seam so a new credential mechanism is a new scheme, not a change to
the transport. A scheme is an async factory returning a per-attempt applier:

```ts
type BackendAuthScheme = () => Promise<(request) => Promise<request>>
```

The factory runs once per send (SigV4 dynamic-imports the signer and builds it); the applier
runs once per attempt (so a retry re-signs with a fresh `X-Amz-Date`). Each scheme does its own
dynamic imports, so the AWS signing deps stay out of bundles that never sign.

## What the middleware stack does

- **Retry/backoff** — `StandardRetryStrategy` (token bucket + exponential backoff + jitter,
  `Retry-After` honored), gated by the method-aware rule `isTransientRetryable` /
  `isRetryableSendError` share with the bearer path: a 429 on any method; a 502/503/504 on a
  GET/HEAD, or on any method when it is a 503 or 504 carrying `Retry-After` (the gateway's
  marker that the request did not commit, irrespective of whether the hint can be parsed);
  a header on a 502 does not authorize a write retry; a network error only on a GET/HEAD;
  never a request the caller cancelled.
- **Send via the caller's `fetch`** — a fetch adapter sends the signed request through the
  resolved `fetch`, forwarding `init` (and a `Request` input's `signal`/`credentials`/…) and
  passing the raw `Response` through untouched (binary/streaming safe). Intermediate retried
  responses are released; the returned one is not.
- Fetch semantics are preserved: a non-2xx resolves to a `Response`, never throws (deserialize
  throws a retryable error internally so the retry loop fires; the final `Response` is returned).

## Byte-identity

The stack signs the `@smithy` `HttpRequest` that its transport sends, so the signed request must
match the bytes sent: raw query preserved (`queryFromRawSearch`; a literal `+` stays `+`),
pre-encoded path not double-escaped (`uriEscapePath: false`), and the exact body bytes hashed.
Signing name is `amplifygen3` (authorized as `amplifygen3:Connect`); `sigV4Scheme`'s `service` option overrides it, as `db-js` does for the AmplifyGen3 API.

## Signing region

A signature is scoped to a region, so it must name the region serving the host it is sent to or
the gateway rejects it. `sigV4Scheme` therefore resolves the region in this order:

1. an explicit `region` option (`SigV4Credentials`' `region` on the data plane,
   `ServerAdminOptions.region` for `createServerAdmin`);
2. the AWS region label in the request's own host -- every deployed backend endpoint carries one
   (`api.<region>.<stage>....`, `<backend>.<region>.<stage>.backend....`);
3. `AWS_REGION` / `AWS_DEFAULT_REGION`, for a host that carries no region label (a personal
   stack, whose region is not in its DNS name).

None of those resolving is an error, not a default: signing for a guessed region fails every
call with a credential-scope rejection, so `sigV4Scheme` throws instead and names `region` /
`AWS_REGION`.
