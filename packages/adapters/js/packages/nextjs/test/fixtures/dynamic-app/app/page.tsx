import { Suspense } from "react";

async function ServerTimestamp() {
  const time = new Date().toISOString();
  return <p data-testid="server-time">Rendered at: {time}</p>;
}

export default function Home() {
  return (
    <main>
      <h1>Dynamic Home</h1>
      <p data-testid="ssr-marker">Server rendered content</p>
      <Suspense fallback={<p>Loading...</p>}>
        <ServerTimestamp />
      </Suspense>
      <a href="/dashboard">Dashboard</a>
    </main>
  );
}
