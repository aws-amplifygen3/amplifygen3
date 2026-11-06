import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

/**
 * Test middleware exercising the three response shapes the Amplify middleware
 * adapter must translate:
 *   - /mw/redirect  → 307 redirect with Location
 *   - /mw/header    → next() with appended response header
 *   - /mw/cookie    → next() with Set-Cookie
 * Any other path falls through with a plain NextResponse.next().
 */
export function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;

  if (pathname === "/mw/redirect") {
    return NextResponse.redirect(new URL("/mw/redirected", request.url));
  }

  if (pathname === "/mw/header") {
    const res = NextResponse.next();
    res.headers.set("x-mw-test", "header-applied");
    return res;
  }

  if (pathname === "/mw/cookie") {
    const res = NextResponse.next();
    res.cookies.set("mw_cookie", "cookie-value");
    return res;
  }

  return NextResponse.next();
}

export const config = {
  matcher: ["/mw/:path*"],
};
