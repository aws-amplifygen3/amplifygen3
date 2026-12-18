// A healthy ISR page: its renders must be untouched.
export const revalidate = 60;

export default async function HealthyPage() {
  return <h1>Healthy page rendered</h1>;
}
