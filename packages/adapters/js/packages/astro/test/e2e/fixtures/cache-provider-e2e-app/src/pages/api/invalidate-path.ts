import type { APIContext } from "astro";

// On-demand endpoint that triggers a path-based invalidation. The Amplify cache
// provider's invalidate() maps `{ path }` to the ResetCache API
// (POST /runtime/reset-cache, hard purge) using the astro-path:{path} Path_Tag.
// The e2e suite hits this endpoint and asserts the stub cache API captured a
// ResetCache request carrying the deployment-identifying fields.
export const prerender = false;

export async function GET(context: APIContext): Promise<Response> {
  const url = new URL(context.request.url);
  const path = url.searchParams.get("path") ?? "/products/1";

  await context.cache.invalidate({ path });

  return new Response(JSON.stringify({ invalidated: { path } }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}
