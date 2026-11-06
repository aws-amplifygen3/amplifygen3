export default function Home() {
  return (
    <main>
      <h1>Static Home</h1>
      <p data-testid="static-marker">
        This page is fully static and rendered at build time.
      </p>
      <a href="/isr">ISR</a>
      <a href="/dynamic">Dynamic</a>
    </main>
  );
}
