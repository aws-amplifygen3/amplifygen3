export default defineNuxtConfig({
  compatibilityDate: "2024-11-01",
  srcDir: ".",
  modules: ["@aws-amplifygen3/adapter-nuxt/module"],
  image: {
    screens:
      process.env.TEST_SCREENS === "default"
        ? undefined
        : process.env.TEST_SCREENS === "override"
          ? { sm: 500, icon: 40 }
          : { small: 320, large: 640, wide: 1024 },
  },
  nitro: { preset: "@aws-amplifygen3/adapter-nuxt/nitro.config" },
});
