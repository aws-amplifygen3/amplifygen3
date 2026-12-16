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
      // Path params: the router can only fill in $N capture references.
      {
        source: "/old-products/:id",
        destination: "/products/:id",
        permanent: true,
      },
      {
        source: "/catalog/:path*",
        destination: "/products/:path*",
        permanent: false,
      },
      {
        source: "/item/:id",
        destination: "/products/:id?from=:id",
        statusCode: 301,
      },
      // A param taken from `has`: Next.js applies it in the compute.
      {
        source: "/via",
        destination: "/products/:ref",
        has: [{ type: "query", key: "ref" }],
        permanent: false,
      },
    ];
  },

  async rewrites() {
    return [{ source: "/rewritten-ssr", destination: "/ssr" }];
  },
};
