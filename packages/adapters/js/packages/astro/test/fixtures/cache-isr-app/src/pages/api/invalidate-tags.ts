import type { APIContext } from "astro";

// On-demand endpoint that triggers a tag-based invalidation. The Amplify cache
// provider's invalidate() maps `{ tags }` to the ResetCache API
// (POST /runtime/reset-cache, hard purge).
export const prerender = false;

export async function GET(context: APIContext): Promise<Response> {
  const url = new URL(context.request.url);
  const tagsParam = url.searchParams.get("tags");
  const tags = tagsParam ? tagsParam.split(",") : ["products"];

  await context.cache.invalidate({ tags });

  return new Response(JSON.stringify({ invalidated: { tags } }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}
