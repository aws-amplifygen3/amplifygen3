export default defineNuxtConfig({
  compatibilityDate: "2024-11-01",
  pages: false,
  app: { baseURL: process.env.TEST_BASE || "/app/" },
  nitro: {
    preset: "@aws-amplifygen3/adapter-nuxt/nitro.config",
    prerender: { crawlLinks: false, routes: ["/", "/prerendered"] },
  },
});
