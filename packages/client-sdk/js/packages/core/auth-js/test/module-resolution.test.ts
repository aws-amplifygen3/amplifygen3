/**
 * Module-resolution guard for the `exports` map.
 *
 * auth-js's `tsdown` dual build (ESM + CJS) plus its `package.json` `exports`
 * map are what make the documented clean subpath specifiers
 * (`@aws-amplifygen3/auth-js`, `/client`, `/react`, `/server`, `/core`)
 * resolve. Before that landed the package shipped only legacy `main`/`module`
 * with no `exports`, so a consumer copy-pasting the README examples hit
 * ERR_MODULE_NOT_FOUND. This test proves each documented subpath resolves the
 * way Node itself resolves it -- once under ESM (`import.meta.resolve`) and once
 * under CJS (`require.resolve`) -- so the README table and examples can never
 * silently drift from what the package actually exposes again.
 *
 * Resolution is checked with real child Node processes (not the test runner's resolver) so
 * the assertion reflects genuine native-Node behavior against the built `dist/`.
 */
import { execFileSync } from 'child_process'
import { existsSync } from 'fs'
import { readFileSync } from 'fs'
import { join } from 'path'
import { describe } from 'vitest'
import { expect } from 'vitest'
import { it } from 'vitest'

const PKG_ROOT = join(__dirname, '..')

// Every documented public subpath and the built entry it must resolve to.
const SUBPATHS: ReadonlyArray<{ specifier: string; base: string }> = [
  { specifier: '@aws-amplifygen3/auth-js', base: 'index' },
  { specifier: '@aws-amplifygen3/auth-js/client', base: 'client' },
  { specifier: '@aws-amplifygen3/auth-js/react', base: 'react' },
  { specifier: '@aws-amplifygen3/auth-js/server', base: 'server' },
  { specifier: '@aws-amplifygen3/auth-js/core', base: 'core' },
]

/** Resolve `specifier` in a child Node process the way Node natively would. */
function resolveIn(mode: 'esm' | 'cjs', specifier: string): string {
  if (mode === 'esm') {
    const code = `console.log(await import.meta.resolve(${JSON.stringify(specifier)}))`
    return execFileSync(process.execPath, ['--input-type=module', '--eval', code], {
      cwd: PKG_ROOT,
      encoding: 'utf8',
    }).trim()
  }
  const code = `console.log(require.resolve(${JSON.stringify(specifier)}))`
  return execFileSync(process.execPath, ['--input-type=commonjs', '--eval', code], {
    cwd: PKG_ROOT,
    encoding: 'utf8',
  }).trim()
}

describe('auth-js exports map', () => {
  // The build (`tsdown`) is what emits dist/; in the gate `gate:build` runs before
  // `gate:test`, and run alone `test` needs a prior `build`. Fail loudly if dist
  // is absent rather than silently passing a resolution check that never ran.
  it('has a built dist/ to resolve against', () => {
    expect(existsSync(join(PKG_ROOT, 'dist', 'index.mjs'))).toBe(true)
  })

  it.each(SUBPATHS)('resolves $specifier under native ESM', ({ specifier, base }) => {
    const resolved = resolveIn('esm', specifier)
    expect(resolved).toContain(`dist/${base}.mjs`)
    expect(existsSync(new URL(resolved))).toBe(true)
  })

  it.each(SUBPATHS)('resolves $specifier under native CJS', ({ specifier, base }) => {
    const resolved = resolveIn('cjs', specifier)
    expect(resolved).toContain(`dist/${base}.cjs`)
    expect(existsSync(resolved)).toBe(true)
  })
})

// TypeScript on `"moduleResolution": "node"` ignores `exports` and reads `typesVersions`
// instead; @aws-amplifygen3/db-js typechecks that way against `/server`.
describe('auth-js typesVersions', () => {
  const pkg = JSON.parse(readFileSync(join(PKG_ROOT, 'package.json'), 'utf8'))
  const subpaths = Object.keys(pkg.exports)
    .filter((k) => k !== '.' && !k.includes('*') && k !== './package.json')
    .map((k) => k.slice(2))

  it.each(subpaths)('maps ./%s to its built CJS declarations', (subpath) => {
    expect(pkg.typesVersions['*'][subpath]).toEqual([`./dist/${subpath}.d.cts`])
    expect(existsSync(join(PKG_ROOT, 'dist', `${subpath}.d.cts`))).toBe(true)
  })

  it('maps no subpath the exports map does not declare', () => {
    expect(Object.keys(pkg.typesVersions['*']).sort()).toEqual([...subpaths].sort())
  })
})
