export async function GET() {
  return Response.json({ message: "hello" });
}

export async function POST(request: Request) {
  const body = await request.json();
  return Response.json({ echo: body }, { status: 201 });
}
