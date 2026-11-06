import { unstable_cache } from "next/cache";

// Incremental Static Regeneration: the page is statically generated and
// revalidated every 30 seconds. `revalidate` makes the response carry the
// ISR Cache-Control directives (s-maxage / stale-while-revalidate), and the
// tagged `unstable_cache` read makes Next.js associate cache tags with the
// cached entry (surfaced via x-next-cache-tags), which the Amplify cache
// handler sanitizes and re-emits as x-amplify-cache-tags.
export const revalidate = 30;

const getCachedTimestamp = unstable_cache(
  async () => new Date().toISOString(),
  ["isr-timestamp"],
  { tags: ["isr-page", "isr-content"], revalidate: 30 },
);

export default async function IsrPage() {
  const generatedAt = await getCachedTimestamp();

  return (
    <section>
      <h1>ISR Page</h1>
      <p data-testid="isr-marker">
        This page is statically generated and revalidated every 30 seconds via
        Incremental Static Regeneration.
      </p>
      <p>
        <strong>Generated at:</strong> <code>{generatedAt}</code>
      </p>
    </section>
  );
}
