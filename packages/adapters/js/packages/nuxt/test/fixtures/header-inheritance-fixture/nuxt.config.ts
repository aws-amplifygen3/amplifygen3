export default defineNuxtConfig({
  compatibilityDate: "2024-11-01",
  pages: false,
  app: { baseURL: process.env.TEST_BASE || "/" },
  nitro: {
    preset: "@aws-amplifygen3/adapter-nuxt/nitro.config",
    prerender: { routes: ["/catalog/special", "/reverse/special"] },
  },
  routeRules: {
    "/catalog/**": { headers: { "x-parent": "parent", "x-shared": "parent" } },
    "/catalog/special": {
      headers: { "x-child": "child", "x-shared": "child" },
    },
    "/reverse/special": {
      headers: { "x-child": "child", "x-shared": "child" },
    },
    "/reverse/**": { headers: { "x-parent": "parent", "x-shared": "parent" } },
  },
});
