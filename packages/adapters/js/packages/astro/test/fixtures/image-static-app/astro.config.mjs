import { defineConfig } from "astro/config";
import { amplifyAdapter } from "@aws-amplifygen3/adapter-astro/integration";

// A fully static app. The Amplify image service is still registered, but nothing
// requests the image endpoint at runtime, so the manifest must carry no
// imageOptimization route and no imageSettings.
export default defineConfig({
  output: "static",
  adapter: amplifyAdapter(),
});
