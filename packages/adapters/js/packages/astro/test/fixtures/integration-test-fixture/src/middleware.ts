import { defineMiddleware } from "astro:middleware";

// Runtime rewrite: a request to /rewritten is served the content of
// /internal/rewritten-target without changing the browser URL.
export const onRequest = defineMiddleware((context, next) => {
  if (context.url.pathname === "/rewritten") {
    return context.rewrite("/internal/rewritten-target");
  }
  return next();
});
