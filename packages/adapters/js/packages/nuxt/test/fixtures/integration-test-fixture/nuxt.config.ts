// https://nuxt.com/docs/api/configuration/nuxt-config
export default defineNuxtConfig({
  compatibilityDate: "2024-11-01",
  nitro: {
    // The Amplify Nuxt adapter is a published npm package exposing its Nitro
    // preset at the `nitro.config` subpath. `nuxt build` runs the preset,
    // whose `compiled` hook emits `.amplify/deployment-manifest.json`.
    preset: "@aws-amplifygen3/adapter-nuxt/nitro.config",

    // Statically prerendered page. The Amplify preset detects prerendered pages
    // from nitro.prerender.routes (it deliberately does not honor
    // routeRules.*.prerender).
    prerender: {
      routes: ["/about", "/parameters/42"],
    },
  },
  routeRules: {
    // ISR: revalidate every 60s -> s-maxage=60 edge Cache-Control.
    "/products/**": { isr: 60 },
    // SWR: stale-while-revalidate caching for the blog index.
    "/blog": { swr: 300 },
    // Redirect: 307 to another route -> redirect route target.
    "/old-home": { redirect: "/" },
    "/promo": { redirect: { to: "/products/1", statusCode: 301 } },
    // Wildcard destinations must be expanded by Nitro, including the query.
    "/old-products/**": {
      redirect: { to: "/products/**", statusCode: 301 },
    },
    "/old-docs/**": { redirect: "https://example.com/docs/**" },
    // Custom response headers -> header route.
    "/headers": { headers: { "x-fixture-header": "nuxt" } },
    // Named route-rule segments also apply to statically served pages.
    "/parameters/:id": { headers: { "x-parameter-rule": "applied" } },
    // A header rule over the server handlers. A handler that sets the same
    // header itself keeps its own value (server/api/named/[...slug].get.ts).
    "/api/**": { headers: { "x-route-origin": "default-rule" } },
  },
  app: {
    baseURL: "/",
  },
});
