export default defineNuxtConfig({
  compatibilityDate: "2024-11-01",
  pages: false,
  app: { baseURL: process.env.TEST_BASE || "/" },
  nitro: {
    preset:
      process.env.REPRO_PRESET || "@aws-amplifygen3/adapter-nuxt/nitro.config",
    prerender: {
      routes: [
        "/plain/[tag]",
        "/plain/café",
        "/config/caf%C3%A9",
        "/cors/[tag]",
        "/cors/café",
        "/cors/space name",
        "/cors/file*.html",
        "/cors/plus+name",
        "/isr/[tag]",
        "/swr/[tag]",
        "/exact/[tag]",
        "/custom/[tag]",
      ],
    },
  },
  routeRules: {
    "/cors/**": { cors: true },
    "/isr/**": { isr: 60 },
    "/swr/**": { swr: 30 },
    "/exact/[tag]": { cors: true, headers: { "x-spelling": "raw" } },
    "/custom/**": {
      cors: true,
      headers: { "cache-control": "private, max-age=5" },
    },
  },
});
