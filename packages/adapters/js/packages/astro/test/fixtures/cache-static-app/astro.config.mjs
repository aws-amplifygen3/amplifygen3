import { defineConfig } from "astro/config";
import { amplifyAdapter } from "@aws-amplifygen3/adapter-astro/integration";

// Static-only variant: all routes are prerendered and no route opts into ISR
// caching. The Amplify adapter (Astro >= 7.0.0) must not require the cache
// provider runtime module in the compute output for a static-only build.
export default defineConfig({
  output: "static",
  adapter: amplifyAdapter(),
});
