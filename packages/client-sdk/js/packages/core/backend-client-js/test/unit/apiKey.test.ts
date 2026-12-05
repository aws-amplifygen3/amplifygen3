import { describe } from 'vitest'
import { expect } from 'vitest'
import { test } from 'vitest'

import { parseApiKey } from '../../src/lib/apiKey'

const b64url = (o: unknown) => Buffer.from(JSON.stringify(o), 'utf8').toString('base64url')

/** Build a bare compact JWS from a header + claims (signature is a placeholder; parseApiKey
 * never verifies it). */
const makeJws = (header: Record<string, unknown>, claims: Record<string, unknown>): string =>
  `${b64url(header)}.${b64url(claims)}.${b64url('sig')}`

const KEY_HEADER = { alg: 'HS256', typ: 'JWT', kid: 'amplifygen3-apikey-hmac-v1' }
const ARN = 'arn:aws:iam::111122223333:role/AppService'

describe('parseApiKey', () => {
  test('parses a key: its kid and its claim namespace', () => {
    const key = makeJws(
      { alg: 'HS256', typ: 'JWT', kid: 'amplifygen3-apikey-hmac-v1' },
      {
        jti: 'k-c',
        'https://amplifygen3.aws/claims/apikey_type': 'publishable',
        'https://amplifygen3.aws/claims/backend_id': 'b-1',
        iss: 'https://api.example.com',
        aud: 'https://branch.example.com',
      }
    )
    expect(parseApiKey(key)).toEqual({
      apikeyType: 'publishable',
      iamRoleArn: undefined,
      aud: 'https://branch.example.com',
    })
  })

  test('returns null for a key under any other kid, whatever its claims', () => {
    const claims = { 'https://amplifygen3.aws/claims/apikey_type': 'publishable' }
    expect(parseApiKey(makeJws({ alg: 'HS256', typ: 'JWT', kid: 'some-other-kid' }, claims))).toBeNull()
    expect(parseApiKey(makeJws({ alg: 'HS256', typ: 'JWT' }, claims))).toBeNull()
  })

  test('reads the kind only in the claim namespace', () => {
    expect(
      parseApiKey(makeJws(KEY_HEADER, { 'https://example.com/claims/apikey_type': 'publishable' }))
    ).toBeNull()
    expect(parseApiKey(makeJws(KEY_HEADER, { apikey_type: 'publishable' }))).toBeNull()
  })

  test('parses a new-format secret key: kind + iam_role_arn', () => {
    const key = makeJws(KEY_HEADER, {
      jti: 'k-1',
      'https://amplifygen3.aws/claims/apikey_type': 'secret',
      iam_role_arn: ARN,
      'https://amplifygen3.aws/claims/backend_id': 'b-1',
      'https://amplifygen3.aws/claims/branch_id': 'br-1',
      iss: 'https://api.example.com',
      aud: 'https://branch.example.com',
    })
    expect(parseApiKey(key)).toEqual({
      apikeyType: 'secret',
      iamRoleArn: ARN,
      aud: 'https://branch.example.com',
    })
  })

  test('parses a plain publishable key: no iam_role_arn', () => {
    const key = makeJws(KEY_HEADER, {
      jti: 'k-2',
      'https://amplifygen3.aws/claims/apikey_type': 'publishable',
      iss: 'https://api.example.com',
      aud: 'https://branch.example.com',
    })
    expect(parseApiKey(key)).toEqual({
      apikeyType: 'publishable',
      iamRoleArn: undefined,
      aud: 'https://branch.example.com',
    })
  })

  test('parses a legacy iam publishable key that carries an iam_role_arn', () => {
    const key = makeJws(KEY_HEADER, {
      'https://amplifygen3.aws/claims/apikey_type': 'publishable',
      iam_role_arn: ARN,
    })
    expect(parseApiKey(key)).toEqual({ apikeyType: 'publishable', iamRoleArn: ARN })
  })

  test('returns null for a legacy hpk_v1. publishable key (not a bare JWS)', () => {
    expect(parseApiKey('hpk_v1.QUJDREVGRw')).toBeNull()
  })

  test('returns null for a legacy HS256 service JWT (wrong kid)', () => {
    // Same alg, but not our mint's kid -> must not be claimed as a new-format key.
    const legacy = makeJws({ alg: 'HS256', typ: 'JWT' }, { role: 'service_role', exp: 9999999999 })
    expect(parseApiKey(legacy)).toBeNull()
  })

  test('returns null for the local sentinel keys', () => {
    expect(parseApiKey('hpk_v1.local')).toBeNull()
    expect(parseApiKey('hsk_v1.local')).toBeNull()
  })

  test('returns null for malformed / non-JWS / empty input', () => {
    expect(parseApiKey('')).toBeNull()
    expect(parseApiKey('not-a-jws')).toBeNull()
    expect(parseApiKey('a.b')).toBeNull()
    expect(parseApiKey('a.b.c.d')).toBeNull()
    expect(parseApiKey('...')).toBeNull()
    // Well-formed JWS shape but non-JSON payload segment.
    expect(parseApiKey(`${b64url(KEY_HEADER)}.@@@.${b64url('sig')}`)).toBeNull()
  })

  test('returns null when a segment has a character outside the base64url alphabet', () => {
    const header = b64url(KEY_HEADER)
    const claims = b64url({ 'https://amplifygen3.aws/claims/apikey_type': 'secret', iam_role_arn: ARN })
    expect(parseApiKey(`${header.slice(0, 4)}!${header.slice(4)}.${claims}.${b64url('sig')}`)).toBeNull()
  })

  test('returns null when apikey_type claim is missing or unknown', () => {
    expect(parseApiKey(makeJws(KEY_HEADER, { jti: 'k' }))).toBeNull()
    expect(
      parseApiKey(makeJws(KEY_HEADER, { 'https://amplifygen3.aws/claims/apikey_type': 'weird' }))
    ).toBeNull()
  })
})
