import { redirect } from "@sveltejs/kit";
import { base } from "$app/paths";
export async function handle({ event, resolve }) {
  if (event.url.pathname === `${base}/account`) {
    if (event.cookies.get("fixture-session") !== "yes")
      redirect(303, `${base}/login`);
    const response = await resolve(event);
    response.headers.set("cache-control", "private, no-store");
    return response;
  }
  return resolve(event);
}
