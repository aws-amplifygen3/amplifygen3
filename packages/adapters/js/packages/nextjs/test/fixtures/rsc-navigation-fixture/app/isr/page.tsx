export const revalidate = 60;

export default function Isr() {
  return (
    <main>
      <h1 data-testid="title">ISR</h1>
      <p>{new Date().toISOString()}</p>
    </main>
  );
}
