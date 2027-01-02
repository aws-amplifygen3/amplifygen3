import { PHASE_PRODUCTION_BUILD } from "next/constants";

// A dynamic ISR route: /posts/built is prerendered, any other slug is not.
// Both throw at runtime.
export const revalidate = 60;

export function generateStaticParams() {
  return [{ slug: "built" }];
}

export default async function PostPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  if (process.env.NEXT_PHASE !== PHASE_PRODUCTION_BUILD) {
    throw new Error(`posts/${slug}: upstream unavailable at runtime`);
  }
  return <h1>Post {slug} rendered at build time</h1>;
}
