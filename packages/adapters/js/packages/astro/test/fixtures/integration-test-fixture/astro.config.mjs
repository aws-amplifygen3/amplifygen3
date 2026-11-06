import { defineConfig } from "astro/config";
import amplify from "@aws-amplifygen3/adapter-astro";

// The Amplify Astro adapter is a published npm package. `amplify()` hooks into the
// Astro build pipeline and, on Astro >= 7, configures the Amplify cache provider
// so that `Astro.cache.set()` emits edge ISR headers and `cache.invalidate()`
// routes to the Amplify cache invalidation API.
//
// Written exactly as the published README tells customers to write it — the
// default export from the package root — so this fixture fails if the shipped
// tarball loses either the default export or the root export condition.
export default defineConfig({
  output: "server",
  adapter: amplify(),
  redirects: {
    // Config-level redirects become redirect route targets in the manifest.
    "/old-home": "/",
    "/promo": "/products/1",
  },
});
