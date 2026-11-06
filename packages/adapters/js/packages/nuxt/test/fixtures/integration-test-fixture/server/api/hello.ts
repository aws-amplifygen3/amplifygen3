// Server-rendered API route (Nitro event handler). Exercises the compute
// target for a non-page server route.
export default defineEventHandler(() => {
  return { message: "hello", renderedAt: new Date().toISOString() };
});
