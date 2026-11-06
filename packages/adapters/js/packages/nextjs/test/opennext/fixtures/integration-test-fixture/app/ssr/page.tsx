// Server-side rendered on every request. Also the rewrite target for
// /rewritten-ssr.
export const dynamic = "force-dynamic";

export default async function SsrPage() {
  const renderedAt = new Date().toISOString();
  return (
    <main>
      <h1>SSR Page</h1>
      <p data-testid="ssr-marker">
        Server-rendered per request at: {renderedAt}
      </p>
      <a href="/">Home</a>
    </main>
  );
}
