'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { test } = require('node:test')
const { PACKAGES, publicReadme, repositoryLocation } = require('./pack-registry-tarballs')

const REPO = 'https://github.com/aws-amplifygen3/amplifygen3'
const OPTIONS = {
  siblings: new Map([
    ['auth-js', '@aws-amplifygen3/auth-js'],
    ['db-js', '@aws-amplifygen3/db-js'],
  ]),
  repository: { url: REPO, directory: 'packages/client-sdk/js/packages/core/db-js' },
}

test('a sibling README link becomes its registry page', () => {
  assert.equal(
    publicReadme('see [`auth`](../auth-js/README.md#install).', OPTIONS),
    'see [`auth`](https://www.npmjs.com/package/@aws-amplifygen3/auth-js).'
  )
})

test('anchors and absolute URLs are kept', () => {
  const md = '[a](#usage) [b](https://example.com/x) [c](mailto:x@example.com)'
  assert.equal(publicReadme(md, OPTIONS), md)
})

test('LICENSE and NOTICE name the shipped file', () => {
  assert.equal(
    publicReadme('[`../../../LICENSE`](../../../LICENSE), [NOTICE](../../../NOTICE)', OPTIONS),
    '`LICENSE`, `NOTICE`'
  )
})

test('another relative link becomes its repository URL', () => {
  const base = `${REPO}/blob/main/packages/client-sdk/js`
  assert.equal(
    publicReadme(
      '[`src/`](./src/) [e](./src/lib/errors.ts) [t](../../../docs/TESTING.md#unit)',
      OPTIONS
    ),
    `[\`src/\`](${REPO}/tree/main/packages/client-sdk/js/packages/core/db-js/src) ` +
      `[e](${base}/packages/core/db-js/src/lib/errors.ts) ` +
      `[t](${base}/docs/TESTING.md#unit)`
  )
})

test('a link to an unpublished package, outside the repository, or a relative image throws', () => {
  assert.throws(
    () => publicReadme('[x](../examples/README.md)', OPTIONS),
    /not a published package/
  )
  assert.throws(
    () => publicReadme('[x](../../../../../../../x.md)', OPTIONS),
    /outside the repository/
  )
  assert.throws(() => publicReadme('![x](./diagram.png)', OPTIONS), /relative source/)
})

test('the repository location comes from package.json', () => {
  assert.deepEqual(
    repositoryLocation({
      name: 'x',
      repository: { url: `git+${REPO}.git`, directory: 'packages/x' },
    }),
    { url: REPO, directory: 'packages/x' }
  )
  assert.throws(() => repositoryLocation({ name: 'x' }), /repository\.url/)
})

// Each published README is the package's own, whole, and every link into the
// repository resolves to a file that exists.
test('every published README is shipped whole, its repository links resolving', () => {
  const root = path.join(__dirname, '..')
  const repoRoot = path.join(root, '..', '..', '..')
  const read = (dir, file) => fs.readFileSync(path.join(root, dir, file), 'utf8')
  const pkgs = PACKAGES.map((p) => ({ dir: p.dir, pkg: JSON.parse(read(p.dir, 'package.json')) }))
  const siblings = new Map(pkgs.map(({ dir, pkg }) => [path.basename(dir), pkg.name]))
  for (const { dir, pkg } of pkgs) {
    const repository = repositoryLocation(pkg)
    assert.equal(path.join(repoRoot, repository.directory), path.join(root, dir), dir)
    const readme = read(dir, 'README.md')
    const out = publicReadme(readme, { siblings, repository })
    assert.equal(out.split('\n').length, readme.split('\n').length, dir)
    for (const [, target] of out.matchAll(/\]\(([^)]+)\)/g)) {
      if (target.startsWith('#')) continue
      assert.match(target, /^[a-z][a-z0-9+.-]*:/i, `${dir}: relative link ${target}`)
      const prefix = new RegExp(`^${REPO}/(?:blob|tree)/main/`)
      if (prefix.test(target)) {
        const file = target.replace(prefix, '').replace(/#.*$/, '')
        assert.ok(fs.existsSync(path.join(repoRoot, file)), `${dir}: ${target} does not exist`)
      }
    }
  }
})
