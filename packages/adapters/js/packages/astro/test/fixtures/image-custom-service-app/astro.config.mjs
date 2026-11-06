import { defineConfig } from "astro/config";
import { amplifyAdapter } from "@aws-amplifygen3/adapter-astro/integration";

// An app that brings its own image service. The Amplify adapter must leave image
// handling entirely alone: no image service swap, no imageOptimization route,
// and no imageSettings in the manifest.
export default defineConfig({
  output: "server",
  adapter: amplifyAdapter(),
  image: {
    service: { entrypoint: "./src/my-image-service.mjs" },
  },
});
