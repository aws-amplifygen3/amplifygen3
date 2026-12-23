/**
 * `redirects` entries from `.next/routes-manifest.json` as Next.js 15.5.15
 * writes them (`loadCustomRoutes` + `buildCustomRoute` with the `/_next`
 * restricted path), for no config, `basePath: "/docs"` and
 * `i18n: { locales: ["en", "fr"] }`. Internal (trailing-slash) entries omitted.
 */
import type { RoutesManifestRedirect } from "../../../src/opennext/adapter/types.js";

export const NEXT15_REDIRECTS: RoutesManifestRedirect[] = [
  {
    source: "/old/:slug",
    destination: "/new/:slug",
    regex: "^(?!/_next)/old(?:/([^/]+?))(?:/)?$",
    statusCode: 308,
  },
  {
    source: "/a/:path*",
    destination: "/b/:path*",
    regex: "^(?!/_next)/a(?:/((?:[^/]+?)(?:/(?:[^/]+?))*))?(?:/)?$",
    statusCode: 307,
  },
  {
    source: "/c/:path+",
    destination: "/d/:path+",
    regex: "^(?!/_next)/c(?:/((?:[^/]+?)(?:/(?:[^/]+?))*))(?:/)?$",
    statusCode: 301,
  },
  {
    source: "/e/:id?",
    destination: "/f/:id?",
    regex: "^(?!/_next)/e(?:/([^/]+?))?(?:/)?$",
    statusCode: 308,
  },
  {
    source: "/g/:x/:y",
    destination: "/h/:y/:x?z=:x",
    regex: "^(?!/_next)/g(?:/([^/]+?))(?:/([^/]+?))(?:/)?$",
    statusCode: 308,
  },
  {
    source: "/num/:id(\\d{1,})",
    destination: "/n/:id",
    regex: "^(?!/_next)/num(?:/(\\d{1,}))(?:/)?$",
    statusCode: 308,
  },
  {
    source: "/un/(.*)",
    destination: "/u",
    regex: "^(?!/_next)/un(?:/(.*))(?:/)?$",
    statusCode: 308,
  },
  {
    source: "/ext/:x",
    destination: "https://ex.com:8443/:x",
    regex: "^(?!/_next)/ext(?:/([^/]+?))(?:/)?$",
    statusCode: 308,
  },
  {
    source: "/hh/:x",
    destination: "/ii/:x",
    regex: "^(?!/_next)/hh(?:/([^/]+?))(?:/)?$",
    statusCode: 308,
  },
  {
    source: "/nb/:x",
    destination: "/nb2/:x",
    regex: "^(?!/_next)/nb(?:/([^/]+?))(?:/)?$",
    statusCode: 308,
  },
  {
    source: "/loc/:x",
    destination: "/loc2/:x",
    regex: "^(?!/_next)/loc(?:/([^/]+?))(?:/)?$",
    statusCode: 308,
  },
  {
    source: "/docs/old/:slug",
    destination: "/docs/new/:slug",
    regex: "^(?!/docs/_next)/docs/old(?:/([^/]+?))(?:/)?$",
    statusCode: 308,
  },
  {
    source: "/docs/a/:path*",
    destination: "/docs/b/:path*",
    regex: "^(?!/docs/_next)/docs/a(?:/((?:[^/]+?)(?:/(?:[^/]+?))*))?(?:/)?$",
    statusCode: 307,
  },
  {
    source: "/docs/c/:path+",
    destination: "/docs/d/:path+",
    regex: "^(?!/docs/_next)/docs/c(?:/((?:[^/]+?)(?:/(?:[^/]+?))*))(?:/)?$",
    statusCode: 301,
  },
  {
    source: "/docs/e/:id?",
    destination: "/docs/f/:id?",
    regex: "^(?!/docs/_next)/docs/e(?:/([^/]+?))?(?:/)?$",
    statusCode: 308,
  },
  {
    source: "/docs/g/:x/:y",
    destination: "/docs/h/:y/:x?z=:x",
    regex: "^(?!/docs/_next)/docs/g(?:/([^/]+?))(?:/([^/]+?))(?:/)?$",
    statusCode: 308,
  },
  {
    source: "/docs/num/:id(\\d{1,})",
    destination: "/docs/n/:id",
    regex: "^(?!/docs/_next)/docs/num(?:/(\\d{1,}))(?:/)?$",
    statusCode: 308,
  },
  {
    source: "/docs/un/(.*)",
    destination: "/docs/u",
    regex: "^(?!/docs/_next)/docs/un(?:/(.*))(?:/)?$",
    statusCode: 308,
  },
  {
    source: "/docs/ext/:x",
    destination: "https://ex.com:8443/:x",
    regex: "^(?!/docs/_next)/docs/ext(?:/([^/]+?))(?:/)?$",
    statusCode: 308,
  },
  {
    source: "/docs/hh/:x",
    destination: "/docs/ii/:x",
    regex: "^(?!/docs/_next)/docs/hh(?:/([^/]+?))(?:/)?$",
    statusCode: 308,
  },
  {
    source: "/docs/loc/:x",
    destination: "/docs/loc2/:x",
    regex: "^(?!/docs/_next)/docs/loc(?:/([^/]+?))(?:/)?$",
    statusCode: 308,
  },
  {
    source: "/en/old/:slug",
    destination: "/new/:slug",
    regex: "^(?!/_next)/en/old(?:/([^/]+?))(?:/)?$",
    statusCode: 308,
  },
  {
    source: "/:nextInternalLocale(en|fr)/old/:slug",
    destination: "/:nextInternalLocale/new/:slug",
    regex: "^(?!/_next)(?:/(en|fr))/old(?:/([^/]+?))(?:/)?$",
    statusCode: 308,
  },
  {
    source: "/en/a/:path*",
    destination: "/b/:path*",
    regex: "^(?!/_next)/en/a(?:/((?:[^/]+?)(?:/(?:[^/]+?))*))?(?:/)?$",
    statusCode: 307,
  },
  {
    source: "/:nextInternalLocale(en|fr)/a/:path*",
    destination: "/:nextInternalLocale/b/:path*",
    regex: "^(?!/_next)(?:/(en|fr))/a(?:/((?:[^/]+?)(?:/(?:[^/]+?))*))?(?:/)?$",
    statusCode: 307,
  },
  {
    source: "/en/c/:path+",
    destination: "/d/:path+",
    regex: "^(?!/_next)/en/c(?:/((?:[^/]+?)(?:/(?:[^/]+?))*))(?:/)?$",
    statusCode: 301,
  },
  {
    source: "/:nextInternalLocale(en|fr)/c/:path+",
    destination: "/:nextInternalLocale/d/:path+",
    regex: "^(?!/_next)(?:/(en|fr))/c(?:/((?:[^/]+?)(?:/(?:[^/]+?))*))(?:/)?$",
    statusCode: 301,
  },
  {
    source: "/en/e/:id?",
    destination: "/f/:id?",
    regex: "^(?!/_next)/en/e(?:/([^/]+?))?(?:/)?$",
    statusCode: 308,
  },
  {
    source: "/:nextInternalLocale(en|fr)/e/:id?",
    destination: "/:nextInternalLocale/f/:id?",
    regex: "^(?!/_next)(?:/(en|fr))/e(?:/([^/]+?))?(?:/)?$",
    statusCode: 308,
  },
  {
    source: "/en/g/:x/:y",
    destination: "/h/:y/:x?z=:x",
    regex: "^(?!/_next)/en/g(?:/([^/]+?))(?:/([^/]+?))(?:/)?$",
    statusCode: 308,
  },
  {
    source: "/:nextInternalLocale(en|fr)/g/:x/:y",
    destination: "/:nextInternalLocale/h/:y/:x?z=:x",
    regex: "^(?!/_next)(?:/(en|fr))/g(?:/([^/]+?))(?:/([^/]+?))(?:/)?$",
    statusCode: 308,
  },
  {
    source: "/en/num/:id(\\d{1,})",
    destination: "/n/:id",
    regex: "^(?!/_next)/en/num(?:/(\\d{1,}))(?:/)?$",
    statusCode: 308,
  },
  {
    source: "/:nextInternalLocale(en|fr)/num/:id(\\d{1,})",
    destination: "/:nextInternalLocale/n/:id",
    regex: "^(?!/_next)(?:/(en|fr))/num(?:/(\\d{1,}))(?:/)?$",
    statusCode: 308,
  },
  {
    source: "/en/un/(.*)",
    destination: "/u",
    regex: "^(?!/_next)/en/un(?:/(.*))(?:/)?$",
    statusCode: 308,
  },
  {
    source: "/:nextInternalLocale(en|fr)/un/(.*)",
    destination: "/:nextInternalLocale/u",
    regex: "^(?!/_next)(?:/(en|fr))/un(?:/(.*))(?:/)?$",
    statusCode: 308,
  },
  {
    source: "/:nextInternalLocale(en|fr)/ext/:x",
    destination: "https://ex.com:8443/:x",
    regex: "^(?!/_next)(?:/(en|fr))/ext(?:/([^/]+?))(?:/)?$",
    statusCode: 308,
  },
  {
    source: "/en/hh/:x",
    destination: "/ii/:x",
    regex: "^(?!/_next)/en/hh(?:/([^/]+?))(?:/)?$",
    statusCode: 308,
  },
  {
    source: "/:nextInternalLocale(en|fr)/hh/:x",
    destination: "/:nextInternalLocale/ii/:x",
    regex: "^(?!/_next)(?:/(en|fr))/hh(?:/([^/]+?))(?:/)?$",
    statusCode: 308,
  },
  {
    source: "/en/nb/:x",
    destination: "/nb2/:x",
    regex: "^(?!/_next)/en/nb(?:/([^/]+?))(?:/)?$",
    statusCode: 308,
  },
  {
    source: "/:nextInternalLocale(en|fr)/nb/:x",
    destination: "/:nextInternalLocale/nb2/:x",
    regex: "^(?!/_next)(?:/(en|fr))/nb(?:/([^/]+?))(?:/)?$",
    statusCode: 308,
  },
];
