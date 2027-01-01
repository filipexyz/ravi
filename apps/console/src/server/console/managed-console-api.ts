import { queryInteger, withIdempotencyHeader } from "@/server/console/console-api/request";
import type { ConsoleApiGetRoute, ConsoleApiPostRoute, ConsoleApiRoute, ConsoleApiWrite } from "@/server/console/console-api/types";
import {
  createManagedInstance,
  enqueueManagedInstanceOperation,
  getManagedInstance,
  listManagedInstances,
} from "@/server/console/managed-instances";
import {
  enqueueManagedRaviCommand,
  getManagedRaviSession,
  listManagedRaviSessionEvents,
} from "@/server/console/managed-runtime-commands";
import {
  getRaviControlChat,
  interruptRaviControlTurn,
  sendRaviControlMessage,
  syncRaviControlChat,
} from "@/server/console/ravi-control-chat";
import { listRaviControlInstallations } from "@/server/console/ravi-control-workspace";

// The endpoints the managed runtime adds to the Console API (`/api/console/*`): the contribution of the managed-runtime module to
// `core/console-api` (plan A3c). They were twelve branches of the root router (`src/app/api/console/[[...segments]]/route.ts`), which
// imported the four service files below; the router names none of them now. The conditions that say whether a request is a route's are
// the ones the branches had, in the same terms (`segments[3]` was `fourth`, and so on), so a request that no route claims reaches the
// root exactly as it did. The status of every write is the 202 the branches answered.

/** The services the routes call. The real ones by default; a test gives its own, so no module has to be mocked. */
export type ManagedConsoleApiServices = {
  createManagedInstance: typeof createManagedInstance;
  enqueueManagedInstanceOperation: typeof enqueueManagedInstanceOperation;
  getManagedInstance: typeof getManagedInstance;
  listManagedInstances: typeof listManagedInstances;
  enqueueManagedRaviCommand: typeof enqueueManagedRaviCommand;
  getManagedRaviSession: typeof getManagedRaviSession;
  listManagedRaviSessionEvents: typeof listManagedRaviSessionEvents;
  getRaviControlChat: typeof getRaviControlChat;
  interruptRaviControlTurn: typeof interruptRaviControlTurn;
  sendRaviControlMessage: typeof sendRaviControlMessage;
  syncRaviControlChat: typeof syncRaviControlChat;
  listRaviControlInstallations: typeof listRaviControlInstallations;
};

/** The feature every one of these endpoints asked for: the root asserted it from the segments (`managed-runtime`, `ravi-control`) or by hand (the installations). */
const MANAGED_RUNTIME_FEATURE = "console.managed_runtime" as const;

export function createManagedRuntimeConsoleApi(services: ManagedConsoleApiServices): ConsoleApiRoute[] {
  // `GET organizations/:organization/control/installations`. What follows `installations` is ignored, as it was.
  const installations: ConsoleApiGetRoute = {
    method: "GET",
    feature: MANAGED_RUNTIME_FEATURE,
    match: (segments) => {
      const [resource, id, child] = segments;
      return resource === "organizations" && !!id && child === "control" && segments[3] === "installations";
    },
    handle: ({ segments, workspace }) => services.listRaviControlInstallations({ organizationRef: segments[1]!, workspace }),
  };

  // `GET projects/:project/managed-runtime/instances[/...]`: the whole prefix is the route's, and the dispatch inside it is the root's:
  // the list; an instance (and anything after it that is not `sessions`); `sessions` is the current session; `sessions/:session` (or
  // `current`); `sessions/:session/events` with the `after` and `limit` of the query; any other tail is the instance.
  const instances: ConsoleApiGetRoute = {
    method: "GET",
    feature: MANAGED_RUNTIME_FEATURE,
    match: (segments) => {
      const [resource, id, child] = segments;
      return resource === "projects" && !!id && child === "managed-runtime" && segments[3] === "instances";
    },
    handle: async ({ request, segments, workspace }) => {
      const id = segments[1]!;
      if (segments[4]) {
        if (segments[5] === "sessions") {
          const sessionRef = segments[6];
          if (segments[7] === "events" && sessionRef) {
            return services.listManagedRaviSessionEvents({
              afterSequence: queryInteger(request, "after", 0),
              instanceId: segments[4],
              limit: queryInteger(request, "limit", 100),
              projectRef: id,
              sessionId: sessionRef,
              workspace,
            });
          }
          if (!segments[7]) {
            return services.getManagedRaviSession({
              instanceId: segments[4],
              projectRef: id,
              sessionId: !sessionRef || sessionRef === "current" ? undefined : sessionRef,
              workspace,
            });
          }
        }
        return services.getManagedInstance({
          instanceId: segments[4],
          projectRef: id,
          workspace,
        });
      }
      return services.listManagedInstances({ projectRef: id, workspace });
    },
  };

  // `GET projects/:project/ravi-control/instances/:instance/chat`, exactly (no tail), with the agent in `?agent=`.
  const chat: ConsoleApiGetRoute = {
    method: "GET",
    feature: MANAGED_RUNTIME_FEATURE,
    match: (segments) => {
      const [resource, id, child] = segments;
      return resource === "projects" && !!id && child === "ravi-control" && segments[3] === "instances" && !!segments[4] && segments[5] === "chat" && !segments[6];
    },
    handle: ({ request, segments, workspace }) =>
      services.getRaviControlChat({
        instanceId: segments[4]!,
        projectRef: segments[1]!,
        targetAgentId: request.nextUrl.searchParams.get("agent") ?? undefined,
        workspace,
      }),
  };

  // Every write was accepted for processing: 202, the body with the `Idempotency-Key` header folded in.
  const accepted = (
    match: ConsoleApiPostRoute["match"],
    run: (input: ConsoleApiWrite) => Promise<unknown>,
  ): ConsoleApiPostRoute => ({
    method: "POST",
    feature: MANAGED_RUNTIME_FEATURE,
    match,
    handle: async (input) => ({ status: 202, payload: await run(input) }),
  });

  // `POST projects/:project/managed-runtime/instances` (no instance in the path): create one.
  const createInstance = accepted(
    ([resource, id, child, fourth, fifth]) => resource === "projects" && !!id && child === "managed-runtime" && fourth === "instances" && !fifth,
    ({ request, segments, workspace, requestId, body }) =>
      services.createManagedInstance({ body: withIdempotencyHeader(body, request), projectRef: segments[1]!, requestId, workspace }),
  );

  // `POST projects/:project/managed-runtime/instances/:instance/operations[/...]`.
  const instanceOperation = accepted(
    ([resource, id, child, fourth, fifth, sixth]) =>
      resource === "projects" && !!id && child === "managed-runtime" && fourth === "instances" && !!fifth && sixth === "operations",
    ({ request, segments, workspace, requestId, body }) =>
      services.enqueueManagedInstanceOperation({
        body: withIdempotencyHeader(body, request),
        instanceId: segments[4]!,
        projectRef: segments[1]!,
        requestId,
        workspace,
      }),
  );

  // `POST projects/:project/managed-runtime/instances/:instance/sessions/:session|current/commands[/...]`; `current` is no session.
  const sessionCommand = accepted(
    ([resource, id, child, fourth, fifth, sixth, seventh, eighth]) =>
      resource === "projects"
      && !!id
      && child === "managed-runtime"
      && fourth === "instances"
      && !!fifth
      && sixth === "sessions"
      && !!seventh
      && eighth === "commands",
    ({ request, segments, workspace, requestId, body }) =>
      services.enqueueManagedRaviCommand({
        body: withIdempotencyHeader(body, request),
        instanceId: segments[4]!,
        projectRef: segments[1]!,
        requestId,
        sessionId: segments[6] === "current" ? undefined : segments[6],
        workspace,
      }),
  );

  // `POST projects/:project/ravi-control/instances/:instance/chat/{messages,sync,interrupt}`, exactly (no tail).
  const chatWrite = (action: string, run: (input: Parameters<ManagedConsoleApiServices["sendRaviControlMessage"]>[0]) => Promise<unknown>) =>
    accepted(
      ([resource, id, child, fourth, fifth, sixth, seventh, eighth]) =>
        resource === "projects"
        && !!id
        && child === "ravi-control"
        && fourth === "instances"
        && !!fifth
        && sixth === "chat"
        && seventh === action
        && !eighth,
      ({ request, segments, workspace, requestId, body }) =>
        run({
          body: withIdempotencyHeader(body, request),
          instanceId: segments[4]!,
          projectRef: segments[1]!,
          requestId,
          workspace,
        }),
    );

  return [
    installations,
    instances,
    chat,
    createInstance,
    instanceOperation,
    sessionCommand,
    chatWrite("messages", services.sendRaviControlMessage),
    chatWrite("sync", services.syncRaviControlChat),
    chatWrite("interrupt", services.interruptRaviControlTurn),
  ];
}

/** The real services, by name: a test checks each is the function of that name in its module (the routes take them as arguments, so a swap would still compile when two have the same input type). */
export const MANAGED_RUNTIME_SERVICES: ManagedConsoleApiServices = {
  createManagedInstance,
  enqueueManagedInstanceOperation,
  getManagedInstance,
  listManagedInstances,
  enqueueManagedRaviCommand,
  getManagedRaviSession,
  listManagedRaviSessionEvents,
  getRaviControlChat,
  interruptRaviControlTurn,
  sendRaviControlMessage,
  syncRaviControlChat,
  listRaviControlInstallations,
};

export const MANAGED_RUNTIME_CONSOLE_API: readonly ConsoleApiRoute[] = createManagedRuntimeConsoleApi(MANAGED_RUNTIME_SERVICES);
