export function GET({ url }) {
  return Response.json(
    globalThis.streamTestStates?.get(url.searchParams.get("id")) ?? null,
  );
}
