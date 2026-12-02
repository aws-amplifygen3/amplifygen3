import adapter from "@aws-amplifygen3/adapter-sveltekit";
import { sveltekit } from "@sveltejs/kit/vite";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [
    sveltekit({
      adapter: adapter(),
      paths: { base: process.env.TEST_BASE || "/app" },
      prerender: { entries: ["*", "/sitemap.xml"] },
    }),
  ],
});
