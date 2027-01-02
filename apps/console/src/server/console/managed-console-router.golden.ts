// What the root Console router (src/app/api/console/[[...segments]]/route.ts) answered, request by request, for the 51 forms of the three
// prefixes of the managed runtime and the 14 cases of its preamble, MEASURED ON THE ROUTER OF main (f2eff87) before the twelve endpoints became
// routes of the module, with the same doubles `managed-console-router.parity.ts` uses. Not a snapshot to regenerate: a row that changes is a
// request the router answers differently than it did, and a reason to read the change, not to update this file.
//
// `services` are the services the router called (the managed ones and the `getProject`/`listOrganizations` the router answers itself),
// `featureChecks` how many times it asked whether the feature is on, and `featureKeys` which. The `eventId` of Sentry in the body of a 500
// is random and masked as "X".

export type RouterParityRow = {
  method: string;
  path: string;
  status: number;
  body: string;
  services: string[];
  featureChecks: number;
  featureKeys: string[];
  mode?: string;
  note?: string;
};

export const ROUTER_PARITY_FORMS: RouterParityRow[] = [
  { method: "GET", path: "projects/p1/managed-runtime", status: 200, body: "{\"project\":\"p1\"}", services: ["getProject"], featureChecks: 1, featureKeys: ["console.managed_runtime"] },
  { method: "GET", path: "projects/p1/managed-runtime/foo", status: 200, body: "{\"project\":\"p1\"}", services: ["getProject"], featureChecks: 1, featureKeys: ["console.managed_runtime"] },
  { method: "GET", path: "projects/p1/managed-runtime/instances", status: 200, body: "{\"nested\":{\"kept\":1},\"ok\":\"listManagedInstances\"}", services: ["listManagedInstances"], featureChecks: 1, featureKeys: ["console.managed_runtime"] },
  { method: "GET", path: "projects/p1/managed-runtime/instances/i1", status: 200, body: "{\"nested\":{\"kept\":1},\"ok\":\"getManagedInstance\"}", services: ["getManagedInstance"], featureChecks: 1, featureKeys: ["console.managed_runtime"] },
  { method: "GET", path: "projects/p1/managed-runtime/instances/i1/foo", status: 200, body: "{\"nested\":{\"kept\":1},\"ok\":\"getManagedInstance\"}", services: ["getManagedInstance"], featureChecks: 1, featureKeys: ["console.managed_runtime"] },
  { method: "GET", path: "projects/p1/managed-runtime/instances/i1/operations", status: 200, body: "{\"nested\":{\"kept\":1},\"ok\":\"getManagedInstance\"}", services: ["getManagedInstance"], featureChecks: 1, featureKeys: ["console.managed_runtime"] },
  { method: "GET", path: "projects/p1/managed-runtime/instances/i1/sessions", status: 200, body: "{\"nested\":{\"kept\":1},\"ok\":\"getManagedRaviSession\"}", services: ["getManagedRaviSession"], featureChecks: 1, featureKeys: ["console.managed_runtime"] },
  { method: "GET", path: "projects/p1/managed-runtime/instances/i1/sessions/current", status: 200, body: "{\"nested\":{\"kept\":1},\"ok\":\"getManagedRaviSession\"}", services: ["getManagedRaviSession"], featureChecks: 1, featureKeys: ["console.managed_runtime"] },
  { method: "GET", path: "projects/p1/managed-runtime/instances/i1/sessions/s1", status: 200, body: "{\"nested\":{\"kept\":1},\"ok\":\"getManagedRaviSession\"}", services: ["getManagedRaviSession"], featureChecks: 1, featureKeys: ["console.managed_runtime"] },
  { method: "GET", path: "projects/p1/managed-runtime/instances/i1/sessions/s1/events", status: 200, body: "{\"nested\":{\"kept\":1},\"ok\":\"listManagedRaviSessionEvents\"}", services: ["listManagedRaviSessionEvents"], featureChecks: 1, featureKeys: ["console.managed_runtime"] },
  { method: "GET", path: "projects/p1/managed-runtime/instances/i1/sessions/s1/events?after=5&limit=7", status: 200, body: "{\"nested\":{\"kept\":1},\"ok\":\"listManagedRaviSessionEvents\"}", services: ["listManagedRaviSessionEvents"], featureChecks: 1, featureKeys: ["console.managed_runtime"] },
  { method: "GET", path: "projects/p1/managed-runtime/instances/i1/sessions/s1/events/extra", status: 200, body: "{\"nested\":{\"kept\":1},\"ok\":\"listManagedRaviSessionEvents\"}", services: ["listManagedRaviSessionEvents"], featureChecks: 1, featureKeys: ["console.managed_runtime"] },
  { method: "GET", path: "projects/p1/managed-runtime/instances/i1/sessions/current/events", status: 200, body: "{\"nested\":{\"kept\":1},\"ok\":\"listManagedRaviSessionEvents\"}", services: ["listManagedRaviSessionEvents"], featureChecks: 1, featureKeys: ["console.managed_runtime"] },
  { method: "GET", path: "projects/p1/managed-runtime/instances/i1/sessions/s1/commands", status: 200, body: "{\"nested\":{\"kept\":1},\"ok\":\"getManagedInstance\"}", services: ["getManagedInstance"], featureChecks: 1, featureKeys: ["console.managed_runtime"] },
  { method: "GET", path: "projects/p1/managed-runtime/instances/i1/sessions/s1/foo", status: 200, body: "{\"nested\":{\"kept\":1},\"ok\":\"getManagedInstance\"}", services: ["getManagedInstance"], featureChecks: 1, featureKeys: ["console.managed_runtime"] },
  { method: "GET", path: "projects/p1/managed-runtime/instances/i1/sessions/s1/events/stream", status: 200, body: "{\"nested\":{\"kept\":1},\"ok\":\"listManagedRaviSessionEvents\"}", services: ["listManagedRaviSessionEvents"], featureChecks: 1, featureKeys: ["console.managed_runtime"], note: "the stream route wins in production" },
  { method: "GET", path: "projects/p1/ravi-control", status: 200, body: "{\"project\":\"p1\"}", services: ["getProject"], featureChecks: 1, featureKeys: ["console.managed_runtime"] },
  { method: "GET", path: "projects/p1/ravi-control/foo", status: 200, body: "{\"project\":\"p1\"}", services: ["getProject"], featureChecks: 1, featureKeys: ["console.managed_runtime"] },
  { method: "GET", path: "projects/p1/ravi-control/instances", status: 200, body: "{\"project\":\"p1\"}", services: ["getProject"], featureChecks: 1, featureKeys: ["console.managed_runtime"] },
  { method: "GET", path: "projects/p1/ravi-control/instances/i1", status: 200, body: "{\"project\":\"p1\"}", services: ["getProject"], featureChecks: 1, featureKeys: ["console.managed_runtime"] },
  { method: "GET", path: "projects/p1/ravi-control/instances/i1/chat", status: 200, body: "{\"nested\":{\"kept\":1},\"ok\":\"getRaviControlChat\"}", services: ["getRaviControlChat"], featureChecks: 1, featureKeys: ["console.managed_runtime"] },
  { method: "GET", path: "projects/p1/ravi-control/instances/i1/chat?agent=a1", status: 200, body: "{\"nested\":{\"kept\":1},\"ok\":\"getRaviControlChat\"}", services: ["getRaviControlChat"], featureChecks: 1, featureKeys: ["console.managed_runtime"] },
  { method: "GET", path: "projects/p1/ravi-control/instances/i1/chat/extra", status: 200, body: "{\"project\":\"p1\"}", services: ["getProject"], featureChecks: 1, featureKeys: ["console.managed_runtime"] },
  { method: "GET", path: "projects/p1/ravi-control/instances/i1/foo", status: 200, body: "{\"project\":\"p1\"}", services: ["getProject"], featureChecks: 1, featureKeys: ["console.managed_runtime"] },
  { method: "GET", path: "organizations/o1/control/installations", status: 200, body: "{\"nested\":{\"kept\":1},\"ok\":\"listRaviControlInstallations\"}", services: ["listRaviControlInstallations"], featureChecks: 1, featureKeys: ["console.managed_runtime"] },
  { method: "GET", path: "organizations/o1/control/installations/extra", status: 200, body: "{\"nested\":{\"kept\":1},\"ok\":\"listRaviControlInstallations\"}", services: ["listRaviControlInstallations"], featureChecks: 1, featureKeys: ["console.managed_runtime"] },
  { method: "GET", path: "organizations/o1/control", status: 200, body: "{\"organizations\":\"list\"}", services: ["listOrganizations"], featureChecks: 0, featureKeys: [] },
  { method: "GET", path: "organizations/o1/control/foo", status: 200, body: "{\"organizations\":\"list\"}", services: ["listOrganizations"], featureChecks: 0, featureKeys: [] },
  { method: "POST", path: "projects/p1/managed-runtime/instances", status: 202, body: "{\"nested\":{\"kept\":1},\"ok\":\"createManagedInstance\"}", services: ["createManagedInstance"], featureChecks: 1, featureKeys: ["console.managed_runtime"] },
  { method: "POST", path: "projects/p1/managed-runtime/instances/i1", status: 404, body: "{\"error\":\"Not found\"}", services: [], featureChecks: 1, featureKeys: ["console.managed_runtime"] },
  { method: "POST", path: "projects/p1/managed-runtime/instances/i1/operations", status: 202, body: "{\"nested\":{\"kept\":1},\"ok\":\"enqueueManagedInstanceOperation\"}", services: ["enqueueManagedInstanceOperation"], featureChecks: 1, featureKeys: ["console.managed_runtime"] },
  { method: "POST", path: "projects/p1/managed-runtime/instances/i1/operations/extra", status: 202, body: "{\"nested\":{\"kept\":1},\"ok\":\"enqueueManagedInstanceOperation\"}", services: ["enqueueManagedInstanceOperation"], featureChecks: 1, featureKeys: ["console.managed_runtime"] },
  { method: "POST", path: "projects/p1/managed-runtime/instances/i1/sessions/s1/commands", status: 202, body: "{\"nested\":{\"kept\":1},\"ok\":\"enqueueManagedRaviCommand\"}", services: ["enqueueManagedRaviCommand"], featureChecks: 1, featureKeys: ["console.managed_runtime"] },
  { method: "POST", path: "projects/p1/managed-runtime/instances/i1/sessions/current/commands", status: 202, body: "{\"nested\":{\"kept\":1},\"ok\":\"enqueueManagedRaviCommand\"}", services: ["enqueueManagedRaviCommand"], featureChecks: 1, featureKeys: ["console.managed_runtime"] },
  { method: "POST", path: "projects/p1/managed-runtime/instances/i1/sessions/s1/commands/extra", status: 202, body: "{\"nested\":{\"kept\":1},\"ok\":\"enqueueManagedRaviCommand\"}", services: ["enqueueManagedRaviCommand"], featureChecks: 1, featureKeys: ["console.managed_runtime"] },
  { method: "POST", path: "projects/p1/managed-runtime/instances/i1/sessions/s1", status: 404, body: "{\"error\":\"Not found\"}", services: [], featureChecks: 1, featureKeys: ["console.managed_runtime"] },
  { method: "POST", path: "projects/p1/managed-runtime", status: 404, body: "{\"error\":\"Not found\"}", services: [], featureChecks: 1, featureKeys: ["console.managed_runtime"] },
  { method: "POST", path: "projects/p1/managed-runtime/foo", status: 404, body: "{\"error\":\"Not found\"}", services: [], featureChecks: 1, featureKeys: ["console.managed_runtime"] },
  { method: "POST", path: "projects/p1/managed-runtime/instances/extra/x/y/z", status: 404, body: "{\"error\":\"Not found\"}", services: [], featureChecks: 1, featureKeys: ["console.managed_runtime"] },
  { method: "POST", path: "projects/p1/ravi-control/instances/i1/chat/messages", status: 202, body: "{\"nested\":{\"kept\":1},\"ok\":\"sendRaviControlMessage\"}", services: ["sendRaviControlMessage"], featureChecks: 1, featureKeys: ["console.managed_runtime"] },
  { method: "POST", path: "projects/p1/ravi-control/instances/i1/chat/messages/extra", status: 404, body: "{\"error\":\"Not found\"}", services: [], featureChecks: 1, featureKeys: ["console.managed_runtime"] },
  { method: "POST", path: "projects/p1/ravi-control/instances/i1/chat/sync", status: 202, body: "{\"nested\":{\"kept\":1},\"ok\":\"syncRaviControlChat\"}", services: ["syncRaviControlChat"], featureChecks: 1, featureKeys: ["console.managed_runtime"] },
  { method: "POST", path: "projects/p1/ravi-control/instances/i1/chat/interrupt", status: 202, body: "{\"nested\":{\"kept\":1},\"ok\":\"interruptRaviControlTurn\"}", services: ["interruptRaviControlTurn"], featureChecks: 1, featureKeys: ["console.managed_runtime"] },
  { method: "POST", path: "projects/p1/ravi-control/instances/i1/chat", status: 404, body: "{\"error\":\"Not found\"}", services: [], featureChecks: 1, featureKeys: ["console.managed_runtime"] },
  { method: "POST", path: "projects/p1/ravi-control", status: 404, body: "{\"error\":\"Not found\"}", services: [], featureChecks: 1, featureKeys: ["console.managed_runtime"] },
  { method: "POST", path: "projects/p1/ravi-control/foo", status: 404, body: "{\"error\":\"Not found\"}", services: [], featureChecks: 1, featureKeys: ["console.managed_runtime"] },
  { method: "POST", path: "organizations/o1/control/installations", status: 404, body: "{\"error\":\"Not found\"}", services: [], featureChecks: 0, featureKeys: [] },
  { method: "DELETE", path: "projects/p1/managed-runtime/instances/i1", status: 404, body: "{\"error\":\"Not found\"}", services: [], featureChecks: 1, featureKeys: ["console.managed_runtime"] },
  { method: "DELETE", path: "projects/p1/managed-runtime", status: 404, body: "{\"error\":\"Not found\"}", services: [], featureChecks: 1, featureKeys: ["console.managed_runtime"] },
  { method: "DELETE", path: "projects/p1/ravi-control/instances/i1/chat", status: 404, body: "{\"error\":\"Not found\"}", services: [], featureChecks: 1, featureKeys: ["console.managed_runtime"] },
  { method: "DELETE", path: "organizations/o1/control/installations", status: 404, body: "{\"error\":\"Not found\"}", services: [], featureChecks: 0, featureKeys: [] },
];

export const ROUTER_PARITY_MODES: RouterParityRow[] = [
  { mode: "no auth (POST and DELETE return 401; the GET helper redirects instead, measured below)", method: "POST", path: "projects/p1/managed-runtime/instances", status: 401, body: "{\"error\":\"unauthenticated\"}", services: [], featureChecks: 0, featureKeys: [] },
  { mode: "no auth (POST and DELETE return 401; the GET helper redirects instead, measured below)", method: "DELETE", path: "projects/p1/managed-runtime/instances/i1", status: 401, body: "{\"error\":\"unauthenticated\"}", services: [], featureChecks: 0, featureKeys: [] },
  { mode: "GET without a session (the real helper redirects, which throws)", method: "GET", path: "projects/p1/managed-runtime/instances", status: 500, body: "{\"error\":\"internal_error\",\"eventId\":\"X\"}", services: [], featureChecks: 0, featureKeys: [] },
  { mode: "GET without a session (the real helper redirects, which throws)", method: "GET", path: "organizations/o1/control/installations", status: 500, body: "{\"error\":\"internal_error\",\"eventId\":\"X\"}", services: [], featureChecks: 0, featureKeys: [] },
  { mode: "invalid json", method: "POST", path: "projects/p1/managed-runtime/instances", status: 400, body: "{\"error\":\"invalid_json\"}", services: [], featureChecks: 0, featureKeys: [] },
  { mode: "ambiguous workspace", method: "GET", path: "organizations/o1/control/installations", status: 200, body: "[]", services: [], featureChecks: 0, featureKeys: [] },
  { mode: "ambiguous workspace", method: "GET", path: "projects/p1/managed-runtime/instances", status: 409, body: "{\"error\":\"organization_selection_required\"}", services: [], featureChecks: 0, featureKeys: [] },
  { mode: "ambiguous workspace", method: "POST", path: "projects/p1/managed-runtime/instances", status: 409, body: "{\"error\":\"organization_selection_required\"}", services: [], featureChecks: 0, featureKeys: [] },
  { mode: "ambiguous workspace", method: "DELETE", path: "projects/p1/managed-runtime/instances/i1", status: 409, body: "{\"error\":\"organization_selection_required\"}", services: [], featureChecks: 0, featureKeys: [] },
  { mode: "feature off", method: "GET", path: "organizations/o1/control/installations", status: 403, body: "{\"error\":\"feature_unavailable\"}", services: [], featureChecks: 1, featureKeys: ["console.managed_runtime"] },
  { mode: "feature off", method: "GET", path: "projects/p1/managed-runtime/instances", status: 403, body: "{\"error\":\"feature_unavailable\"}", services: [], featureChecks: 1, featureKeys: ["console.managed_runtime"] },
  { mode: "feature off", method: "POST", path: "projects/p1/ravi-control/instances/i1/chat/messages", status: 403, body: "{\"error\":\"feature_unavailable\"}", services: [], featureChecks: 1, featureKeys: ["console.managed_runtime"] },
  { mode: "feature off", method: "DELETE", path: "projects/p1/managed-runtime/instances/i1", status: 403, body: "{\"error\":\"feature_unavailable\"}", services: [], featureChecks: 1, featureKeys: ["console.managed_runtime"] },
  { mode: "feature off", method: "GET", path: "projects/p1/managed-runtime/foo", status: 403, body: "{\"error\":\"feature_unavailable\"}", services: [], featureChecks: 1, featureKeys: ["console.managed_runtime"] },
];
