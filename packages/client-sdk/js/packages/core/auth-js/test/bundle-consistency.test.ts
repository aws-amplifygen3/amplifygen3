/**
 * Build-time guard for how `tsdown.config.ts` treats better-auth.
 *
 * better-auth and its ESM-only client deps are bundled (`noExternal`) into BOTH the CJS and
 * the ESM build. Two properties follow, and nothing else fails the build if either regresses:
 *
 * 1. Neither format loads them at runtime. A CJS entry that `require()`s one of them fails
 *    under Jest, Metro/Hermes and @aws-amplifygen3/backend-client-js's own CJS entry ("Must use import to
 *    load ES Module"), and an ESM entry that imports them while the CJS one inlines them
 *    means the two formats ship different better-auth code.
 * 2. The inlined copy is the declared one. `dependencies` keeps an exact `better-auth` pin so
 *    SBOM/CVE tooling can see it; the version installed at build time (the code that got
 *    inlined) must equal that pin, or the declaration misreports what ships.
 */
import { readdirSync } from 'fs'
import { readFileSync } from 'fs'
import { join } from 'path'
import { describe } from 'vitest'
import { expect } from 'vitest'
import { it } from 'vitest'

const PKG_ROOT = join(__dirname, '..')
const DIST = join(PKG_ROOT, 'dist')

// The ESM-only packages tsdown inlines with better-auth (`noExternal` in tsdown.config.ts).
// A better-auth upgrade that brings in another ESM-only dependency adds it here.
const BUNDLED = /^(better-auth|@better-auth\/[^/]+|nanostores)(\/|$)/

// Every module specifier a built JS file loads at runtime.
const SPECIFIER = /(?:\brequire\(\s*|\bimport\(\s*|\bfrom\s*|\bimport\s+)["']([^"']+)["']/g

function runtimeSpecifiers(file: string): string[] {
  const code = readFileSync(join(DIST, file), 'utf8')
  return [...code.matchAll(SPECIFIER)].map((m) => m[1])
}

const builtJs = readdirSync(DIST).filter((f) => /\.(cjs|mjs)$/.test(f))

describe('better-auth bundling', () => {
  it('has both a CJS and an ESM build to inspect', () => {
    expect(builtJs.some((f) => f.endsWith('.cjs'))).toBe(true)
    expect(builtJs.some((f) => f.endsWith('.mjs'))).toBe(true)
  })

  it.each(builtJs)('%s does not load better-auth or its ESM-only deps at runtime', (file) => {
    expect(runtimeSpecifiers(file).filter((s) => BUNDLED.test(s))).toEqual([])
  })

  it('bundles the exact better-auth version declared in dependencies', () => {
    const pkg = JSON.parse(readFileSync(join(PKG_ROOT, 'package.json'), 'utf8'))
    const declared: string = pkg.dependencies['better-auth']
    expect(declared).toMatch(/^\d+\.\d+\.\d+$/)

    const installed = JSON.parse(
      readFileSync(join(PKG_ROOT, 'node_modules', 'better-auth', 'package.json'), 'utf8')
    ).version
    expect(installed).toBe(declared)
  })
})

describe('class syntax a bundler can keep', () => {
  // `super(...)` inside an arrow function is what a down-levelled private class field becomes
  // (`var _super = (...args) => (super(...args), ...)`). It is valid JavaScript, but Next.js
  // 15.5 `next build --turbopack` rewrites the arrow into a plain function, where `super` is a
  // syntax error, so the browser chunk fails to parse. tsdown.config.ts `target` keeps it out.
  const SUPER_IN_ARROW = /=>\s*\(?\s*super\s*\(/

  it.each(builtJs)('%s calls super() only directly in a constructor', (file) => {
    const code = readFileSync(join(DIST, file), 'utf8')
    expect(code).not.toMatch(SUPER_IN_ARROW)
  })
})
