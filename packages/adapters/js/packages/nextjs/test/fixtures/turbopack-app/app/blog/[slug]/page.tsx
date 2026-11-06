export const revalidate = 60;

export default async function BlogPost({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { slug } = await params;
  return (
    <main>
      <h1>Post: {slug}</h1>
      <p data-testid="blog-marker">Rendered at: {new Date().toISOString()}</p>
      <a href="/">Home</a>
    </main>
  );
}
