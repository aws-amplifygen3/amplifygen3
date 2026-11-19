// Force server-side rendering on every request (no prerender) -> compute route.
export const prerender = false;

export function load() {
  return { renderedAt: new Date().toISOString() };
}
