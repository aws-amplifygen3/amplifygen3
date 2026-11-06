import { defineConfig } from "astro/config";
import { amplifyAdapter } from "@aws-amplifygen3/adapter-astro/integration";

// E2E ISR fixture: on-demand rendered app (Astro >= 7.0.0) with no customer
// `cache.provider`. At build time the Amplify adapter detects the supported
// version, sees no existing provider, and configures the Amplify cache provider.
// At runtime the provider:
//   - translates `Astro.cache.set({ maxAge, swr, tags })` into an edge
//     Cache-Control directive + the `x-amplify-cache-tags` header (setHeaders), and
//   - routes both `cache.invalidate({ tags })` and `cache.invalidate({ path })`
//     to the Amplify cache invalidation API (hard purge).
// The E2E test points AMPLIFY_DP_BASE_URL at a stub data-plane endpoint so the
// invalidation calls can be captured and asserted by tasks 9.2 / 9.3.
export default defineConfig({
  output: "server",
  adapter: amplifyAdapter(),
});
