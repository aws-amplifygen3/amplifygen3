import { defineConfig } from "astro/config";
import { amplifyAdapter } from "@aws-amplifygen3/adapter-astro/integration";

// ISR fixture: on-demand rendered app (Astro >= 7.0.0) with no customer
// `cache.provider`. The Amplify adapter should detect the supported version,
// see no existing provider, and configure the Amplify cache provider itself.
export default defineConfig({
  output: "server",
  adapter: amplifyAdapter(),
});
