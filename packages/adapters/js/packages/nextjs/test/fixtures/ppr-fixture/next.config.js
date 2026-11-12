/** @type {import('next').NextConfig} */
module.exports = {
  adapterPath: "@aws-amplifygen3/adapter-nextjs",
  generateBuildId: () => "next-ppr-fixture-build",
  outputFileTracingRoot: __dirname,
  // What create-next-app enables by default on Next.js 16: every page is
  // partially prerendered (a static shell with dynamic holes resumed per
  // request) unless it opts out.
  cacheComponents: true,
};
