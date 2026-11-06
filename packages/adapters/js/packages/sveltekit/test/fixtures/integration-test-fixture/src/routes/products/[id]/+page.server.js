export const prerender = false;

// ISR-style caching: opt this SSR response into edge caching by emitting a
// Cache-Control directive (s-maxage + stale-while-revalidate). the CDN/edge cache
// Cache serves it as an incrementally-regenerated response.
export function load({ params, setHeaders }) {
  setHeaders({
    "cache-control": "public, s-maxage=60, stale-while-revalidate=600",
  });
  return { id: params.id, renderedAt: new Date().toISOString() };
}
