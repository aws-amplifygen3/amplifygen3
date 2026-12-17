# JavaScript SDK release notes

## Unreleased

### Server-rendered pages see the browser session by default

In a browser whose backend is on another host (every deployed app), the
`@aws-amplifygen3/auth-js` client now keeps its token-mode session in a
first-party cookie on the app's host (`__Host-<storageKey>.session` on
`https:`) instead of `localStorage`. `createServerAuth` reads that cookie, so
Next.js, Nuxt, SvelteKit and Astro pages render signed in after deploy with no
option set. Before, they rendered signed out once deployed, while working
locally.

- With no `sessionStore` set, a session already in `localStorage` moves into the
  cookie when the client is created, so signed-in users stay signed in. With
  `sessionStore: 'cookie'` set, only the cookie is read, so a user whose session
  is in `localStorage` signs in again.
- The cookie is sent on every request to the app's host. It is capped at one
  cookie (about 3 KB). A larger session stays in `localStorage`, with a console
  warning, and the app's server does not see it. Set `sessionStore: 'cookie'` to
  split a large session across several cookies.
- Set `sessionStore: 'localStorage'` to keep the old behavior. A page whose
  cookies are blocked falls back to `localStorage`.
- Rolling back to an earlier SDK version signs these users out once, since that
  version reads only `localStorage`.

### Retry eligibility for writes

For both plain-fetch (anonymous/bearer) and SigV4 data requests, a `Retry-After`
header on a `502` response no longer authorizes resending a write
(POST/PATCH/DELETE). The original response is returned instead. A write may
still be retried on a `503` or `504` with a present `Retry-After` header, under the
backend gateway's marker contract for a request that did not commit.
Header presence controls eligibility; an empty or invalid `503` or `504` marker still
qualifies, with the transport's backoff determining the wait.
GET/HEAD retries on `502`/`503`/`504`, and retries on `429` for any method, remain eligible.

### Long server hints on plain fetch

For plain-fetch data requests, a readable `Retry-After` hint **over 20 seconds**
now returns the original response without waiting or resending. The hint is
not clamped. Exactly 20 seconds is allowed; shorter hints retain jittered
backoff as a minimum. Numeric and HTTP-date hints use the same ceiling.

SigV4 retains Smithy's own parser and bounded waiting policy, which can retry
for a hint over 20 seconds. The plain-fetch ceiling does not apply to SigV4.

### Shared parser export

`@aws-amplifygen3/auth-js` intentionally exports `parseRetryAfter` so
`backend-client-js` can reuse the parser through the public package entry point
rather than importing private source files. It is shared by auth error metadata
and plain-fetch data retries; SigV4 still uses Smithy's parser.
