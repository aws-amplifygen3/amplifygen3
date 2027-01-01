import { defineConfig } from "astro/config";
import amplify from "@aws-amplifygen3/adapter-astro";
export default defineConfig({
  output: "server",
  base: process.env.TEST_BASE || "/docs",
  trailingSlash: process.env.TEST_TRAILING_SLASH || "ignore",
  adapter: amplify(),
});
