/**
 * Parsing (NOT verification) of a new envelope-format backend data-plane API key.
 *
 * The new unified key is a bare compact JWS (`header.payload.signature`, no `hpk_`/`hsk_`
 * prefix); its payload is base64url CLEARTEXT (made unforgeable by the HS256 signature, which
 * only the Router/Gateway can verify). The client reads the payload to learn the key kind; a
 * (removed) secret key is recognized only so the client can refuse it. We do NOT verify the
 * signature — the data plane is the authority. Mirrors the backend's own key reader.
 */

import { decodeJwsSegments } from './jws'

/**
 * The JWS header `kid` every key the backend mints carries. It is load-bearing: HS256 is also the
 * alg of the CLI's legacy `service_role` JWTs, so matching `alg` alone would misidentify them.
 * Must match the backend's own key reader.
 */
const KEY_KID = 'amplifygen3-apikey-hmac-v1'
/** The namespace every private claim of a key sits under. Must match the backend's. */
const CLAIM_NAMESPACE = 'https://amplifygen3.aws/claims/'
/** JWS header `alg` our mint uses. */
const JWS_ALG = 'HS256'
/** The private claim carrying the key kind (`publishable`/`secret`), under {@link CLAIM_NAMESPACE}. */
const APIKEY_TYPE_CLAIM = 'apikey_type'

/** The kind of new-format key: its role ceiling (`publishable` -> anon, `secret` -> service_role). */
export type ApiKeyType = 'publishable' | 'secret'

/** The semantic facts a client reads from a new-format key. */
export interface ApiKeyInfo {
  /** `publishable` (anon ceiling) or `secret` (service_role). */
  apikeyType: ApiKeyType
  /** The IAM role ARN the key is bound to. Present (required) for a secret key, which signs SigV4
   *  as this role. A publishable key minted with the retired `iam` identity federation may also
   *  carry one; the client ignores it (end users are bearer-only). */
  iamRoleArn?: string
  /** The standard `aud` claim: the backend endpoint the key was minted for, e.g.
   *  `https://<backend>`. Present on keys the backend mints; unverified, like every field here. */
  aud?: string
}

/**
 * Parse a value from the `apikey`/`publishableKey` slot as a new envelope-format backend key.
 *
 * Returns the key's kind + bound role ARN when `value` is a new-format key (a bare compact JWS
 * whose header names our `alg` AND our `kid`), or `null` for anything else — a legacy `hpk_v1.`
 * publishable key, a legacy HS256 `service_role` JWT, the `hpk_v1.local` sentinel,
 * or a malformed value. `null` therefore means "not a new-format key; leave the existing handling
 * alone", so callers treat an unrecognized value as before (it still rides as `apikey`).
 *
 * Pure decode, no signature check — the Router verifies. Mirrors the backend's own key reader.
 */
export function parseApiKey(value: string): ApiKeyInfo | null {
  const jws = decodeJwsSegments(value)
  // Our mint always signs, so a new-format key never has an empty signature segment.
  if (typeof jws === 'string' || !jws.signature) return null
  const { header, claims } = jws
  if (header['alg'] !== JWS_ALG) return null
  if (header['kid'] !== KEY_KID) return null

  const apikeyType = claims[`${CLAIM_NAMESPACE}${APIKEY_TYPE_CLAIM}`]
  if (apikeyType !== 'publishable' && apikeyType !== 'secret') return null

  const arn = claims['iam_role_arn']
  const aud = claims['aud']
  return {
    apikeyType,
    iamRoleArn: typeof arn === 'string' && arn.length > 0 ? arn : undefined,
    aud: typeof aud === 'string' && aud.length > 0 ? aud : undefined,
  }
}
