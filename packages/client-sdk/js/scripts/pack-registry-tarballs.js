'use strict'
/**
 * Packs the publishable SDK packages into registry-ready npm tarballs under
 * build/registry-tarballs/, already carrying the versions they are published
 * under, so a registry only has to upload them as-is. Each is published under
 * its workspace package name.
 *
 * Per package, in dependency order:
 *   1. Stage dist/ (minus sourcemaps and tsbuildinfo), LICENSE, the root
 *      NOTICE (attributions for code bundled into dist/), and the package's own
 *      README with its relative links rewritten (publicReadme).
 *   2. Drop the `sourceMappingURL` comments in dist/ that point at the stripped
 *      maps.
 *   3. Write a package.json carrying the workspace package's own version, with
 *      workspace dependencies pinned to the siblings' packed versions.
 *   4. Fail on ANY internal reference (assertNoInternalRefs): an internal npm
 *      scope would break `npm install` or an import at runtime, and an internal
 *      host or name must not reach the public registry.
 *   5. `npm pack` it.
 * Then writes manifest.json listing every tarball with its sha256.
 */
const { execFileSync } = require('child_process')
const crypto = require('crypto')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { loadInternalRefMatcher } = require('./internal-refs')

const ROOT = path.join(__dirname, '..')
const OUT_DIR = path.join(ROOT, 'build', 'registry-tarballs')

// Dependency order: a package may only depend on entries above it.
const PACKAGES = [
  {
    dir: 'packages/core/auth-js',
    description: 'Authentication client for backends: sign-in flows, sessions, and React bindings.',
  },
  {
    dir: 'packages/core/db-js',
    description:
      'Short-lived Postgres credentials for a backend branch, for server-side drivers and ORMs.',
  },
  {
    dir: 'packages/core/postgrest-js',
    description: 'PostgREST query builder for the backend data API.',
  },
  {
    dir: 'packages/core/backend-client-js',
    description:
      'Client SDK for backends: one client for auth and the PostgREST-compatible data API.',
  },
]

// package.json fields carried over from the workspace package verbatim.
// Everything else (scripts, devDependencies, ...) is dropped.
const KEPT_FIELDS = [
  'license',
  'homepage',
  'bugs',
  'repository',
  'type',
  'main',
  'module',
  'types',
  'exports',
  'sideEffects',
  'engines',
  'peerDependencies',
  'peerDependenciesMeta',
]

const DROPPED_SUFFIXES = ['.map', '.tsbuildinfo']
const REWRITTEN_SUFFIXES = ['.js', '.cjs', '.mjs', '.d.ts', '.d.cts', '.d.mts']

function walkFiles(dir) {
  const out = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walkFiles(full))
    else if (entry.isFile()) out.push(full)
  }
  return out.sort()
}

// A trailing `//# sourceMappingURL=...` or `/*# sourceMappingURL=... */` line.
const SOURCEMAP_COMMENT = /\n?\/[/*][#@] sourceMappingURL=[^\n]*$/gm

/** Remove sourcemap comments, whose `.map` targets are not staged. */
function stripSourcemapComments(stageDir) {
  for (const file of walkFiles(stageDir)) {
    if (!REWRITTEN_SUFFIXES.some((s) => file.endsWith(s))) continue
    const before = fs.readFileSync(file, 'utf8')
    const after = before.replace(SOURCEMAP_COMMENT, '')
    if (after !== before) fs.writeFileSync(file, after)
  }
}

// Null in the open-source export, which has no internal references to check for.
const INTERNAL_REFS = loadInternalRefMatcher()

/** Fail if any staged file still carries an internal reference: an internal-scope
 *  import or dependency with no public counterpart (e.g. a workspace package that
 *  is not in PACKAGES), which registry consumers cannot resolve, or an internal
 *  host or name in a comment or string that reached dist/. Runs on the final tree,
 *  package.json included, so it also catches dependencies. */
function assertNoInternalRefs(stageDir, name) {
  if (INTERNAL_REFS === null) return
  const found = []
  for (const file of walkFiles(stageDir)) {
    const hits = INTERNAL_REFS.find(fs.readFileSync(file, 'latin1'))
    if (hits.length > 0)
      found.push(
        `  ${path.relative(stageDir, file)}: ${[...new Set(hits.map((h) => `${h.why}: ${h.match}`))].join(', ')}`
      )
  }
  if (found.length > 0) {
    throw new Error(
      `${name} still carries internal references, which must not reach the public registry.\n` +
        `Bundle or rename an internal-scope dependency (and add it to PACKAGES), or drop the reference:\n` +
        found.join('\n')
    )
  }
}

function buildPackageJson(src, spec, version, packedVersions) {
  const out = { name: src.name, version, description: spec.description }
  for (const field of KEPT_FIELDS) {
    if (src[field] !== undefined) out[field] = src[field]
  }
  const deps = {}
  for (const [name, range] of Object.entries(src.dependencies ?? {})) {
    if (!range.startsWith('workspace:')) {
      deps[name] = range
      continue
    }
    const pinned = packedVersions[name]
    if (!pinned) {
      throw new Error(`${src.name} depends on ${name}, which is not packed before it in PACKAGES`)
    }
    deps[name] = pinned
  }
  if (Object.keys(deps).length > 0) out.dependencies = deps
  return out
}

function stage(spec, pkg, siblings, stageDir) {
  const pkgDir = path.join(ROOT, spec.dir)
  const distDir = path.join(pkgDir, 'dist')
  if (!fs.existsSync(distDir)) {
    throw new Error(`${spec.dir}/dist is missing; run the build first`)
  }
  fs.cpSync(distDir, path.join(stageDir, 'dist'), {
    recursive: true,
    filter: (p) => !DROPPED_SUFFIXES.some((s) => p.endsWith(s)),
  })
  const license = fs.existsSync(path.join(pkgDir, 'LICENSE'))
    ? path.join(pkgDir, 'LICENSE')
    : path.join(ROOT, 'LICENSE')
  if (fs.existsSync(license)) fs.copyFileSync(license, path.join(stageDir, 'LICENSE'))
  fs.copyFileSync(path.join(ROOT, 'NOTICE'), path.join(stageDir, 'NOTICE'))
  const readme = fs.readFileSync(path.join(pkgDir, 'README.md'), 'utf8')
  fs.writeFileSync(
    path.join(stageDir, 'README.md'),
    publicReadme(readme, { siblings, repository: repositoryLocation(pkg) })
  )
}

// An inline Markdown link `[text](target)`; the target has no spaces or parens.
const MARKDOWN_LINK = /(!?)\[((?:[^\]\\]|\\.)*)\]\(([^()\s]+)\)/g
const ABSOLUTE = /^[a-z][a-z0-9+.-]*:/i

/** Where the package lives in the public repository, from its package.json
 *  `repository`: the GitHub URL (`git+https://github.com/<owner>/<repo>.git`)
 *  and the package's `directory` in it. */
function repositoryLocation(pkg) {
  const repo = pkg.repository
  const match = /^(?:git\+)?(https:\/\/github\.com\/[^/]+\/[^/]+?)(?:\.git)?$/.exec(repo?.url ?? '')
  if (!match || !repo.directory) {
    throw new Error(
      `${pkg.name}: package.json needs repository.url on github.com and repository.directory`
    )
  }
  return { url: match[1], directory: repo.directory }
}

/** The package's own README, as published. Its relative links point into the
 *  repository, which the tarball does not carry: a link to a sibling's README
 *  becomes that package's registry page, a link to LICENSE or NOTICE names the
 *  file the tarball carries at its root, and any other relative link becomes
 *  its URL on the repository's default branch, which `homepage` also points
 *  at. An in-page anchor or an absolute URL is kept.
 *  Throws on a relative image, a sibling link to a package not in PACKAGES, or
 *  a link that leaves the repository, since none has a public counterpart.
 *  `siblings` maps each packed package's directory name to its package name. */
function publicReadme(readme, { siblings, repository }) {
  return readme.replace(MARKDOWN_LINK, (whole, bang, text, target) => {
    if (target.startsWith('#') || ABSOLUTE.test(target)) return whole
    if (bang) {
      throw new Error(`a README image has a relative source, which is not published: ${whole}`)
    }
    const sibling = /^\.\.\/([^/]+)\/README\.md(#.*)?$/.exec(target)
    if (sibling) {
      const name = siblings.get(sibling[1])
      if (!name) throw new Error(`a README links to ${target}, which is not a published package`)
      return `[${text}](https://www.npmjs.com/package/${name})`
    }
    const shipped = /(?:^|\/)(LICENSE|NOTICE)$/.exec(target)
    if (shipped) return `\`${shipped[1]}\``
    const [file, anchor = ''] = target.split(/(?=#)/)
    const resolved = path.posix.join(repository.directory, file)
    if (resolved === '..' || resolved.startsWith('../')) {
      throw new Error(`a README links to ${target}, which is outside the repository`)
    }
    const kind = resolved.endsWith('/') ? 'tree' : 'blob'
    return `[${text}](${repository.url}/${kind}/main/${resolved.replace(/\/$/, '')}${anchor})`
  })
}

/** npm's own tarball name for a scoped package: `@scope/name` -> `scope-name-<version>.tgz`.
 *  Computed rather than read from `npm pack --json`, whose `filename` keeps
 *  the `@scope/` prefix on some npm versions. */
function tarballName(name, version) {
  return `${name.replace(/^@/, '').replace('/', '-')}-${version}.tgz`
}

function npmPack(stageDir, expected) {
  execFileSync('npm', ['pack', `--pack-destination=${OUT_DIR}`, stageDir], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
    env: {
      ...process.env,
      npm_config_cache: path.join(os.tmpdir(), 'registry-tarballs-npm-cache'),
      npm_config_update_notifier: 'false',
      npm_config_fund: 'false',
    },
  })
  if (!fs.existsSync(path.join(OUT_DIR, expected))) {
    throw new Error(`npm pack did not produce ${expected} in ${OUT_DIR}`)
  }
  return expected
}

function main() {
  const sources = PACKAGES.map((spec) => ({
    spec,
    pkg: JSON.parse(fs.readFileSync(path.join(ROOT, spec.dir, 'package.json'), 'utf8')),
  }))
  const siblings = new Map(sources.map(({ spec, pkg }) => [path.basename(spec.dir), pkg.name]))
  fs.rmSync(OUT_DIR, { recursive: true, force: true })
  fs.mkdirSync(OUT_DIR, { recursive: true })
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'registry-tarballs-'))
  const packedVersions = {}
  const manifest = []
  try {
    for (const { spec, pkg } of sources) {
      const stageDir = path.join(scratch, pkg.name.replace('/', '__'))
      fs.mkdirSync(stageDir)
      stage(spec, pkg, siblings, stageDir)
      stripSourcemapComments(stageDir)

      const writePkg = (version) =>
        fs.writeFileSync(
          path.join(stageDir, 'package.json'),
          JSON.stringify(buildPackageJson(pkg, spec, version, packedVersions), null, 2) + '\n'
        )
      const version = pkg.version
      if (!version) throw new Error(`${spec.dir}/package.json has no version`)
      writePkg(version)
      assertNoInternalRefs(stageDir, pkg.name)

      const file = npmPack(stageDir, tarballName(pkg.name, version))
      const sha256 = crypto
        .createHash('sha256')
        .update(fs.readFileSync(path.join(OUT_DIR, file)))
        .digest('hex')
      packedVersions[pkg.name] = version
      manifest.push({ name: pkg.name, version, file, sha256 })
      console.log(`packed ${pkg.name}@${version} -> ${file}`)
    }
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true })
  }
  fs.writeFileSync(
    path.join(OUT_DIR, 'manifest.json'),
    JSON.stringify({ packages: manifest }, null, 2) + '\n'
  )
}

if (require.main === module) main()

module.exports = { PACKAGES, publicReadme, repositoryLocation }
