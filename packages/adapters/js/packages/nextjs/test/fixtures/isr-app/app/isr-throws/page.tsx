import { PHASE_PRODUCTION_BUILD } from "next/constants";

// ISR page whose render succeeds at build time and throws at runtime, as when
// an upstream it reads is down (issue #153). On an edge miss the adapter must
// serve the build-time page instead of a 500.
export const revalidate = 60;

export default async function IsrThrowsPage() {
  if (process.env.NEXT_PHASE !== PHASE_PRODUCTION_BUILD) {
    throw new Error("isr-throws: upstream unavailable at runtime");
  }
  return (
    <section>
      <h1>ISR Throws Page</h1>
      <p data-testid="isr-throws-marker">Rendered at build time.</p>
    </section>
  );
}
