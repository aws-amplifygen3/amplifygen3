import { defineConfig } from "astro/config";
import { amplifyAdapter } from "@aws-amplifygen3/adapter-astro/integration";

// `middlewareMode: "edge"` deploys middleware as its own compute, consulted by the
// router before it resolves a route — so it also intercepts prerendered pages.
export default defineConfig({
  output: "server",
  adapter: amplifyAdapter({ middlewareMode: "edge" }),
});
