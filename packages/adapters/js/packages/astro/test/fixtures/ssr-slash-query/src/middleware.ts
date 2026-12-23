import { defineMiddleware } from "astro:middleware";

export const onRequest = defineMiddleware(async (context, next) => {
  const path = context.url.pathname;
  const response = await next();
  response.headers.set("x-query-fixture", "middleware");
  response.headers.set("x-query-middleware-path", encodeURIComponent(path));
  return response;
});
