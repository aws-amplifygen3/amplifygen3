import { Suspense } from "react";
import { headers } from "next/headers";

// The static shell: prerendered at build time.
export default function Home() {
  return (
    <main>
      <h1 data-testid="shell">PPR fixture</h1>
      <p>This paragraph is part of the prerendered shell.</p>
      <Suspense fallback={<p data-testid="hole-fallback">loading viewer…</p>}>
        <Viewer />
      </Suspense>
    </main>
  );
}

// The dynamic hole: reads request headers, so it postpones at build time and
// is resumed on every request from the postponed state.
async function Viewer() {
  const h = await headers();
  const ua = h.get("user-agent") ?? "unknown";
  return <p data-testid="hole">viewer: {ua}</p>;
}
