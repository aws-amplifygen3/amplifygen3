import { defineMiddleware } from "astro:middleware";
export const onRequest = defineMiddleware((context, next) => {
  if (context.url.pathname.startsWith("/address")) {
    context.locals.middlewareAddress = context.clientAddress;
  }
  return next();
});
