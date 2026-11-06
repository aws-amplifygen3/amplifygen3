import { submitForm } from "./submit";

export default function ActionsPage() {
  return (
    <main>
      <h1>Server Actions</h1>
      <form action={submitForm}>
        <input type="text" name="name" defaultValue="test" />
        <button type="submit">Submit</button>
      </form>
      <p data-testid="actions-marker">Actions page rendered</p>
    </main>
  );
}
