/** @type {import('next').NextConfig} */
module.exports = {
  // The OpenNext-based Amplify adapter is a post-build tool: `@aws-amplifygen3/adapter-nextjs`
  // is a CLI that runs `next build` itself, then transforms the standalone
  // output into the `.amplify/` bundle. Standalone output is required.
  output: "standalone",
  generateBuildId: () => "opennext-fixture-build",
  outputFileTracingRoot: __dirname,

  // Minimal fixture: skip the default lint step (no ESLint config is shipped).
  eslint: { ignoreDuringBuilds: true },

  async redirects() {
    return [
      { source: "/old-home", destination: "/", permanent: true },
      { source: "/promo", destination: "/products/1", permanent: false },
    ];
  },

  async rewrites() {
    return [{ source: "/rewritten-ssr", destination: "/ssr" }];
  },
};
