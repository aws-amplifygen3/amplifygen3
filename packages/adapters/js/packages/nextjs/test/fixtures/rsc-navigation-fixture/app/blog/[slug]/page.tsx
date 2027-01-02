export function generateStaticParams() {
  return [{ slug: "hello" }];
}

export default async function Post({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  return (
    <main>
      <h1 data-testid="title">Post {slug}</h1>
    </main>
  );
}
