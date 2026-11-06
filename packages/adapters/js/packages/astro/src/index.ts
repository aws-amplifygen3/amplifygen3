// Customer-facing entry point. The DEFAULT export is the canonical way to use
// this package — `import amplify from '@aws-amplifygen3/adapter-astro'`, then
// `adapter: amplify()` in astro.config.mjs, and Astro invokes our hooks during
// `astro build`. That is the shape every first-party Astro adapter ships
// (`@astrojs/node`, `@astrojs/vercel`, `@astrojs/cloudflare`), so a config
// moving between hosts only changes the module specifier.
//
// `amplifyAdapter` stays exported as a named alias of the same function for
// configs written before the default export existed.
//
// We keep this entry point's static import surface minimal so that
// loading `@aws-amplifygen3/adapter-astro` from a strict ESM module loader (such
// as Vite's SSR config evaluator, which loads `astro.config.mjs`) does
// not transitively pull in heavy static imports. Notably, a static chain
// into @aws-amplifygen3/deployment-manifest triggers a JSON-import attribute error
// under Vite's strict loader; the integration defers deployment-manifest
// loading until adapter-runtime via dynamic import().
export {
  default,
  amplifyAdapter,
  type AmplifyAdapterOptions,
} from "./integration.js";
export type * from "./types/astro_types.js";
