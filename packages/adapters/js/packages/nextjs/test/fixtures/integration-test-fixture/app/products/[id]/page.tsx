import { unstable_cache } from "next/cache";

// Dynamic-segment SSR page eligible for ISR. Each product is cached with a
// per-product tag so it can be individually revalidated on demand via the
// /api/revalidate route (revalidateTag).
export const revalidate = 60;

async function getProduct(id: string) {
  const load = unstable_cache(
    async () => ({ id, name: `Product ${id}`, at: new Date().toISOString() }),
    ["product", id],
    { tags: ["products", `product:${id}`], revalidate: 60 },
  );
  return load();
}

export default async function ProductPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const product = await getProduct(id);
  return (
    <main>
      <h1>{product.name}</h1>
      <p data-testid="product-marker">
        Server-rendered on demand and cached with tag <code>product:{id}</code>.
      </p>
      <p>
        <strong>Cached at:</strong> <code>{product.at}</code>
      </p>
      <a href="/">Home</a>
    </main>
  );
}
