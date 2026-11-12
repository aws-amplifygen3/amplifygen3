import { Suspense } from "react";
import { cookies } from "next/headers";

// A blog shape: static params prerendered, each with a dynamic hole. This is
// the layout a create-next-app blog on Next.js 16 produces.
export function generateStaticParams() {
  return [{ slug: "hello" }, { slug: "world" }];
}

export default async function Post({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  return (
    <article>
      <h1 data-testid="post">Post: {slug}</h1>
      <Suspense fallback={<p>…</p>}>
        <Session />
      </Suspense>
    </article>
  );
}

async function Session() {
  const c = await cookies();
  return (
    <p data-testid="session">session: {c.get("session")?.value ?? "none"}</p>
  );
}
