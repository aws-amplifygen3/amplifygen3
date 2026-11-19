/** @type {import('next').NextConfig} */
module.exports = {
  // See ../integration-test-fixture: the published adapter, wired via adapterPath.
  adapterPath: "@aws-amplifygen3/adapter-nextjs",
  generateBuildId: () => "next-trailing-slash-fixture-build",
  outputFileTracingRoot: __dirname,

  // The case under test: addresses end with "/" (/about/).
  trailingSlash: true,
};
