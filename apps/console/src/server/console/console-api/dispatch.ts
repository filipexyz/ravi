import type { ConsoleFeatureKey } from "@/features/console/types";
import type { ConsoleWorkspace } from "@/server/console/workspace";

import type { ConsoleApiRead, ConsoleApiRouteOf, ConsoleApiWrite, ConsoleApiWriteResult } from "./types";

/** `assertConsoleFeatureAccess`: throws the 403 `feature_unavailable` the root answers when the feature is off for the organization. */
export type AssertConsoleFeature = (workspace: ConsoleWorkspace, feature: ConsoleFeatureKey) => Promise<unknown>;

// The two places the root router hands a request to a route. The root asserts the feature of the segments before it runs a branch; here the
// feature the route names is asserted, once, before `handle`: the number of feature queries a request makes is the same with a route as it
// was with the branch, and a feature that is off stops the request before the handler runs.

export async function runConsoleApiRead(
  route: ConsoleApiRouteOf<"GET">,
  input: ConsoleApiRead,
  assertFeature: AssertConsoleFeature,
): Promise<unknown> {
  await assertFeature(input.workspace, route.feature);
  return route.handle(input);
}

export async function runConsoleApiWrite(
  route: ConsoleApiRouteOf<"POST">,
  input: ConsoleApiWrite,
  assertFeature: AssertConsoleFeature,
): Promise<ConsoleApiWriteResult> {
  await assertFeature(input.workspace, route.feature);
  return route.handle(input);
}
