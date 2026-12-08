export default defineNuxtConfig({
  compatibilityDate: "2024-11-01",
  pages: false,
  nitro: {
    preset: "@aws-amplifygen3/adapter-nuxt/nitro.config",
    // Concrete URLs that contain glob characters. Each must match itself only.
    prerender: {
      routes: ["/stars/file*.html", "/cors-stars/file*.html", "/wild/**"],
    },
  },
  routeRules: {
    "/cors-stars/**": { cors: true, headers: { "x-cors-region": "applied" } },
  },
});
