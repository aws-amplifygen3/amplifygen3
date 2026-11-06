export const prerender = false;

/** Echoes the body, so the render leg can be checked independently of middleware. */
export async function POST({ request }: { request: Request }) {
  return new Response(`HANDLER-SAW:${await request.text()}`, {
    status: 200,
    headers: { "content-type": "text/plain" },
  });
}
