import { assertValidRegex } from "@aws-amplifygen3/deployment-manifest/regex";
import type { RouteConfiguration } from "@aws-amplifygen3/deployment-manifest";

import type { NormalizedServer } from "../types.js";

const CATCH_ALL_SOURCE = "^/.*$";

export function buildStandaloneRoutes(
  server: NormalizedServer,
): RouteConfiguration[] {
  const routes: RouteConfiguration[] = [
    {
      source: CATCH_ALL_SOURCE,
      target: { kind: "compute", computeName: server.computeName },
      fallback: { kind: "compute", computeName: server.computeName },
    },
  ];

  for (const route of routes) {
    assertValidRegex(route.source);
  }

  return routes;
}
