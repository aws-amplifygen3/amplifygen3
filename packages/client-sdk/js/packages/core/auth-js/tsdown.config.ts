import { defineConfig } from 'tsdown'

// Multi-entry dual (ESM + CJS) build. Each entry below is a public subpath declared in
// package.json `exports`; named entries give predictable output filenames
// (dist/<name>.mjs/.cjs + dist/<name>.d.mts/.d.cts) that the exports map points at.
//
// `react` is an optional peer dependency, so it stays external (never bundled);
// tsdown externalizes package.json deps/peerDeps by default, listed here for clarity.
//
// `better-auth` is the exception: it is BUNDLED (noExternal) rather than externalized.
// better-auth 1.7.7 ships its client subpaths as ESM-only (`exports["./client"]` has no
// `require` condition -> resolves to `index.mjs`), so leaving it external makes the CJS
// build emit `require("better-auth/client")` against an ES module, which every CommonJS
// consumer (Jest, and @aws-amplifygen3/backend-client-js's own CJS entry) then fails to load with
// "Must use import to load ES Module". Bundling it (and its transitive ESM-only deps)
// into auth-js's own CJS/ESM output makes the artifact self-contained, so no consumer
// ever requires better-auth's .mjs at runtime -- the root fix, vs. per-consumer jest transforms.
// test/bundle-consistency.test.ts fails the build if either format stops bundling it.
export default defineConfig({
  entry: {
    index: 'src/index.ts',
    client: 'src/client/index.ts',
    react: 'src/react/index.ts',
    server: 'src/server/index.ts',
    core: 'src/core/index.ts',
    adapters: 'src/adapters/index.ts',
  },
  format: ['cjs', 'esm'],
  dts: true,
  sourcemap: true,
  clean: true,
  outDir: 'dist',
  external: ['react'],
  noExternal: [/^better-auth(\/|$)/],
  fixedExtension: true,
  hash: false,
  // ES2022 keeps class private fields native. Down-levelled, the bundled better-call's
  // `#hiddenStack` becomes a WeakMap and `super(...)` moves into an arrow function, which
  // Next.js 15.5 `next build --turbopack` rewrites into a plain function: the browser chunk
  // then fails to parse ("'super' keyword unexpected here") and the page never hydrates.
  // Metro (React Native) runs its own Babel transform over node_modules, so Hermes is unaffected.
  // test/bundle-consistency.test.ts fails the build if the pattern comes back.
  target: 'es2022',
})
