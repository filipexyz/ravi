import { installedConsoleApiRoutes } from "./installed.generated";
import type { ConsoleApiMethod, ConsoleApiRoute, ConsoleApiRouteOf } from "./types";

function isRouteOf<Method extends ConsoleApiMethod>(route: ConsoleApiRoute, method: Method): route is ConsoleApiRouteOf<Method> {
  return route.method === method;
}

/**
 * The route of the installed modules that answers a request, or null, and then the root router answers as it always has. The first match
 * wins, in the order the generated root lists the contributions (the order of the manifests); the routes of two modules match disjoint
 * paths. The contributions come from the generated root, which builds the list when called: the first request is the first use.
 */
export function findConsoleApiRoute<Method extends ConsoleApiMethod>(
  method: Method,
  segments: string[],
  contributions: ReadonlyArray<readonly ConsoleApiRoute[]> = installedConsoleApiRoutes(),
): ConsoleApiRouteOf<Method> | null {
  for (const routes of contributions) {
    for (const route of routes) {
      if (isRouteOf(route, method) && route.match(segments)) return route;
    }
  }
  return null;
}
