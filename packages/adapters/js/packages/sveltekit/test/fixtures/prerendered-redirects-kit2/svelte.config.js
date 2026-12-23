import adapter from "@aws-amplifygen3/adapter-sveltekit";
export default {
  kit: { adapter: adapter(), paths: { base: process.env.TEST_BASE || "" } },
};
