/** @type {import('next').NextConfig} */
module.exports = {
  // The Amplify Next.js adapter is a published npm package. Next.js loads it via
  // `adapterPath` and calls its `onBuildComplete` hook at the end of
  // `next build`, which emits the `.amplify/` deployment bundle. No post-build
  // step is required — the adapter runs entirely through the integration.
  adapterPath: "@aws-amplifygen3/adapter-nextjs",

  // Deterministic build id so repeated builds produce comparable output.
  generateBuildId: () => "next-fixture-build",
  outputFileTracingRoot: __dirname,

  async redirects() {
    return [
      // Permanent redirect: exercises a 308 redirect.
      { source: "/old-home", destination: "/", permanent: true },
      // Temporary redirect: exercises a 307 redirect.
      { source: "/promo", destination: "/products/1", permanent: false },
      // Path param plus a query of its own: exercises merging with the request's.
      {
        source: "/old-products/:id",
        destination: "/products/:id?ref=old",
        permanent: true,
      },
    ];
  },

  async rewrites() {
    return [
      // Rewrite: the URL stays /rewritten-ssr but content is served from the
      // SSR route /ssr, exercising a rewrite route target.
      { source: "/rewritten-ssr", destination: "/ssr" },
    ];
  },
};
