import { unstable_cache } from "next/cache";

// Incremental Static Regeneration: statically generated and revalidated every
// 30 seconds. `revalidate` makes the response carry the ISR Cache-Control
// directives (s-maxage / stale-while-revalidate). The tagged `unstable_cache`
// read associates cache tags with the entry (x-next-cache-tags), which the
// Amplify cache handler sanitizes and re-emits as x-amplify-cache-tags.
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
        Statically generated and revalidated every 30 seconds via ISR.
      </p>
      <p>
        <strong>Generated at:</strong> <code>{generatedAt}</code>
      </p>
      <a href="/">Home</a>
    </section>
  );
}
