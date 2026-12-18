import { defineConfig } from "astro/config";
import amplify from "@aws-amplifygen3/adapter-astro";
export default defineConfig({
  output: "server",
  adapter: amplify({
    middlewareMode: process.env.TEST_MIDDLEWARE_MODE || "classic",
  }),
});
