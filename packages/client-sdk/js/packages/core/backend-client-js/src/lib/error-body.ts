import { proxyErrorPage } from '@aws-amplifygen3/auth-js'

type Fetch = typeof fetch

/**
 * `error.code` on a data request the backend throttled (HTTP 429), after the transport's own
 * retries ran out.
 */
export const THROTTLED_ERROR_CODE = 'THROTTLED'

/**
 * `error.code` on a data request a firewall in front of the backend blocked: CloudFront's
 * "Request blocked" page for an AWS WAF rule, usually HTTP 403. The backend never received it.
 */
export const REQUEST_BLOCKED_ERROR_CODE = 'REQUEST_BLOCKED'

/**
 * Wrap the data client's fetch so an error response without a JSON error object still yields a readable
 * `error`, and every error names the request: the response's `x-request-id` becomes
 * `error.requestId` (the backend's access logs are searchable by it).
 *
 * postgrest-js parses an error body as JSON and otherwise uses the raw text as `error.message`.
 * Some platform refusals (a 503 shed) carry an empty body, so the caller saw `message: ''`. Such a
 * response gets a JSON body naming the status and `x-request-id`; any original text moves to
 * `details`. Status and headers are kept. A JSON error body (PostgREST's own) keeps every field and
 * gains only `requestId`; a JSON array is left alone. JSON null and scalar error bodies are
 * described like non-JSON errors: null would otherwise look successful to the query builder,
 * and other scalars cannot supply error fields. That includes the backend's own throttle 429,
 * which carries a JSON body with code {@link THROTTLED_ERROR_CODE} and the same message built here,
 * so the 429 case below covers only an empty 429: from another limiter in front of the backend, or a
 * backend that predates that body.
 *
 * An HTML error page came from a proxy in front of the backend, never the backend itself, so its
 * message says who answered instead (`proxyErrorPage`), before the 429 case: a CloudFront
 * firewall block gets code {@link REQUEST_BLOCKED_ERROR_CODE}, and a proxy's 429 is not the
 * backend's throttle.
 *
 * `Retry-After` stays a header and is not repeated in the message: the transport has already
 * waited it out between its attempts, so it would only invite the retry that just failed.
 */
export function withReadableErrors(fetch: Fetch): Fetch {
  return async (input, init) => {
    const response = await fetch(input, init)
    // A 304 has no body: rebuilding it with JSON throws and disguises the HTTP response as a
    // network failure. Leave conditional responses intact, like successful responses.
    if (
      response.ok ||
      response.status === 304 ||
      typeof Response === 'undefined' ||
      typeof response.text !== 'function'
    ) {
      return response
    }
    const text = await response.text()
    const requestId = response.headers?.get('x-request-id') || undefined
    const parsed = parseJson(text)
    if (parsed === NOT_JSON || parsed === null || typeof parsed !== 'object') {
      return rebuild(response, JSON.stringify({ ...describe(response, text), requestId }))
    }
    if (requestId && isPlainObject(parsed) && parsed.requestId === undefined) {
      return rebuild(response, JSON.stringify({ ...parsed, requestId }))
    }
    return rebuild(response, text)
  }
}

function describe(response: Response, text: string) {
  const page = proxyErrorPage(response, text)
  if (page) {
    const code = page.blocked ? REQUEST_BLOCKED_ERROR_CODE : ''
    return {
      message: code ? `${code}: ${page.message}` : page.message,
      code,
      details: text.trim() || null,
      hint: page.hint,
    }
  }
  const requestId = response.headers.get('x-request-id')
  const throttled = response.status === 429
  const message = [
    throttled
      ? `${THROTTLED_ERROR_CODE}: too many requests to backend (HTTP 429). The branch or account request rate, or the branch capacity, was exceeded.`
      : `The backend returned HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''} with no error details.`,
    requestId ? `Request ID: ${requestId}.` : '',
  ]
    .filter(Boolean)
    .join(' ')
  return {
    message,
    code: throttled ? THROTTLED_ERROR_CODE : '',
    details: text.trim() || null,
    hint: throttled ? 'Reduce the request rate, or back off and retry.' : null,
  }
}

const NOT_JSON = Symbol('not JSON')

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return NOT_JSON
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function rebuild(response: Response, body: string): Response {
  const headers = new Headers(response.headers)
  headers.delete('content-length')
  headers.delete('content-encoding')
  headers.set('content-type', 'application/json')
  return new Response(body, { status: response.status, statusText: response.statusText, headers })
}
