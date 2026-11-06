export const dynamic = "force-dynamic";

export default function DynamicPage() {
  return (
    <main>
      <h1>Dynamic Page</h1>
      <p>Always server-rendered: {new Date().toISOString()}</p>
    </main>
  );
}
