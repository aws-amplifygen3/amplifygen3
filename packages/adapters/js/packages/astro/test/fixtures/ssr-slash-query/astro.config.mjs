import { defineConfig } from "astro/config";
import amplify from "@aws-amplifygen3/adapter-astro";

export default defineConfig({
  output: "server",
  adapter: amplify({
    middlewareMode: process.env.TEST_MIDDLEWARE_MODE || "classic",
  }),
  trailingSlash: process.env.TEST_SLASH || "always",
  base: process.env.TEST_BASE || "/",
  redirects: { "/legacy": { status: 302, destination: "/search" } },
});
