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
