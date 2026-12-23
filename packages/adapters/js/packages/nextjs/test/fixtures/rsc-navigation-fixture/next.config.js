/** @type {import('next').NextConfig} */
module.exports = {
  // See ../integration-test-fixture: the published adapter, wired via adapterPath.
  adapterPath: "@aws-amplifygen3/adapter-nextjs",
  generateBuildId: () => "next-rsc-navigation-fixture-build",
  outputFileTracingRoot: __dirname,

  // The nextjs-integration workflow builds this app twice: as is, and with
  // these set, because the root page's URL differs under both.
  ...(process.env.RSC_FIXTURE_BASE_PATH && {
    basePath: process.env.RSC_FIXTURE_BASE_PATH,
  }),
  ...(process.env.RSC_FIXTURE_TRAILING_SLASH === "true" && {
    trailingSlash: true,
  }),
};
