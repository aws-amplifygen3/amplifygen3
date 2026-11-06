import { sequence } from "astro/middleware";
import type { MiddlewareHandler } from "astro";

/** First in the chain: rewrites, so a later handler must see the NEW url. */
const chainFirst: MiddlewareHandler = (context, next) =>
  context.url.pathname === "/chain-rewrite" ? next("/routing-target") : next();

/** Second: records the url it was handed — proof the chain's context moved with it. */
const chainSecond: MiddlewareHandler = (context, next) => {
  context.locals.chain = context.url.pathname;
  return next();
};

const main: MiddlewareHandler = async (context, next) => {
  const { pathname } = context.url;

  if (pathname === "/blocked") {
    return new Response("BLOCKED-BY-MIDDLEWARE", { status: 403 });
  }
  if (pathname === "/redirect-test") {
    return context.redirect("/routing-target", 301);
  }
  if (pathname === "/rewrite-test") {
    return context.rewrite("/routing-target");
  }
  if (pathname === "/rewrite-request") {
    // A replacement Request: its headers must reach the render, not just its URL.
    return context.rewrite(
      new Request(new URL("/routing-target", context.url), {
        headers: {
          ...Object.fromEntries(context.request.headers),
          "x-auth": "injected",
        },
      }),
    );
  }

  // What middleware actually received of the body, reported on the response so a
  // deployment can be checked with curl rather than by reading compute logs.
  let bodyLength = -1;
  if (context.request.method === "POST") {
    bodyLength = (await context.request.clone().text()).length;
  }

  context.locals.stamp = `MW-RAN-${pathname}`;
  // Route metadata comes from the matched route, which only the build knows out here.
  context.locals.routeInfo = `${context.routePattern ?? "-"}|${JSON.stringify(
    context.params ?? {},
  )}|${context.isPrerendered ?? "-"}`;
  context.cookies.set("mw", "seen", { path: "/" });

  const response = await next();
  response.headers.set("x-mw-header", "applied");
  response.headers.set("x-mw-route", context.locals.routeInfo ?? "-");
  response.headers.set("x-mw-body-len", String(bodyLength));
  response.headers.set(
    "x-mw-content-length",
    context.request.headers.get("content-length") ?? "absent",
  );
  response.headers.append("set-cookie", "post-next=1; Path=/");
  return response;
};

export const onRequest = sequence(chainFirst, chainSecond, main);
