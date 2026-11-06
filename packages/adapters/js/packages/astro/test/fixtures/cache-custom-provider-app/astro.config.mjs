import { defineConfig } from "astro/config";
import { amplifyAdapter } from "@aws-amplifygen3/adapter-astro/integration";

// Custom-provider variant: the app already configures its own `cache.provider`
// (Astro >= 7.0.0). The Amplify adapter must detect the pre-existing provider and
// leave it unchanged — it must NOT override the customer's provider.
export default defineConfig({
  output: "server",
  adapter: amplifyAdapter(),
  cache: {
    provider: {
      entrypoint: "./custom-cache-provider.mjs",
      config: {},
    },
  },
});
