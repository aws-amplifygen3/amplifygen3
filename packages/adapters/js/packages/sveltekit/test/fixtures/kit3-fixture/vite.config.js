import adapter from "@aws-amplifygen3/adapter-sveltekit";
import { sveltekit } from "@sveltejs/kit/vite";
import { defineConfig } from "vite";

// SvelteKit 3 has no svelte.config.js: the adapter is passed to the sveltekit()
// plugin. `vite build` runs the adapter's `adapt` hook, which emits `.amplify/`.
export default defineConfig({
  plugins: [
    sveltekit({
      adapter: adapter(),
      appDir: process.env.TEST_APP_DIR || "_app",
      experimental: { remoteFunctions: true },
    }),
  ],
});
