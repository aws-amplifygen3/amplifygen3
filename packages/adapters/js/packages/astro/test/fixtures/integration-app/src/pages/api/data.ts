import type { APIRoute } from "astro";

export const GET: APIRoute = async ({ request }) => {
  return new Response(
    JSON.stringify({
      message: "hello from SSR API",
      url: request.url,
      timestamp: Date.now(),
    }),
    {
      status: 200,
      headers: { "Content-Type": "application/json" },
    },
  );
};
