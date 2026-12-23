import type { MiddlewareHandler } from "astro";

// Sets locals on the SSR page and the endpoint, too-large locals on /too-big,
// and none anywhere else.
export const onRequest: MiddlewareHandler = (context, next) => {
  const { pathname } = context.url;
  if (pathname === "/ssr" || pathname === "/api/locals.json") {
    context.locals.user = { name: "ada", role: "reader" };
    context.locals.stamp = `MW-RAN-${pathname}`;
  } else if (pathname === "/too-big") {
    // Serializes to more than the 4,096 bytes the transport header may carry.
    context.locals.stamp = "x".repeat(5000);
  }
  return next();
};
