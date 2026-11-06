/** @type {import('next').NextConfig} */
module.exports = {
  output: "standalone",
  generateBuildId: () => "test-isr-build-id",
  outputFileTracingRoot: __dirname,
  eslint: { ignoreDuringBuilds: true },
  typescript: { ignoreBuildErrors: true },
};
