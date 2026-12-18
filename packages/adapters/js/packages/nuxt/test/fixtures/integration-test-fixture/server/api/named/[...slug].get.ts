// Named catch-all handler: Nitro's route is `/api/named/**:slug`. It sets a
// header that the `/api/**` route rule also sets; the handler's value wins.
export default defineEventHandler((event) => {
  setHeader(event, "x-route-origin", "handler");
  return { slug: getRouterParam(event, "slug"), query: getQuery(event) };
});
