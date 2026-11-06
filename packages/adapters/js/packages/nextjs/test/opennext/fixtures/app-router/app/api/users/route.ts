const users = [
  { id: 1, name: "Alice" },
  { id: 2, name: "Bob" },
];

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const limit = Number(searchParams.get("limit")) || users.length;
  return Response.json(users.slice(0, limit));
}
