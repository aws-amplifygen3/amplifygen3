export default defineNuxtConfig({
  compatibilityDate: "2024-11-01",
  srcDir: ".",
  modules: ["@aws-amplifygen3/adapter-nuxt/module"],
  image: process.env.TEST_CUSTOM_SCREENS
    ? { screens: { small: 320, large: 640, wide: 1024 } }
    : {},
  routeRules: { "/**": { headers: { "cache-control": "no-store" } } },
  nitro: { preset: "@aws-amplifygen3/adapter-nuxt/nitro.config" },
});
