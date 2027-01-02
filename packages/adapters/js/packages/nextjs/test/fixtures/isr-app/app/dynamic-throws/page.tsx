// A dynamic page that always throws: its 500 must pass through untouched,
// since it has no prerender to fall back to.
export const dynamic = "force-dynamic";

export default async function DynamicThrowsPage(): Promise<never> {
  throw new Error("dynamic-throws: always fails");
}
