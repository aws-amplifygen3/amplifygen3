/**
 * @vitest-environment jsdom
 *
 * Exercises the browser-only paths of ReactiveAuth (the onAuthStateChange bridge
 * and the mount-time fetchOnInit) that the node-env suite cannot reach, since
 * `isServer()` is true there.
 */
import { runInNewContext } from 'node:vm'

import { afterEach } from 'vitest'
import { beforeEach } from 'vitest'
import { describe } from 'vitest'
import { expect } from 'vitest'
import { type Mock } from 'vitest'
import { test } from 'vitest'
import { vi } from 'vitest'

import BackendAuthClient from '../../src/BackendAuthClient'
import { ReactiveAuth } from '../../src/core/reactive-auth'
import { isServer } from '../../src/core/session-store'
import { AuthUnknownError } from '../../src/lib/errors'
import { isAuthRetryableFetchError } from '../../src/lib/errors'
import { AUTH_URL } from '../helpers/mock-auth-server'
import { FUTURE_EXP } from '../helpers/mock-auth-server'
import { jsonResponse } from '../helpers/mock-auth-server'
import { makeJwt } from '../helpers/mock-auth-server'
import { mockAuthServer } from '../helpers/mock-auth-server'
import { withSetSession } from '../helpers/mock-auth-server'
import { clearSessionStores } from '../helpers/session-stores'

const tick = () => new Promise((r) => setTimeout(r, 0))

const SERVER_USER = {
  session: { id: 's1', userId: 'u1' },
  user: { id: 'u1', email: 'a@example.com', name: 'Server Name' },
}

function requestedPaths(fetchImpl: Mock): string[] {
  return fetchImpl.mock.calls.map(([url]) => new URL(String(url)).pathname)
}

function makeCore(fetchImpl: Mock, overrides: Record<string, unknown> = {}) {
  return new ReactiveAuth({
    url: AUTH_URL,
    fetch: fetchImpl as unknown as typeof fetch,
    storageKey: 'backend-test-auth-token',
    ...overrides,
  })
}

describe('ReactiveAuth (browser env)', () => {
  // The client runs in token mode here (the backend is on another host), so a page load finds
  // the session in the jar. Each test starts from a signed-in jar unless it clears it.
  beforeEach(() => {
    localStorage.setItem(
      'backend-test-auth-token:session',
      JSON.stringify({ 'amplifygen3.session_token': { value: 't1.sig' } })
    )
  })
  afterEach(() => clearSessionStores())

  test('sanity: jsdom presents a window so isServer() is false', () => {
    expect(typeof window).toBe('object')
    expect(isServer()).toBe(false)
  })

  test('fetchOnInit refetches on mount and populates the store', async () => {
    const token = makeJwt({ sub: 'u1', exp: FUTURE_EXP })
    const core = makeCore(mockAuthServer({ '/token': () => jsonResponse({ token }) }))

    // Nothing yet — the refetch is scheduled on a macrotask.
    expect(core.getState().data).toBeNull()
    await tick()

    expect(core.getState().data?.session.access_token).toBe(token)
    core.dispose()
  })

  test('never flips to a settled signed-out state before the initial refetch resolves', async () => {
    // Regression for the INITIAL_SESSION flicker: the bridge event (cached null)
    // must be ignored so the store never transitions through
    // `{ data: null, isPending: false }` before /token resolves. Hold /token open
    // to create a real intermediate window, record every emitted state, and
    // assert none is a premature settled-signed-out state.
    const token = makeJwt({ sub: 'u1', exp: FUTURE_EXP })
    let releaseToken: (() => void) | undefined
    const fetchImpl = vi.fn(async (url: unknown) => {
      if (String(url).endsWith('/token')) {
        await new Promise<void>((resolve) => {
          releaseToken = resolve
        })
        return jsonResponse({ token })
      }
      throw new Error(`unexpected request to ${String(url)}`)
    })
    const core = makeCore(fetchImpl as unknown as Mock) // fetchOnInit defaults to true

    const emitted: Array<{ data: unknown; isPending: boolean }> = []
    core.getStore().subscribe((s) => emitted.push({ data: s.data, isPending: s.isPending }))

    // Let the mount-time timer fire and the bridge's INITIAL_SESSION microtask run,
    // while /token is still pending.
    await tick()
    await tick()

    // A settled signed-out state (data === null && !isPending) before the fetch
    // resolves is exactly the flicker the ignore-INITIAL_SESSION logic prevents.
    expect(emitted.some((s) => s.data === null && s.isPending === false)).toBe(false)
    expect(core.getState().data).toBeNull()
    expect(core.getState().isPending).toBe(true)

    // Now let it resolve; the store settles to the signed-in session.
    releaseToken?.()
    await tick()
    expect(core.getState().data?.session.access_token).toBe(token)
    core.dispose()
  })

  test('a store reads likelySignedIn from the jar before any request', () => {
    const signedIn = makeCore(mockAuthServer({}), { fetchOnInit: false })
    expect(signedIn.getState()).toMatchObject({ data: null, isPending: true, likelySignedIn: true })
    signedIn.dispose()

    clearSessionStores()
    const signedOut = makeCore(mockAuthServer({}), { fetchOnInit: false })
    expect(signedOut.getState()).toMatchObject({ isPending: true, likelySignedIn: false })
    signedOut.dispose()
  })

  test('likelySignedIn ignores a session cookie past its expiry', () => {
    localStorage.setItem(
      'backend-test-auth-token:session',
      JSON.stringify({ 'amplifygen3.session_token': { value: 't1.sig', expires: Date.now() - 1000 } })
    )
    const core = makeCore(mockAuthServer({}), { fetchOnInit: false })
    expect(core.getState().likelySignedIn).toBe(false)
    core.dispose()
  })

  test('likelySignedIn is null when the client cannot tell', () => {
    const cookieMode = makeCore(mockAuthServer({}), { fetchOnInit: false, authMode: 'cookie' })
    expect(cookieMode.getState().likelySignedIn).toBeNull()
    cookieMode.dispose()

    // A redirect sign-in's code is still being exchanged: the jar does not hold its session yet.
    clearSessionStores()
    window.history.replaceState(null, '', '/done?amplifygen3_code=c0de')
    const exchanging = makeCore(vi.fn(() => new Promise<Response>(() => {})) as unknown as Mock, {
      fetchOnInit: false,
    })
    expect(exchanging.getState().likelySignedIn).toBeNull()
    exchanging.dispose()
    window.history.replaceState(null, '', '/')
  })

  test('once a read settles, likelySignedIn follows data; a failed read leaves it', async () => {
    const token = makeJwt({ sub: 'u1', exp: Math.floor(Date.now() / 1000) - 1 })
    let mode: 'signed-in' | 'offline' | 'signed-out' = 'signed-in'
    const fetchImpl = vi.fn(async (url: unknown) => {
      if (mode === 'offline') throw new TypeError('network down')
      const path = String(url)
      if (path.endsWith('/get-session')) {
        return jsonResponse(mode === 'signed-in' ? SERVER_USER : { session: null, user: null })
      }
      if (path.endsWith('/token')) return jsonResponse({ token })
      throw new Error(`unexpected request to ${path}`)
    })
    const core = makeCore(fetchImpl as unknown as Mock, { fetchOnInit: false })

    expect((await core.refetch()).likelySignedIn).toBe(true)
    mode = 'offline'
    expect((await core.refetch()).likelySignedIn).toBe(true)
    mode = 'signed-out'
    expect((await core.refetch()).likelySignedIn).toBe(false)
    core.dispose()
  })

  test('a page load with an empty jar settles signed out without a request', async () => {
    clearSessionStores()
    const fetchImpl = mockAuthServer({})
    const core = makeCore(fetchImpl) // fetchOnInit defaults to true

    await tick()
    await tick()

    expect(fetchImpl).not.toHaveBeenCalled()
    expect(core.getState()).toMatchObject({ data: null, isPending: false, error: null })
    core.dispose()
  })

  test('a signed-in page load reads get-session once, then mints the JWT', async () => {
    const token = makeJwt({ sub: 'u1', exp: FUTURE_EXP })
    const fetchImpl = mockAuthServer({
      '/get-session': () => jsonResponse(SERVER_USER),
      '/token': () => jsonResponse({ token }),
    })
    const core = makeCore(fetchImpl)

    await tick()
    await tick()

    expect(requestedPaths(fetchImpl)).toEqual(['/auth/get-session', '/auth/token'])
    expect(core.getState().data?.user.name).toBe('Server Name')
    core.dispose()
  })

  test('a refetch that reuses the cached JWT still re-reads the user from the server', async () => {
    const token = makeJwt({ sub: 'u1', exp: FUTURE_EXP })
    let name = 'Before'
    const fetchImpl = mockAuthServer({
      '/get-session': () => jsonResponse({ ...SERVER_USER, user: { ...SERVER_USER.user, name } }),
      '/token': () => jsonResponse({ token }),
    })
    const core = makeCore(fetchImpl, { fetchOnInit: false })
    await core.refetch()
    fetchImpl.mockClear()

    name = 'After'
    const state = await core.refetch()

    expect(requestedPaths(fetchImpl)).toEqual(['/auth/get-session'])
    expect(state.data?.session.access_token).toBe(token)
    expect(state.data?.user.name).toBe('After')
    core.dispose()
  })

  test('a store mounted on a shared client with a cached session re-reads the user', async () => {
    const token = makeJwt({ sub: 'u1', exp: FUTURE_EXP })
    let name = 'Before'
    const fetchImpl = mockAuthServer({
      '/get-session': () => jsonResponse({ ...SERVER_USER, user: { ...SERVER_USER.user, name } }),
      '/token': () => jsonResponse({ token }),
    })
    const client = new BackendAuthClient({
      url: AUTH_URL,
      fetch: fetchImpl as unknown as typeof fetch,
      storageKey: 'backend-test-auth-token',
    })
    await client.getSession()
    fetchImpl.mockClear()

    name = 'After'
    const core = makeCore(fetchImpl, { client, fetchOnInit: false })
    const state = await core.refetch()

    expect(requestedPaths(fetchImpl)).toEqual(['/auth/get-session'])
    expect(state.data?.user.name).toBe('After')
    core.dispose()
    client.close()
  })

  test("a read whose get-session failed re-reads the user instead of keeping the claims' one", async () => {
    const token = makeJwt({ sub: 'u1', email: 'a@example.com', exp: FUTURE_EXP })
    let getSessionCalls = 0
    const fetchImpl = mockAuthServer({
      '/get-session': () =>
        ++getSessionCalls === 1 ? jsonResponse({}, 500) : jsonResponse(SERVER_USER),
      '/token': () => jsonResponse({ token }),
    })
    const core = makeCore(fetchImpl, { fetchOnInit: false })

    const state = await core.refetch()

    expect(requestedPaths(fetchImpl)).toEqual([
      '/auth/get-session',
      '/auth/token',
      '/auth/get-session',
    ])
    expect(state.data?.user.name).toBe('Server Name')
    core.dispose()
  })

  test('dispose unsubscribes the bridge', async () => {
    const core = makeCore(mockAuthServer({ '/token': () => jsonResponse({}, 401) }), {
      fetchOnInit: false,
    })
    // Should not throw and should be idempotent.
    core.dispose()
    core.dispose()
    await tick()
    expect(core.getState().data).toBeNull()
  })

  test('a slower earlier read cannot resurrect a session cleared by a newer signOut', async () => {
    // Regression: last-writer-wins let a slow in-flight getSession settle after a
    // newer signOut and re-populate the store. The epoch guard must drop the
    // superseded read so the store stays signed-out.
    const token = makeJwt({ sub: 'u1', exp: FUTURE_EXP })
    let releaseToken: (() => void) | undefined
    const fetchImpl = vi.fn(async (url: unknown) => {
      const href = String(url)
      if (href.endsWith('/token')) {
        // Hold the token exchange (the getSession read) open until released.
        await new Promise<void>((resolve) => {
          releaseToken = resolve
        })
        return jsonResponse({ token })
      }
      if (href.endsWith('/sign-out')) {
        return jsonResponse({})
      }
      throw new Error(`unexpected request to ${href}`)
    })
    // Disable the mount-time refetch so only the two explicit calls below race;
    // otherwise its refetch would claim a newer epoch and legitimately win.
    const core = makeCore(fetchImpl as unknown as Mock, { fetchOnInit: false })

    // Start a read that will settle late, then sign out while it is in flight.
    const slowRead = core.getSession()
    const signedOut = core.signOut()
    await signedOut
    expect(core.getState().data).toBeNull()

    // Now let the earlier read resolve; its write must be dropped as superseded.
    releaseToken?.()
    await slowRead
    await tick()
    expect(core.getState().data).toBeNull()
    core.dispose()
  })

  test("a slow signIn's late onAuthStateChange cannot resurrect over a newer signOut", async () => {
    // Regression: BackendAuthClient._notify fires the onAuthStateChange bridge
    // synchronously from inside signInWithPassword. A slow, superseded sign-in's
    // late SIGNED_IN must not write the store via the (unguarded) bridge after a
    // newer signOut already settled it signed-out.
    const token = makeJwt({ sub: 'u1', exp: FUTURE_EXP })
    let releaseSignIn: (() => void) | undefined
    const fetchImpl = vi.fn(async (url: unknown) => {
      const href = String(url)
      if (href.endsWith('/sign-in/email')) {
        await new Promise<void>((resolve) => {
          releaseSignIn = resolve
        })
        return withSetSession({}, 'amplifygen3.session_token=t1')
      }
      if (href.endsWith('/token')) {
        return jsonResponse({ token })
      }
      if (href.endsWith('/sign-out')) {
        return jsonResponse({})
      }
      throw new Error(`unexpected request to ${href}`)
    })
    const core = makeCore(fetchImpl as unknown as Mock, { fetchOnInit: false })

    // Start a slow sign-in (epoch 1), then sign out (epoch 2) and let it settle.
    const slowSignIn = core.signInEmail({ email: 'a@example.com', password: 'pw-12345678' })
    const signedOut = core.signOut()
    await signedOut
    expect(core.getState().data).toBeNull()

    // Release the sign-in: its SIGNED_IN notify + its guarded write are both
    // superseded, so the store must stay signed-out.
    releaseSignIn?.()
    await slowSignIn
    await tick()
    expect(core.getState().data).toBeNull()
    core.dispose()
  })

  test('an external onAuthStateChange (not self-driven) still updates the store', async () => {
    // A direct BackendAuthClient mutation on a shared client fires the bridge with
    // no ReactiveAuth call in flight; that genuine transition must be mirrored.
    const token = makeJwt({ sub: 'u1', exp: FUTURE_EXP })
    const client = new BackendAuthClient({
      url: AUTH_URL,
      fetch: mockAuthServer({
        '/sign-in/email': () => withSetSession({}, 'amplifygen3.session_token=t1'),
        '/token': () => jsonResponse({ token }),
      }) as unknown as typeof fetch,
    })
    const core = new ReactiveAuth({ client, fetchOnInit: false })

    // Drive the client directly (not through ReactiveAuth) so the bridge is the
    // only path that can update the store.
    await client.signInWithPassword({ email: 'a@example.com', password: 'pw-12345678' })
    await tick()

    expect(core.getState().data?.session.access_token).toBe(token)
    core.dispose()
  })

  test('dispose closes the client it created, never a caller-supplied one', () => {
    const owned = makeCore(mockAuthServer({}), { fetchOnInit: false })
    const ownedClose = vi.spyOn(owned.client, 'close')
    owned.dispose()
    expect(ownedClose).toHaveBeenCalledTimes(1)

    const client = new BackendAuthClient({
      url: AUTH_URL,
      fetch: mockAuthServer({}) as unknown as typeof fetch,
    })
    const suppliedClose = vi.spyOn(client, 'close')
    new ReactiveAuth({ client, fetchOnInit: false }).dispose()
    expect(suppliedClose).not.toHaveBeenCalled()
  })

  test('refetch clears the loading flags and reports a retryable error when fetch rejects', async () => {
    // BackendAuthClient.getSession only wraps AuthError into { error }; a raw fetch
    // rejection (network TypeError) is re-thrown. refetch must catch it so
    // isPending/isRefetching clear, and must report it, or the settled state is
    // indistinguishable from signed out.
    const thrown = new TypeError('network down')
    const fetchImpl = vi.fn(async () => {
      throw thrown
    })
    const core = makeCore(fetchImpl as unknown as Mock, { fetchOnInit: false })

    const result = await core.refetch()

    expect(result.isPending).toBe(false)
    expect(result.isRefetching).toBe(false)
    expect(result.data).toBeNull()
    expect(isAuthRetryableFetchError(result.error)).toBe(true)
    expect(result.error?.status).toBe(0)
    expect(result.error?.message).toBe('network down')
    expect(result.error?.cause).toBe(thrown)
    expect(core.getState()).toBe(result)
    core.dispose()
  })

  test('the mount-time refetch reports a rejecting fetch without an unhandled rejection', async () => {
    // fetchOnInit fires `void this.refetch()`; a rejecting fetch must not escape,
    // and the store must carry the failure rather than a signed-out shape.
    const rejections: unknown[] = []
    const onRejection = (e: PromiseRejectionEvent) => rejections.push(e.reason)
    window.addEventListener('unhandledrejection', onRejection)
    const fetchImpl = vi.fn(async () => {
      throw new TypeError('network down')
    })
    const core = makeCore(fetchImpl as unknown as Mock) // fetchOnInit defaults to true

    await tick()
    await tick()

    expect(core.getState().isPending).toBe(false)
    expect(isAuthRetryableFetchError(core.getState().error)).toBe(true)
    expect(rejections).toHaveLength(0)
    window.removeEventListener('unhandledrejection', onRejection)
    core.dispose()
  })

  test.each([
    ['an Error', new RangeError('bad state'), 'bad state'],
    ['a non-Error value', 'bad state', 'bad state'],
    // String() throws for both: refetch must still clear its flags and not reject.
    ['a null-prototype object', Object.create(null), '[object Object]'],
    [
      'a value whose message getter throws',
      {
        get message(): string {
          throw new Error('getter')
        },
      },
      '[object Object]',
    ],
  ])(
    'refetch wraps any other thrown value (%s) in an AuthUnknownError',
    async (_kind, thrown, message) => {
      const fetchImpl = vi.fn(async () => {
        throw thrown
      })
      const core = makeCore(fetchImpl as unknown as Mock, { fetchOnInit: false })

      const { data, error, isPending, isRefetching } = await core.refetch()

      expect(isPending).toBe(false)
      expect(isRefetching).toBe(false)
      expect(data).toBeNull()
      expect(error).toBeInstanceOf(AuthUnknownError)
      expect((error as AuthUnknownError).originalError).toBe(thrown)
      expect(error?.cause).toBe(thrown)
      expect(error?.message).toBe(message)
      core.dispose()
    }
  )

  test.each(['TimeoutError', 'AbortError'])(
    'refetch reports a custom fetch that fails with %s as retryable',
    async (name) => {
      const thrown = new DOMException('no response', name)
      const fetchImpl = vi.fn(async () => {
        throw thrown
      })
      const core = makeCore(fetchImpl as unknown as Mock, { fetchOnInit: false })

      const { error } = await core.refetch()

      expect(isAuthRetryableFetchError(error)).toBe(true)
      expect(error?.status).toBe(0)
      expect(error?.message).toBe('no response')
      expect(error?.cause).toBe(thrown)
      core.dispose()
    }
  )

  test('refetch reports a fetch TypeError from another realm as retryable', async () => {
    // Where fetch comes from another realm (a sandboxed test environment such as Jest's, or an
    // iframe), a real offline rejection is a TypeError from that realm: it fails `instanceof Error` here.
    const thrown = runInNewContext('new TypeError("fetch failed")') as TypeError
    expect(thrown).not.toBeInstanceOf(Error)
    const fetchImpl = vi.fn(async () => {
      throw thrown
    })
    const core = makeCore(fetchImpl as unknown as Mock, { fetchOnInit: false })

    const { error } = await core.refetch()

    expect(isAuthRetryableFetchError(error)).toBe(true)
    expect(error?.message).toBe('fetch failed')
    expect(error?.cause).toBe(thrown)
    core.dispose()
  })

  test('a refetch that fails while signed in keeps the session and sets the error', async () => {
    // The JWT has already expired, so the second getSession goes to the network
    // (BackendAuthClient._isExpired) instead of returning the cached session.
    const token = makeJwt({ sub: 'u1', exp: Math.floor(Date.now() / 1000) - 1 })
    let offline = false
    const fetchImpl = vi.fn(async (url: unknown) => {
      if (offline) {
        throw new TypeError('network down')
      }
      const path = String(url)
      if (path.endsWith('/token')) {
        return jsonResponse({ token })
      }
      if (path.endsWith('/get-session')) {
        return jsonResponse({
          session: { id: 's1', userId: 'u1' },
          user: { id: 'u1', email: 'a@example.com' },
        })
      }
      throw new Error(`unexpected request to ${path}`)
    })
    const core = makeCore(fetchImpl as unknown as Mock, { fetchOnInit: false })
    const signedIn = await core.refetch()
    expect(signedIn.data?.session.access_token).toBe(token)
    expect(signedIn.error).toBeNull()

    offline = true
    const result = await core.refetch()

    expect(result.data).toBe(signedIn.data)
    expect(result.isRefetching).toBe(false)
    expect(isAuthRetryableFetchError(result.error)).toBe(true)
    core.dispose()
  })

  test('dispose cancels the mount-time fetch when disposed in the same tick', async () => {
    // Regression: the deferred initial refetch was not cancelled by dispose(),
    // so an instance constructed and torn down within the same tick (e.g. React
    // strict-mode double-mount) still issued a /token request after disposal.
    const fetchImpl = mockAuthServer({
      '/token': () => jsonResponse({ token: makeJwt({ sub: 'u1', exp: FUTURE_EXP }) }),
    })
    const core = makeCore(fetchImpl) // fetchOnInit defaults to true

    core.dispose() // before the macrotask fires
    await tick()
    await tick()

    // The cancelled timer means no network call and the store stays untouched.
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(core.getState().data).toBeNull()
    expect(core.getState().isPending).toBe(true)
  })
})
