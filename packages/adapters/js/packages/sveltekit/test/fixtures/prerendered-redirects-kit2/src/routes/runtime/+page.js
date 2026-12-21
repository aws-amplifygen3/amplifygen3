import { redirect } from "@sveltejs/kit";
import { base } from "$app/paths";
export const prerender = false;
export function load() {
  redirect(302, `${base}/new`);
}
