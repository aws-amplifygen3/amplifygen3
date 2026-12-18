/**
 * The default token-mode store (lib/token-mode.ts `DefaultJarStore`) when neither localStorage
 * nor the chunked cookies can hold the jar: a write keeps it in memory for the page, with one
 * warning, instead of throwing out of sign-in.
 */
import { afterEach } from 'vitest'
import { describe } from 'vitest'
import { expect } from 'vitest'
import { test } from 'vitest'
import { vi } from 'vitest'

import type { CookieIO } from '../../src/lib/session-cookie'
import { CHUNK_LENGTH } from '../../src/lib/session-cookie'
import { CookieStorage } from '../../src/lib/session-cookie'
import { MAX_CHUNKS } from '../../src/lib/session-cookie'
import { DefaultJarStore } from '../../src/lib/token-mode'
import { survivesLoad } from '../../src/lib/token-mode'

const KEY = 'k:session'

/** A cookie jar in memory; `dropWrites` makes it ignore every write, as a browser blocking them. */
function fakeCookies(dropWrites = false): { io: CookieIO; cookies: Map<string, string> } {
  const cookies = new Map<string, string>()
  return {
    cookies,
    io: {
      get: (name) => cookies.get(name),
      set: (batch) => {
        if (dropWrites) return
        for (const c of batch) {
          if (c.options.maxAge > 0) cookies.set(c.name, c.value)
          else cookies.delete(c.name)
        }
      },
    },
  }
}

/** A localStorage that is full: every write throws, as a browser's quota error does. */
function fullStorage(initial: Record<string, string> = {}): Storage {
  const items = new Map(Object.entries(initial))
  return {
    get length() {
      return items.size
    },
    clear: () => items.clear(),
    key: (i) => [...items.keys()][i] ?? null,
    getItem: (k) => items.get(k) ?? null,
    removeItem: (k) => void items.delete(k),
    setItem: () => {
      throw new DOMException('quota exceeded', 'QuotaExceededError')
    },
  }
}

/** A jar too large for every chunk the cookie store allows. */
const tooLarge = JSON.stringify({ cache: 'x'.repeat(MAX_CHUNKS * CHUNK_LENGTH) })
/** A jar that fits the chunked cookies but not one cookie. */
const chunked = JSON.stringify({ cache: 'x'.repeat(2 * CHUNK_LENGTH) })

afterEach(() => vi.restoreAllMocks())

describe('DefaultJarStore with no room in localStorage or the cookies', () => {
  test.each([
    ['a full localStorage', fullStorage()],
    ['no localStorage', null],
  ])(
    'with %s, a jar too large for the cookies is kept in memory, with one warning',
    (_, overflow) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const { io, cookies } = fakeCookies()
      const store = new DefaultJarStore(new CookieStorage(io, false), overflow)

      expect(() => store.setItem(KEY, tooLarge)).not.toThrow()
      expect(store.getItem(KEY)).toBe(tooLarge)
      expect(cookies.size).toBe(0)
      store.setItem(KEY, tooLarge)
      expect(warn).toHaveBeenCalledTimes(1)
      expect(String(warn.mock.calls[0][0])).toMatch(/in memory for this page/)
    }
  )

  test('a later jar that fits the cookies replaces the memory copy, and removal clears both', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { io, cookies } = fakeCookies()
    const store = new DefaultJarStore(new CookieStorage(io, false), fullStorage())

    store.setItem(KEY, tooLarge)
    store.setItem(KEY, chunked)
    expect(store.getItem(KEY)).toBe(chunked)
    expect(cookies.size).toBeGreaterThan(1)

    store.setItem(KEY, tooLarge)
    store.removeItem(KEY)
    expect(store.getItem(KEY)).toBeNull()
    expect(cookies.size).toBe(0)
  })

  test('a jar that localStorage cannot take does not warn that it is kept in localStorage', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { io } = fakeCookies()
    const store = new DefaultJarStore(new CookieStorage(io, false), fullStorage())

    store.setItem(KEY, chunked)
    expect(store.getItem(KEY)).toBe(chunked)
    expect(warn).not.toHaveBeenCalled()
  })

  test('a jar the chunked cookies take replaces an older copy left in a full localStorage', () => {
    const { io } = fakeCookies()
    const overflow = fullStorage({ [KEY]: 'stale' })
    const store = new DefaultJarStore(new CookieStorage(io, false), overflow)

    store.setItem(KEY, chunked)
    expect(store.getItem(KEY)).toBe(chunked)
    expect(overflow.getItem(KEY)).toBeNull()
  })

  test('a jar whose cookie the browser drops, with localStorage full, is kept in memory over an older copy', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { io } = fakeCookies(true)
    const overflow = fullStorage({ [KEY]: 'stale' })
    const store = new DefaultJarStore(new CookieStorage(io, false), overflow)
    const fresh = JSON.stringify({ 'amplifygen3.session_token': { value: 'fresh' } })

    store.setItem(KEY, fresh)
    expect(store.getItem(KEY)).toBe(fresh)
    expect(overflow.getItem(KEY)).toBeNull()
    expect(warn).toHaveBeenCalledTimes(1)
  })

  test('a jar held in memory does not survive a page load, and one in the cookies does', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const dropped = new DefaultJarStore(new CookieStorage(fakeCookies(true).io, false), fullStorage())
    dropped.setItem(KEY, chunked)
    expect(survivesLoad(dropped)).toBe(false)
    dropped.removeItem(KEY)
    expect(survivesLoad(dropped)).toBe(true)

    const kept = new DefaultJarStore(new CookieStorage(fakeCookies().io, false), fullStorage())
    kept.setItem(KEY, chunked)
    expect(survivesLoad(kept)).toBe(true)
  })
})
