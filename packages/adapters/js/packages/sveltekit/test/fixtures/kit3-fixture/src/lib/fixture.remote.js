import { command, form, getRequestEvent, prerender, query } from "$app/server";

// Remote functions are served by SvelteKit under /<appDir>/remote/<id>.
export const echo = query("unchecked", async (value) => `query:${value}`);

export const record = command("unchecked", async (value) => {
  const { cookies } = getRequestEvent();
  return `command:${value}:cookie=${cookies.get("fixture") ?? "none"}`;
});

// Written to /<appDir>/remote/<hash>/buildInfo at build time.
export const buildInfo = prerender(async () => "prerendered remote");

export const greet = form("unchecked", async (data) => `form:${data.name}`);
