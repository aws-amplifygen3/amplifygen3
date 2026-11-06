import { defineConfig } from "astro/config";
import { amplifyAdapter } from "@aws-amplifygen3/adapter-astro/integration";

export default defineConfig({
  output: "server",
  adapter: amplifyAdapter(),
  trailingSlash: "always",
  image: {
    domains: ["images.example.com"],
    remotePatterns: [
      {
        protocol: "https",
        hostname: "**.cdn.example.com",
      },
    ],
  },
  redirects: {
    "/old-blog": "/blog/",
    "/legacy/[...slug]": "/archive/[...slug]",
  },
});
