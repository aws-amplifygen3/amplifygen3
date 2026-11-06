// Fully dynamic page. Distinct from /ssr so the fixture exercises both a
// rewrite target (/ssr) and a plain dynamic route. No ISR headers.
export const dynamic = "force-dynamic";

export default async function DynamicPage() {
  const renderedAt = new Date().toISOString();
  return (
    <main>
      <h1>Dynamic Page</h1>
      <p data-testid="dynamic-marker">
        Fully dynamic page rendered at: {renderedAt}
      </p>
      <a href="/">Home</a>
    </main>
  );
}
