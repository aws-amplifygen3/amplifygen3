import type { APIRoute } from "astro";

export const prerender = false;

export const GET: APIRoute = ({ locals, request }) =>
  new Response(
    JSON.stringify({
      locals,
      transport: request.headers.has("amplify-astro-locals")
        ? "LEAKED"
        : "clean",
    }),
    { headers: { "content-type": "application/json" } },
  );
