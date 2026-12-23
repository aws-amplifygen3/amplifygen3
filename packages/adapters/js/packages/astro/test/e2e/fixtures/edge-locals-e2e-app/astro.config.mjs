import { defineConfig } from "astro/config";
import { amplifyAdapter } from "@aws-amplifygen3/adapter-astro/integration";

// Edge middleware fixture: middleware runs in its own compute ahead of routing and
// hands `Astro.locals` to the render compute as a signed request header.
export default defineConfig({
  output: "server",
  adapter: amplifyAdapter({ middlewareMode: "edge" }),
});
