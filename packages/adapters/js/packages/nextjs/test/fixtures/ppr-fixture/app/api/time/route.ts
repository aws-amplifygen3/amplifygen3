import { connection } from "next/server";

// Cache Components rejects the `dynamic` segment config (Next 16.4+);
// `connection()` is how a handler now says it renders per request.
export async function GET() {
  await connection();
  return Response.json({ now: Date.now() });
}
