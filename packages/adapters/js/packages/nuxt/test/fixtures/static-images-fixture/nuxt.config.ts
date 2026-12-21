export default defineNuxtConfig({
  compatibilityDate: "2024-11-01",
  srcDir: ".",
  app: { baseURL: process.env.TEST_BASE || "/" },
  modules: ["@aws-amplifygen3/adapter-nuxt/module"],
  image: { ipx: { baseURL: process.env.TEST_IMAGE_ENDPOINT || undefined } },
  nitro: {
    preset: "@aws-amplifygen3/adapter-nuxt/nitro.config",
    static: process.env.TEST_NITRO_STATIC === "1" ? true : undefined,
    prerender: {
      routes: [
        "/",
        ...(process.env.TEST_IMAGE_ENDPOINT
          ? [
              `${process.env.TEST_IMAGE_ENDPOINT}/w_640&f_png/sample.png`,
              `${process.env.TEST_IMAGE_ENDPOINT}/w_1280&f_png/sample.png`,
            ]
          : []),
      ],
    },
  },
});
