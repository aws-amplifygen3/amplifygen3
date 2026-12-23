import type { APIContext } from "astro";
export function GET({ clientAddress, locals }: APIContext) {
  return Response.json({
    address: clientAddress,
    middlewareAddress: locals.middlewareAddress,
  });
}
