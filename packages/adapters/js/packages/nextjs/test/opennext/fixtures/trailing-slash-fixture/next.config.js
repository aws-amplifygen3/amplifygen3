/** @type {import('next').NextConfig} */
module.exports = {
  // See ../integration-test-fixture: built by the OpenNext-based adapter CLI.
  output: "standalone",
  generateBuildId: () => "opennext-trailing-slash-fixture-build",
  outputFileTracingRoot: __dirname,
  eslint: { ignoreDuringBuilds: true },

  // The case under test: addresses end with "/" (/about/).
  trailingSlash: true,
};
