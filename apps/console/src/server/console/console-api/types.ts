import type { NextRequest } from "next/server";

import type { ConsoleFeatureKey } from "@/features/console/types";
import type { ConsoleWorkspace } from "@/server/console/workspace";

// What a module adds to the Console API (`/api/console/*`): the contribution point `core/console-api` (plan A3c). The root router
// (`src/app/api/console/[[...segments]]/route.ts`) keeps the whole pipeline (auth, the body, the workspace, the errors, the serialization)
// and answers every request that no route claims exactly as it did before routes existed; a route answers only the requests it matches.

export type ConsoleApiRead = {
  request: NextRequest;
  /** The path after `/api/console/`, split on `/`. */
  segments: string[];
  workspace: ConsoleWorkspace;
};

/** What the root has read for a write by the time a route runs: the request id (the header or a new one) and the parsed JSON body. */
export type ConsoleApiWrite = ConsoleApiRead & {
  requestId: string;
  body: unknown;
};

export type ConsoleApiWriteResult = { status: number; payload: unknown };

type ConsoleApiRouteBase = {
  /** Whether a request, by its segments, is this route's. The conditions are the ones the root router had, moved with the route. */
  match: (segments: string[]) => boolean;
  /**
   * The feature that has to be on for the organization, asserted once, after the workspace and before `handle` (each assertion is a query,
   * so a request is never asserted twice). The module names it: the core does not guess it from the path, and it is required, so a route
   * cannot be added without a gate. (`consoleFeatureForSegments` knows no feature for `organizations/*`, for instance: a route there that
   * took "the feature of the segments" would run unchecked.)
   */
  feature: ConsoleFeatureKey;
};

/** A read answers 200 with the payload the root serializes; a null payload is the root's 404, as for any path of the root. */
export type ConsoleApiGetRoute = ConsoleApiRouteBase & {
  method: "GET";
  handle: (input: ConsoleApiRead) => Promise<unknown>;
};

/** A write answers the status it sets, with the payload the root serializes. */
export type ConsoleApiPostRoute = ConsoleApiRouteBase & {
  method: "POST";
  handle: (input: ConsoleApiWrite) => Promise<ConsoleApiWriteResult>;
};

export type ConsoleApiRoute = ConsoleApiGetRoute | ConsoleApiPostRoute;
export type ConsoleApiMethod = ConsoleApiRoute["method"];
export type ConsoleApiRouteOf<Method extends ConsoleApiMethod> = Extract<ConsoleApiRoute, { method: Method }>;
