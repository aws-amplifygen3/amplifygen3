import { Suspense } from "react";

async function ServerTimestamp() {
  const time = new Date().toISOString();
  return <p data-testid="server-time">Rendered at: {time}</p>;
}

export default function Home() {
  return (
    <main>
      <h1>Home</h1>
      <p data-testid="ssr-marker">Server rendered content</p>
      <Suspense fallback={<p data-testid="suspense-fallback">Loading...</p>}>
        <ServerTimestamp />
      </Suspense>
    </main>
  );
}
