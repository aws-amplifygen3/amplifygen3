import { states } from "../lib/state.js";

export function GET({ url }) {
  return Response.json(states.get(url.searchParams.get("id")) ?? null);
}
