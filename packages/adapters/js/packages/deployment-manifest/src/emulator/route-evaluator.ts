import type { IncomingMessage } from "http";
import type {
  RouteConfiguration,
  RouteTarget,
  LogicStatement,
  RouteCondition,
} from "../types.js";
import * as url from "url";

export interface ResolvedRoute {
  route: RouteConfiguration;
  target: RouteTarget;
}

export interface MatchedRoute {
  route: RouteConfiguration;
  index: number;
}

export function findMatchingRouteFrom(
  routes: RouteConfiguration[],
  urlPath: string,
  method: string | undefined,
  startIndex: number,
): MatchedRoute | undefined {
  const methodUpper = method?.toUpperCase();
  for (let i = startIndex; i < routes.length; i++) {
    const route = routes[i];
    try {
      const regex = new RegExp(route.source);
      if (!regex.test(urlPath)) {
        continue;
      }
      if (route.methods) {
        if (
          !methodUpper ||
          !route.methods.includes(methodUpper as (typeof route.methods)[number])
        ) {
          continue;
        }
      }
      return { route, index: i };
    } catch {
      // skip routes with invalid regex patterns
    }
  }
  return undefined;
}

export function findMatchingRoute(
  routes: RouteConfiguration[],
  urlPath: string,
  method?: string,
): RouteConfiguration | undefined {
  return findMatchingRouteFrom(routes, urlPath, method, 0)?.route;
}

export function resolveTarget(
  route: RouteConfiguration,
  req: IncomingMessage,
): RouteTarget | undefined {
  if (!route.condition) {
    return route.target ?? route.fallback;
  }

  // An unmet condition skips the route, as on the platform router: `fallback`
  // is what serves when the target misses, never an else branch.
  const parsed = url.parse(req.url ?? "/", true);
  if (!evaluateCondition(route.condition, req, parsed)) {
    return undefined;
  }
  return route.target ?? route.fallback;
}

function evaluateCondition(
  condition: LogicStatement,
  req: IncomingMessage,
  parsed: url.UrlWithParsedQuery,
): boolean {
  if ("and" in condition) {
    return condition.and.every((sub) => evaluateCondition(sub, req, parsed));
  }
  if ("or" in condition) {
    return condition.or.some((sub) => evaluateCondition(sub, req, parsed));
  }
  return evaluateLeafCondition(condition as RouteCondition, req, parsed);
}

function evaluateLeafCondition(
  condition: RouteCondition,
  req: IncomingMessage,
  parsed: url.UrlWithParsedQuery,
): boolean {
  const actual = getConditionValue(condition, req, parsed);
  const expected = condition.value;

  switch (condition.operation) {
    case "Contains":
      return typeof actual === "string" && actual.includes(expected);
    case "StartsWith":
      return typeof actual === "string" && actual.startsWith(expected);
    case "EndsWith":
      return typeof actual === "string" && actual.endsWith(expected);
    case "Eq":
      return actual === expected;
    case "NotEq":
      return actual !== expected;
    case "Missing":
      return actual == null;
    default:
      return false;
  }
}

function getConditionValue(
  condition: RouteCondition,
  req: IncomingMessage,
  parsed: url.UrlWithParsedQuery,
): string | undefined {
  switch (condition.operationType) {
    case "Header": {
      const val = req.headers[condition.key.toLowerCase()];
      return Array.isArray(val) ? val[0] : val;
    }
    case "Path":
      return parsed.pathname ?? "/";
    case "Query": {
      const val = parsed.query[condition.key];
      return Array.isArray(val) ? val[0] : (val ?? undefined);
    }
    default:
      return undefined;
  }
}
