// Fully static page: rendered at build time, no dynamic data. Served from the
// static asset target with no ISR Cache-Control or x-amplify-cache-tags header.
export default function Home() {
  return (
    <main>
      <h1>Static Home</h1>
      <p data-testid="static-marker">
        This page is fully static and rendered at build time.
      </p>
      <nav>
        <a href="/ssr">SSR</a>
        <a href="/isr">ISR</a>
        <a href="/dynamic">Dynamic</a>
        <a href="/products/1">Product 1</a>
      </nav>
    </main>
  );
}
