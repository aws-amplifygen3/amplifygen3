import adapter from "@aws-amplifygen3/adapter-sveltekit";
import { sveltekit } from "@sveltejs/kit/vite";
export default {
  plugins: [
    sveltekit({
      adapter: adapter(),
      paths: { base: process.env.TEST_BASE || "", relative: false },
    }),
  ],
};
