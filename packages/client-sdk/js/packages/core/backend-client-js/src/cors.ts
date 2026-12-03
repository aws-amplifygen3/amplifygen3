/**
 * Canonical CORS configuration for servers fronting this SDK.
 *
 * Exports the custom headers and methods the SDK sends so a fronting
 * server can allow them and avoid CORS preflight failures. The list is
 * maintained by hand (see `SDK_HEADERS` below): add a header here when the
 * SDK starts sending a new one.
 *
 * @example Basic usage
 * ```typescript
 * import { corsHeaders } from '@aws-amplifygen3/backend-client-js/cors'
 *
 * Deno.serve(async (req) => {
 *   if (req.method === 'OPTIONS') {
 *     return new Response('ok', { headers: corsHeaders })
 *   }
 *
 *   return new Response(
 *     JSON.stringify({ data: 'Hello' }),
 *     { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
 *   )
 * })
 * ```
 *
 * @module cors
 */

/**
 * All custom headers sent by the SDK.
 * These headers need to be included in CORS configuration to prevent preflight failures.
 *
 * Headers:
 * - accept: Query plan media types contain quotes and are not CORS-safelisted
 * - authorization: Bearer token for authentication
 * - x-client-info: Library version information
 * - apikey: backend publishable key
 * - content-type: Standard HTTP content type
 * - x-retry-count: Retry attempt number sent by the data API client on retried requests
 * - accept-profile / content-profile: Database schema for reads / writes
 * - prefer: Count, mutation return mode and other data request preferences
 */
const SDK_HEADERS = [
  'accept',
  'authorization',
  'x-client-info',
  'apikey',
  'content-type',
  'x-retry-count',
  'accept-profile',
  'content-profile',
  'prefer',
].join(', ')

/** Response metadata read by the data client; browsers hide these unless explicitly exposed. */
const SDK_EXPOSED_HEADERS = ['content-range', 'retry-after', 'x-request-id'].join(', ')

/**
 * All HTTP methods used by the SDK
 */
const SDK_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].join(', ')

/**
 * Type representing CORS headers as a record of header names to values
 */
export type CorsHeaders = Record<string, string>

/**
 * Default CORS headers.
 *
 * Allows SDK request headers and exposes response metadata for counts, retries and request IDs.
 * Use this for simple CORS configurations with wildcard origin.
 *
 * @example Basic usage
 * ```typescript
 * import { corsHeaders } from '@aws-amplifygen3/backend-client-js/cors'
 *
 * Deno.serve(async (req) => {
 *   if (req.method === 'OPTIONS') {
 *     return new Response('ok', { headers: corsHeaders })
 *   }
 *
 *   return new Response(
 *     JSON.stringify({ data: 'Hello' }),
 *     { headers: { ...corsHeaders, 'Content-Type': 'application/json' } }
 *   )
 * })
 * ```
 */
export const corsHeaders: CorsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': SDK_HEADERS,
  'Access-Control-Allow-Methods': SDK_METHODS,
  'Access-Control-Expose-Headers': SDK_EXPOSED_HEADERS,
}
