/** @type {import('next').NextConfig} */
module.exports = {
  // See ../integration-test-fixture: built by the OpenNext-based adapter CLI.
  output: "standalone",
  generateBuildId: () => "opennext-redirect-params-fixture-build",
  outputFileTracingRoot: __dirname,
  eslint: { ignoreDuringBuilds: true },

  // Locale-aware redirects get the internal locale param as their first key.
  i18n: { locales: ["en", "fr"], defaultLocale: "en" },

  async redirects() {
    return [
      { source: "/old/:slug", destination: "/new/:slug", permanent: true },
      // Optional param, reordered: without it Next.js answers 500.
      {
        source: "/r/combo/:a/:b?",
        destination: "/products/:b/:a",
        permanent: false,
      },
      // Repeated optional param before another param.
      {
        source: "/r/rest/:a/:b*",
        destination: "/products/:b*/:a",
        permanent: false,
      },
      // Optional param in the query.
      {
        source: "/r/q/:a/:b?",
        destination: "/products/:a?x=:b",
        permanent: false,
      },
      {
        source: "/r/hash/:id",
        destination: "/products/1#h-:id",
        permanent: true,
      },
      // A param taken from `has`: Next.js applies it in the compute.
      {
        source: "/via",
        destination: "/products/:ref",
        has: [{ type: "query", key: "ref" }],
        permanent: false,
      },
      { source: "/old-home", destination: "/", permanent: true },
    ];
  },
};
