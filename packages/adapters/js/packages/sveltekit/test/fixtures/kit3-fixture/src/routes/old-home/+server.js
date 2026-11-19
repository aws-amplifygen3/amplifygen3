import { redirect } from "@sveltejs/kit";

// Redirect route: /old-home -> / with a 308 permanent redirect.
export function GET() {
  redirect(308, "/");
}
