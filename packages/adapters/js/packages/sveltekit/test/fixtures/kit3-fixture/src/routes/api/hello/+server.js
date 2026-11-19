import { json } from "@sveltejs/kit";

// Server API route -> compute target.
export function GET() {
  return json({ message: "hello", renderedAt: new Date().toISOString() });
}
