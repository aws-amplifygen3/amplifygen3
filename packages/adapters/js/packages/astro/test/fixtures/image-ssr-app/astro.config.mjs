import { defineConfig } from "astro/config";
import { amplifyAdapter } from "@aws-amplifygen3/adapter-astro/integration";

export default defineConfig({
  output: "server",
  adapter: amplifyAdapter(),
  image: { domains: ["images.example.com"] },
});
