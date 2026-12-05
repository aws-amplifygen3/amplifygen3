export const prerender = true;

export function entries() {
  return ["normal", "release(1)", "file*", "[slug]"].map((slug) => ({ slug }));
}

export function load({ params }) {
  return { slug: params.slug };
}
