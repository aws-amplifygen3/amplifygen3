import { revalidatePath, revalidateTag } from "next/cache";
import { NextRequest, NextResponse } from "next/server";

// On-demand revalidation endpoint. Exercises both tag- and path-based
// invalidation, which the Amplify cache handler maps to a ResetCache call
// against the data-plane API.
//
//   GET /api/revalidate?tag=product:1  -> revalidateTag("product:1")
//   GET /api/revalidate?path=/isr      -> revalidatePath("/isr")
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const tag = request.nextUrl.searchParams.get("tag");
  const path = request.nextUrl.searchParams.get("path");

  // Next.js >= 16.2 requires a cache-life profile argument for revalidateTag.
  if (tag) revalidateTag(tag, "max");
  if (path) revalidatePath(path);

  return NextResponse.json({
    revalidated: true,
    tag: tag ?? null,
    path: path ?? null,
    now: Date.now(),
  });
}
