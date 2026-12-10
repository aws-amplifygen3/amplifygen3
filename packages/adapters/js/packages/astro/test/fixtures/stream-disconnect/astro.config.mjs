import { defineConfig } from "astro/config";
import amplify from "@aws-amplifygen3/adapter-astro";

export default defineConfig({
  output: "server",
  trailingSlash: "ignore",
  adapter: amplify(),
});
