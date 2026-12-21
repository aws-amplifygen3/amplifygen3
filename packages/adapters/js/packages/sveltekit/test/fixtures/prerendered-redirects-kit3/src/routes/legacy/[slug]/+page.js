import { redirect } from "@sveltejs/kit";
import { resolve } from "$app/paths";
export const prerender = true;
export function entries() {
  return ["normal", "space name", "release(1)"].map((slug) => ({ slug }));
}
export function load() {
  redirect(307, resolve("/new"));
}
