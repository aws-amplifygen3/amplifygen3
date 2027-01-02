export default defineNuxtConfig({
  compatibilityDate: "2024-11-01",
  pages: false,
  runtimeConfig: {
    public: { imagesEnabled: process.env.TEST_BUILD_COMMAND !== "generate" },
  },
  modules: ["@aws-amplifygen3/adapter-nuxt/module"],
  amplify: { baseURL: process.env.TEST_IMAGE_ENDPOINT || undefined },
  app: { baseURL: process.env.TEST_BASE || "/app/" },
  nitro: {
    preset: "@aws-amplifygen3/adapter-nuxt/nitro.config",
    prerender: { crawlLinks: false, routes: ["/", "/prerendered"] },
  },
});
