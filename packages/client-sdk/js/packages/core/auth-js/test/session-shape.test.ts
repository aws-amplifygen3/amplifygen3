import { describe } from 'vitest'
import { expect } from 'vitest'
import { expectTypeOf } from 'vitest'
import { type Mock } from 'vitest'
import { test } from 'vitest'

import BackendAuthClient from '../src/BackendAuthClient'
import type { AuthChangeEvent } from '../src/lib/types'
import type { Session } from '../src/lib/types'
import type { User } from '../src/lib/types'
import { AUTH_URL } from './helpers/mock-auth-server'
import { FUTURE_EXP } from './helpers/mock-auth-server'
import { jsonResponse } from './helpers/mock-auth-server'
import { makeJwt } from './helpers/mock-auth-server'
import { mockAuthServer } from './helpers/mock-auth-server'

// The public `Session`, `User` and `AuthChangeEvent` types are what an app (or an agent reading
// the built typings) codes against. Each list below is what the client really sets or emits; the
// type checks pin the declared types to the list and the runtime checks pin the list to the
// client, so a field or event the types promise but the client never produces fails the build.

/** Every field the client sets on a session. */
const SESSION_FIELDS = [
  'access_token',
  'refresh_token',
  'expires_in',
  'expires_at',
  'token_type',
  'user',
] as const

/** Every field the client sets on a user read from the server's record (`GET /auth/get-session`). */
const USER_FIELDS = [
  'id',
  'email',
  'name',
  'image',
  'emailVerified',
  'twoFactorEnabled',
  'createdAt',
  'updatedAt',
  'created_at',
  'updated_at',
  'email_confirmed_at',
  'role',
  'aud',
  'app_metadata',
  'user_metadata',
] as const

/**
 * The `User` fields kept under their legacy snake_case names for code written against that shape,
 * each with the camelCase field an app reads instead, or `null` when it has none (a fixed or derived
 * value). Every other field is camelCase, as on the backend's user record, so an app that reads a
 * field by the record's name finds it. A new snake_case field fails the tests below: name it in
 * camelCase, or add it here with its camelCase twin.
 */
const LEGACY_COMPAT_USER_FIELDS: Record<string, (typeof USER_FIELDS)[number] | null> = {
  created_at: 'createdAt',
  updated_at: 'updatedAt',
  email_confirmed_at: null, // derived; read emailVerified
  app_metadata: null, // always {}
  user_metadata: null, // always {}
}

/** Every event `onAuthStateChange` delivers. */
const EMITTED_EVENTS = [
  'INITIAL_SESSION',
  'SIGNED_IN',
  'SIGNED_OUT',
  'TOKEN_REFRESHED',
  'USER_UPDATED',
] as const

const SERVER_USER = {
  id: 'user-1',
  email: 'a@example.com',
  name: 'Ada',
  image: 'https://cdn.example.com/ada.png',
  emailVerified: true,
  twoFactorEnabled: false,
  createdAt: '2026-09-01T00:00:00.000Z',
  updatedAt: '2026-09-02T00:00:00.000Z',
}

function makeClient(fetchImpl: Mock) {
  return new BackendAuthClient({
    url: AUTH_URL,
    fetch: fetchImpl as unknown as typeof fetch,
    storageKey: 'backend-test-session-shape',
  })
}

const sortedKeys = (value: object) => Object.keys(value).sort()

/** The session `getSession()` returns when the server's record of the signed-in user is `user`. */
async function sessionFor(user: object): Promise<Session> {
  const fetchImpl = mockAuthServer({
    '/get-session': () => jsonResponse({ session: { id: 's-1' }, user }),
    '/token': () => jsonResponse({ token: makeJwt({ sub: 'user-1', exp: FUTURE_EXP }) }),
  })
  const { data } = await makeClient(fetchImpl).getSession()
  return data.session!
}

describe('the public session types describe what the client returns', () => {
  test('Session declares exactly the fields the client sets', async () => {
    expectTypeOf<keyof Session>().toEqualTypeOf<(typeof SESSION_FIELDS)[number]>()

    expect(sortedKeys(await sessionFor(SERVER_USER))).toEqual([...SESSION_FIELDS].sort())
  })

  test('User declares exactly the fields the client sets from the server record', async () => {
    expectTypeOf<keyof User>().toEqualTypeOf<(typeof USER_FIELDS)[number]>()

    expect(sortedKeys((await sessionFor(SERVER_USER)).user)).toEqual([...USER_FIELDS].sort())
  })

  test('every User field is camelCase except the named legacy aliases', () => {
    const snake = USER_FIELDS.filter((field) => field.includes('_') && !(field in LEGACY_COMPAT_USER_FIELDS))

    expect(snake).toEqual([])
  })

  test('every legacy alias with a camelCase twin has that twin on User', () => {
    const missing = Object.entries(LEGACY_COMPAT_USER_FIELDS).filter(
      ([, twin]) => twin !== null && !(USER_FIELDS as readonly string[]).includes(twin)
    )

    expect(missing).toEqual([])
  })

  test('createdAt and updatedAt carry the server record timestamps, as do the deprecated snake_case names', async () => {
    const { user } = await sessionFor(SERVER_USER)

    expect(user.createdAt).toBe(SERVER_USER.createdAt)
    expect(user.updatedAt).toBe(SERVER_USER.updatedAt)
    expect(user.created_at).toBe(user.createdAt)
    expect(user.updated_at).toBe(user.updatedAt)
  })

  test('a user with no picture has no image, not the null the server sends', async () => {
    const session = await sessionFor({ ...SERVER_USER, image: null })

    expect(session.user.image).toBeUndefined()
  })

  test('a user built from the JWT claims alone has the documented values and no other field', async () => {
    const fetchImpl = mockAuthServer({
      '/get-session': () => jsonResponse({ message: 'unavailable' }, 503),
      '/token': () =>
        jsonResponse({
          token: makeJwt({
            sub: 'user-1',
            email: 'a@example.com',
            name: 'Ada',
            role: 'authenticated',
            aud: 'https://backend.example.com',
            exp: FUTURE_EXP,
          }),
        }),
    })
    const { data } = await makeClient(fetchImpl).getSession()

    expect(data.session!.user).toStrictEqual({
      id: 'user-1',
      email: 'a@example.com',
      name: 'Ada',
      role: 'authenticated',
      aud: 'authenticated',
      app_metadata: {},
      user_metadata: {},
      createdAt: '',
      created_at: '',
    })
  })

  test('AuthChangeEvent is exactly the events onAuthStateChange delivers', async () => {
    expectTypeOf<AuthChangeEvent>().toEqualTypeOf<(typeof EMITTED_EVENTS)[number]>()

    const fetchImpl = mockAuthServer({
      '/sign-in/email': () => jsonResponse({}),
      '/update-user': () => jsonResponse({ status: true }),
      '/get-session': () => jsonResponse({ session: { id: 's-1' }, user: SERVER_USER }),
      '/token': () => jsonResponse({ token: makeJwt({ sub: 'user-1', exp: FUTURE_EXP }) }),
      '/sign-out': () => jsonResponse({}),
    })
    const client = makeClient(fetchImpl)
    const events = new Set<AuthChangeEvent>()
    client.onAuthStateChange((event) => {
      events.add(event)
    })
    await new Promise((r) => setTimeout(r, 0))

    await client.signInWithPassword({ email: 'a@example.com', password: 'pw-12345678' })
    await client.refreshSession()
    await client.updateUser({ name: 'Renamed' })
    await client.signOut()

    expect([...events].sort()).toEqual([...EMITTED_EVENTS].sort())
  })
})
