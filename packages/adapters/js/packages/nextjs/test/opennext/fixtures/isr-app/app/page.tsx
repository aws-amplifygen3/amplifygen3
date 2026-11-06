export const revalidate = 60;

export default function Home() {
  return (
    <main>
      <h1>ISR Home Page</h1>
      <p>Rendered at: {new Date().toISOString()}</p>
    </main>
  );
}
