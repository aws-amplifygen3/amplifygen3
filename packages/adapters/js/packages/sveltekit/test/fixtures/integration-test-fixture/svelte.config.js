import adapter from "@aws-amplifygen3/adapter-sveltekit";

// The Amplify SvelteKit adapter is a published npm package. `vite build` runs the
// adapter's `adapt` hook, which emits the `.amplify/` deployment bundle
// (deployment-manifest.json, static/, compute/default/).
/** @type {import('@sveltejs/kit').Config} */
export default {
  kit: {
    adapter: adapter(),
    appDir: process.env.TEST_APP_DIR || "_app",
    experimental: { remoteFunctions: true },
  },
};
