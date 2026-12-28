import { afterAll, beforeAll, describe, expect, mock, spyOn, test } from "bun:test";
import { NextRequest } from "next/server";

import { ROUTER_PARITY_FORMS, ROUTER_PARITY_MODES, type RouterParityRow } from "./managed-console-router.golden";

// The root Console router, with the routes of the managed runtime installed, against what it answered before they were routes.
//
// The twelve endpoints of the managed runtime were branches of src/app/api/console/[[...segments]]/route.ts; they are routes the module
// contributes to core/console-api now, and the router consults the point. `managed-console-api.test.ts` proves the routes against a frozen
// copy of the old branches, but nothing in it goes through the router: a router that stopped consulting the point, consulted it after a
// branch that answers the path first, or ran a route without the feature check would pass it. This file does: it calls the real `GET`, `POST`
// and `DELETE` of the router with the modules it calls replaced by doubles, for the 51 forms of the three prefixes and the 14 cases of the
// preamble (no session, invalid JSON, ambiguous workspace, feature off), and compares what comes out, request by request, with what the router
// of main answered (managed-console-router.golden.ts): the status, the body, the services called, and the number and the key of the feature checks.
//
// WHY THE NAME HAS NO ".test.": `mock.module` outlives the file that calls it, and `bun test` (the full-suite job) runs every test file in one
// process, so a test file that replaced `@/lib/auth/session`, the workspace, the feature access or the read model would change what the
// files after it import. A file that bun does not discover is not in that process; `managed-console-router-parity.test.ts` runs this one
// alone, by explicit path, in a process of its own, and fails unless both of its tests pass. That launcher is in `test:console`, which the
// cloud CI job ("Console app (cloud distribution)") runs.

type Call = { fn: string; args: Record<string, unknown> };

const calls: Call[] = [];
const mode = { auth: true, ambiguous: false, featureOff: false, redirect: false };

type Router = typeof import("@/app/api/console/[[...segments]]/route");
let router: Router;
let errorSpy: ReturnType<typeof spyOn>;

// What a service answers: an object with a nested instance whose class has a `toJSON`. `serializePagePayload` copies it into a plain
// object (its own entries, no `toJSON`) and `JSON.stringify` alone would call the method, so a route that skipped the serialization the
// router applies to every managed endpoint would show in the body.
class ClassWithToJson {
  kept = 1;
  toJSON() {
    return "custom";
  }
}
const record = (fn: string) => async (args: Record<string, unknown>) => {
  calls.push({ fn, args });
  return { nested: new ClassWithToJson(), ok: fn };
};

beforeAll(async () => {
  process.env.DATABASE_URL ??= "postgres://parity:parity@127.0.0.1:1/parity";
  // A failed request is logged by the router; the 500 cases are on purpose.
  errorSpy = spyOn(console, "error").mockImplementation(() => undefined);

  // Every double spreads the real module first: another module that imports a name the double lacks would break at link time.
  const session = await import("@/lib/auth/session");
  mock.module("@/lib/auth/session", () => ({
    ...session,
    getConsoleApiAuthState: async () => (mode.auth ? { userId: "u1" } : null),
    getConsoleAuthState: async () => {
      // With no session the real helper redirects, which throws; it never returns null.
      if (mode.redirect) throw Object.assign(new Error("NEXT_REDIRECT"), { digest: "NEXT_REDIRECT;replace;/login;307;" });
      return { userId: "u1" };
    },
  }));
  const workspaceModule = await import("@/server/console/workspace");
  mock.module("@/server/console/workspace", () => ({
    ...workspaceModule,
    getConsoleWorkspace: async () => {
      if (mode.ambiguous) throw new workspaceModule.ConsoleWorkspaceSelectionRequiredError([]);
      return { organizationId: "o1", parity: true };
    },
  }));
  const featureAccess = await import("@/server/console/feature-access");
  const { ConsoleApiError } = await import("@/server/console/api-error");
  mock.module("@/server/console/feature-access", () => ({
    ...featureAccess,
    assertConsoleFeatureAccess: async (_workspace: unknown, feature: string) => {
      calls.push({ fn: "assertConsoleFeatureAccess", args: { feature } });
      if (mode.featureOff) throw new ConsoleApiError(403, { error: "feature_unavailable" });
    },
  }));
  const instances = await import("@/server/console/managed-instances");
  mock.module("@/server/console/managed-instances", () => ({
    ...instances,
    createManagedInstance: record("createManagedInstance"),
    enqueueManagedInstanceOperation: record("enqueueManagedInstanceOperation"),
    getManagedInstance: record("getManagedInstance"),
    listManagedInstances: record("listManagedInstances"),
  }));
  const commands = await import("@/server/console/managed-runtime-commands");
  mock.module("@/server/console/managed-runtime-commands", () => ({
    ...commands,
    enqueueManagedRaviCommand: record("enqueueManagedRaviCommand"),
    getManagedRaviSession: record("getManagedRaviSession"),
    listManagedRaviSessionEvents: record("listManagedRaviSessionEvents"),
  }));
  const chat = await import("@/server/console/ravi-control-chat");
  mock.module("@/server/console/ravi-control-chat", () => ({
    ...chat,
    getRaviControlChat: record("getRaviControlChat"),
    interruptRaviControlTurn: record("interruptRaviControlTurn"),
    sendRaviControlMessage: record("sendRaviControlMessage"),
    syncRaviControlChat: record("syncRaviControlChat"),
  }));
  const control = await import("@/server/console/ravi-control-workspace");
  mock.module("@/server/console/ravi-control-workspace", () => ({ ...control, listRaviControlInstallations: record("listRaviControlInstallations") }));
  const readModel = await import("@/server/console/read-model");
  mock.module("@/server/console/read-model", () => ({
    ...readModel,
    getProject: async (_workspace: unknown, id: string) => {
      calls.push({ fn: "getProject", args: { id } });
      return { project: id };
    },
    listOrganizations: async () => {
      calls.push({ fn: "listOrganizations", args: {} });
      return { organizations: "list" };
    },
  }));

  // The router is imported after the doubles: the contribution of the managed runtime reaches the doubles through the module graph.
  router = await import("@/app/api/console/[[...segments]]/route");
});

afterAll(() => {
  errorSpy.mockRestore();
});

type Method = "GET" | "POST" | "DELETE";
type Form = { m: Method; p: string; note?: string };

const P = "projects/p1";
const MR = `${P}/managed-runtime`;
const RC = `${P}/ravi-control`;

// Every form of the three prefixes: what a branch of the router answered and what none did. The query string is part of the path.
const FORMS: Form[] = [
  // GET managed-runtime
  { m: "GET", p: MR }, { m: "GET", p: `${MR}/foo` }, { m: "GET", p: `${MR}/instances` }, { m: "GET", p: `${MR}/instances/i1` },
  { m: "GET", p: `${MR}/instances/i1/foo` }, { m: "GET", p: `${MR}/instances/i1/operations` }, { m: "GET", p: `${MR}/instances/i1/sessions` },
  { m: "GET", p: `${MR}/instances/i1/sessions/current` }, { m: "GET", p: `${MR}/instances/i1/sessions/s1` },
  { m: "GET", p: `${MR}/instances/i1/sessions/s1/events` }, { m: "GET", p: `${MR}/instances/i1/sessions/s1/events?after=5&limit=7` },
  { m: "GET", p: `${MR}/instances/i1/sessions/s1/events/extra` }, { m: "GET", p: `${MR}/instances/i1/sessions/current/events` },
  { m: "GET", p: `${MR}/instances/i1/sessions/s1/commands` }, { m: "GET", p: `${MR}/instances/i1/sessions/s1/foo` },
  { m: "GET", p: `${MR}/instances/i1/sessions/s1/events/stream`, note: "the stream route wins in production" },
  // GET ravi-control
  { m: "GET", p: RC }, { m: "GET", p: `${RC}/foo` }, { m: "GET", p: `${RC}/instances` }, { m: "GET", p: `${RC}/instances/i1` },
  { m: "GET", p: `${RC}/instances/i1/chat` }, { m: "GET", p: `${RC}/instances/i1/chat?agent=a1` }, { m: "GET", p: `${RC}/instances/i1/chat/extra` },
  { m: "GET", p: `${RC}/instances/i1/foo` },
  // GET organizations
  { m: "GET", p: "organizations/o1/control/installations" }, { m: "GET", p: "organizations/o1/control/installations/extra" },
  { m: "GET", p: "organizations/o1/control" }, { m: "GET", p: "organizations/o1/control/foo" },
  // POST managed-runtime
  { m: "POST", p: `${MR}/instances` }, { m: "POST", p: `${MR}/instances/i1` }, { m: "POST", p: `${MR}/instances/i1/operations` },
  { m: "POST", p: `${MR}/instances/i1/operations/extra` }, { m: "POST", p: `${MR}/instances/i1/sessions/s1/commands` },
  { m: "POST", p: `${MR}/instances/i1/sessions/current/commands` }, { m: "POST", p: `${MR}/instances/i1/sessions/s1/commands/extra` },
  { m: "POST", p: `${MR}/instances/i1/sessions/s1` }, { m: "POST", p: MR }, { m: "POST", p: `${MR}/foo` }, { m: "POST", p: `${MR}/instances/extra/x/y/z` },
  // POST ravi-control
  { m: "POST", p: `${RC}/instances/i1/chat/messages` }, { m: "POST", p: `${RC}/instances/i1/chat/messages/extra` },
  { m: "POST", p: `${RC}/instances/i1/chat/sync` }, { m: "POST", p: `${RC}/instances/i1/chat/interrupt` },
  { m: "POST", p: `${RC}/instances/i1/chat` }, { m: "POST", p: RC }, { m: "POST", p: `${RC}/foo` },
  // POST organizations
  { m: "POST", p: "organizations/o1/control/installations" },
  // DELETE: no endpoint of the module is a delete
  { m: "DELETE", p: `${MR}/instances/i1` }, { m: "DELETE", p: MR }, { m: "DELETE", p: `${RC}/instances/i1/chat` }, { m: "DELETE", p: "organizations/o1/control/installations" },
];

async function run(form: Form, body?: string): Promise<RouterParityRow> {
  calls.length = 0;
  const init = { method: form.m, headers: { "content-type": "application/json" }, ...(form.m === "POST" ? { body: body ?? "{}" } : {}) };
  const request = new NextRequest(`http://localhost/api/console/${form.p}`, init);
  const segments = form.p.split("?")[0]!.split("/");
  let status = -1;
  let json: unknown = null;
  try {
    const response = await router[form.m](request, { params: Promise.resolve({ segments }) });
    status = response.status;
    json = await response.json().catch(() => null);
  } catch (error) {
    json = { threw: String(error).slice(0, 100) };
  }
  const featureCalls = calls.filter((call) => call.fn === "assertConsoleFeatureAccess");
  return {
    method: form.m,
    path: form.p,
    status,
    // The first 80 characters, with the random Sentry event id of a 500 masked: what the golden holds.
    body: JSON.stringify(json).slice(0, 80).replace(/"eventId":"[0-9a-f]+"/, '"eventId":"X"'),
    services: calls.filter((call) => call.fn !== "assertConsoleFeatureAccess").map((call) => call.fn),
    featureChecks: featureCalls.length,
    featureKeys: featureCalls.map((call) => String(call.args.feature)),
    ...(form.note ? { note: form.note } : {}),
  };
}

describe("the root Console router answers the forms of the managed runtime as the router of main did", () => {
  test("the 51 forms of the three prefixes, with the feature on", async () => {
    const rows: RouterParityRow[] = [];
    for (const form of FORMS) rows.push(await run(form));
    expect(rows).toEqual(ROUTER_PARITY_FORMS);
  });

  test("the 14 cases of the preamble: no session, invalid JSON, ambiguous workspace, feature off", async () => {
    const rows: RouterParityRow[] = [];
    const pick = (m: Method, p: string): Form => ({ m, p });
    const labelled = async (label: string, form: Form, body?: string) => {
      const row = await run(form, body);
      rows.push({ mode: label, method: row.method, path: row.path, status: row.status, body: row.body, services: row.services, featureChecks: row.featureChecks, featureKeys: row.featureKeys });
    };
    mode.auth = false;
    for (const form of [pick("POST", `${MR}/instances`), pick("DELETE", `${MR}/instances/i1`)]) {
      await labelled("no auth (POST and DELETE return 401; the GET helper redirects instead, measured below)", form);
    }
    mode.redirect = true;
    for (const form of [pick("GET", `${MR}/instances`), pick("GET", "organizations/o1/control/installations")]) {
      await labelled("GET without a session (the real helper redirects, which throws)", form);
    }
    mode.redirect = false;
    mode.auth = true;
    await labelled("invalid json", pick("POST", `${MR}/instances`), "{not json");
    mode.ambiguous = true;
    for (const form of [pick("GET", "organizations/o1/control/installations"), pick("GET", `${MR}/instances`), pick("POST", `${MR}/instances`), pick("DELETE", `${MR}/instances/i1`)]) {
      await labelled("ambiguous workspace", form);
    }
    mode.ambiguous = false;
    mode.featureOff = true;
    for (const form of [pick("GET", "organizations/o1/control/installations"), pick("GET", `${MR}/instances`), pick("POST", `${RC}/instances/i1/chat/messages`), pick("DELETE", `${MR}/instances/i1`), pick("GET", `${MR}/foo`)]) {
      await labelled("feature off", form);
    }
    mode.featureOff = false;
    expect(rows).toEqual(ROUTER_PARITY_MODES);
  });
});
