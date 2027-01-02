/** @type {import('next').NextConfig} */
module.exports = {
  adapterPath: "@aws-amplifygen3/adapter-nextjs",
  generateBuildId: () => "next-isr-fallback-fixture-build",
  outputFileTracingRoot: __dirname,
};
