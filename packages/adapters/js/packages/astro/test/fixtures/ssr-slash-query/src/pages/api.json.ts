export function GET({ url }: { url: URL }) {
  return new Response(JSON.stringify({ query: url.search }), {
    headers: { "content-type": "application/json" },
  });
}
