import { redirect } from "@sveltejs/kit";
import { resolve } from "$app/paths";
export const prerender = false;
export function load() {
  redirect(302, resolve("/new"));
}
