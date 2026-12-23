// A dynamic page that always throws: it has no prerender, so its 500 must
// pass through untouched.
export const dynamic = "force-dynamic";

export default async function DynamicThrowsPage(): Promise<never> {
  throw new Error("dynamic-throws: always fails");
}
