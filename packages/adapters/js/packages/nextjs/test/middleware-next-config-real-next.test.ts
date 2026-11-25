import { describe, it, expect } from "vitest";
import { createRequire } from "node:module";
import { createHandler } from "../src/runtime/middleware-adapter.js";
import { withNextConfig } from "../src/runtime/i18n-middleware.js";

const require = createRequire(import.meta.url);
function loadNextInternals(): { adapter: any; NextResponse: any } | null {
  try {
    return {
      adapter: require("next/dist/server/web/adapter.js").adapter,
      NextResponse: require("next/dist/server/web/spec-extension/response.js")
        .NextResponse,
    };
  } catch {
    return null;
  }
}

const nextInternals = loadNextInternals();

const NEXT_CONFIG = {
  basePath: "/docs",
  i18n: { locales: ["en", "fr"], defaultLocale: "en" },
};

interface Seen {
  pathname: string;
  locale: string;
  basePath: string;
}

async function runThroughNext(
  path: string,
  nextConfig: Record<string, unknown> = NEXT_CONFIG,
): Promise<{
  seen: Seen;
  response: Response;
}> {
  const { adapter, NextResponse } = nextInternals!;
  let seen: Seen | undefined;
  const middleware = (arg: { request: unknown }) =>
    adapter({
      page: "/",
      request: arg.request,
      handler: (request: any) => {
        seen = {
          pathname: request.nextUrl.pathname,
          locale: request.nextUrl.locale,
          basePath: request.nextUrl.basePath,
        };
        const destination = request.nextUrl.clone();
        destination.pathname = "/internal";
        return NextResponse.rewrite(destination);
      },
    });
  const handler = createHandler(
    withNextConfig(middleware as any, nextConfig as any),
    { contract: "adapter" },
  );
  const response = await handler(new Request(`https://example.com${path}`));
  return { seen: seen!, response };
}

describe.skipIf(nextInternals === null)(
  "withNextConfig through Next's real middleware adapter",
  () => {
    it("gives the default locale and strips basePath for a path without a locale prefix", async () => {
      const { seen } = await runThroughNext("/docs/mw/x");
      expect(seen).toEqual({
        pathname: "/mw/x",
        locale: "en",
        basePath: "/docs",
      });
    });

    it("gives the locale from the path for a non default locale", async () => {
      const { seen } = await runThroughNext("/docs/fr/mw/x");
      expect(seen).toEqual({
        pathname: "/mw/x",
        locale: "fr",
        basePath: "/docs",
      });
    });

    it("puts the default locale on a rewrite built from nextUrl.clone() for a default locale request", async () => {
      const { response } = await runThroughNext("/docs/mw/x");
      expect(response.headers.get("x-amplify-middleware-req-uri")).toBe(
        "/docs/en/internal",
      );
    });

    it("keeps basePath and locale on a rewrite built from nextUrl.clone()", async () => {
      const { response } = await runThroughNext("/docs/fr/mw/x");
      expect(response.headers.get("x-amplify-middleware-req-uri")).toBe(
        "/docs/fr/internal",
      );
    });

    describe("with trailingSlash", () => {
      const TRAILING_SLASH_CONFIG = { ...NEXT_CONFIG, trailingSlash: true };

      it("gives the default locale and strips basePath for a path with a trailing slash", async () => {
        const { seen } = await runThroughNext(
          "/docs/mw/x/",
          TRAILING_SLASH_CONFIG,
        );
        expect(seen).toEqual({
          pathname: "/mw/x/",
          locale: "en",
          basePath: "/docs",
        });
      });

      it("keeps basePath, locale and the trailing slash on a rewrite built from nextUrl.clone()", async () => {
        const { response } = await runThroughNext(
          "/docs/fr/mw/x/",
          TRAILING_SLASH_CONFIG,
        );
        expect(response.headers.get("x-amplify-middleware-req-uri")).toBe(
          "/docs/fr/internal/",
        );
      });

      it("puts the default locale on a rewrite built from nextUrl.clone()", async () => {
        const { response } = await runThroughNext(
          "/docs/mw/x/",
          TRAILING_SLASH_CONFIG,
        );
        expect(response.headers.get("x-amplify-middleware-req-uri")).toBe(
          "/docs/en/internal/",
        );
      });
    });
  },
);
