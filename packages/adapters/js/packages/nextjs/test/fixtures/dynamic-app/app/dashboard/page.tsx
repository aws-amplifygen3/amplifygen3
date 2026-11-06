export const dynamic = "force-dynamic";

export default async function Dashboard() {
  const time = new Date().toISOString();
  return (
    <main>
      <h1>Dashboard</h1>
      <p data-testid="dynamic-marker">Dynamic page rendered at: {time}</p>
      <a href="/">Home</a>
    </main>
  );
}
