import { defineMiddleware } from "astro:middleware";

export const onRequest = defineMiddleware(async (context, next) => {
  // Add a custom header to all responses
  const response = await next();

  response.headers.set("x-custom-header", "amplify-integration-test");
  response.headers.set("x-request-url", context.url.pathname);

  return response;
});
