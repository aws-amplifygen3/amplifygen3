import { PHASE_PRODUCTION_BUILD } from "next/constants";

// Renders at build time and throws at runtime. revalidate is 60 so the test
// can see the fallback's edge lifetime capped at 30 seconds.
export const revalidate = 60;

export default async function IsrThrowsPage() {
  if (process.env.NEXT_PHASE !== PHASE_PRODUCTION_BUILD) {
    throw new Error("isr-throws: upstream unavailable at runtime");
  }
  return <h1>Rendered at build time</h1>;
}
