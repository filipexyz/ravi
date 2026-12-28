import { testRole } from "@/server/console/authorization/test-helpers";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  patchBridgeCapabilityClasses,
  type BridgeClassesDeps,
  type BridgeClassesWorkspace,
} from "@/server/mcp/bridge-classes";
import type { updateBridgeCapabilityClasses } from "@/server/mcp/write";

import { PATCH } from "./route";

// The "Allow changes" switch of a bridge: who may change it, what it accepts, and that the change goes through the one
// transactional write with its audit event. The transaction and the audit row against Postgres are in
// `src/server/mcp/bridge-classes.db.test.ts`. See `.ravi/specs/console/mcp-bridges/CHECKS.md` (Capability classes & step-up).

const ORG = "11111111-1111-4111-8111-111111111111";
const USER = "22222222-2222-4222-8222-222222222222";
const BRIDGE = "33333333-3333-4333-8333-333333333333";
const PROJECT = "44444444-4444-4444-8444-444444444444";

type UpdateInput = Parameters<typeof updateBridgeCapabilityClasses>[0];
type StoredBridge = { projectId: string; classes: string[]; managed?: boolean; revoked?: boolean };

function workspace(role: string, mode = "authenticated"): BridgeClassesWorkspace {
  return { mode, user: { id: USER }, organization: { id: ORG }, membership: { role: testRole(role) } };
}

/** A store of one organization's bridges that behaves like `updateBridgeCapabilityClasses`, so the handler's decisions show. */
function fakeStore(bridges: Record<string, StoredBridge>, projectRoles: Record<string, string> = {}) {
  const updates: Array<Omit<UpdateInput, "canChange">> = [];
  const audits: Array<{ before: string[]; after: string[] }> = [];
  const projectRoleLookups: Array<{ userId: string; projectId: string }> = [];
  const update: typeof updateBridgeCapabilityClasses = async (input) => {
    const { canChange, ...rest } = input;
    updates.push(rest);
    const bridge = input.organizationId === ORG ? bridges[input.bridgeId] : undefined;
    if (!bridge) return { status: "not_found" };
    if (!(await canChange({ projectId: bridge.projectId }))) return { status: "forbidden" };
    if (bridge.managed) return { status: "managed" };
    if (bridge.revoked) return { status: "revoked" };
    const before = bridge.classes;
    const after = [...input.classes];
    const changed = before.join() !== after.join();
    if (changed) {
      bridge.classes = after;
      audits.push({ before, after });
    }
    return { status: "updated", bridgeId: input.bridgeId, projectId: bridge.projectId, before, after, changed };
  };
  const deps: BridgeClassesDeps = {
    update,
    projectRole: async (input) => {
      projectRoleLookups.push(input);
      const key = projectRoles[input.projectId];
      return key ? testRole(key, "project") : null;
    },
  };
  return { deps, updates, audits, projectRoleLookups, bridges };
}

const patch = (deps: BridgeClassesDeps, role: string, body: unknown, bridgeId = BRIDGE, mode?: string) =>
  patchBridgeCapabilityClasses({ workspace: workspace(role, mode), bridgeId, body, requestId: "req_classes" }, deps);

describe("PATCH /api/internal/mcp/bridges/:bridgeId", () => {
  const saved = { anonymous: process.env.RAVI_CONSOLE_ANONYMOUS_MODE, workos: process.env.WORKOS_API_KEY };

  beforeEach(() => {
    delete process.env.RAVI_CONSOLE_ANONYMOUS_MODE;
    delete process.env.WORKOS_API_KEY;
  });

  afterEach(() => {
    if (saved.anonymous === undefined) delete process.env.RAVI_CONSOLE_ANONYMOUS_MODE;
    else process.env.RAVI_CONSOLE_ANONYMOUS_MODE = saved.anonymous;
    if (saved.workos === undefined) delete process.env.WORKOS_API_KEY;
    else process.env.WORKOS_API_KEY = saved.workos;
  });

  test("refuses a request without a session", async () => {
    const response = await PATCH(
      new Request(`https://console.example.test/api/internal/mcp/bridges/${BRIDGE}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ allowedCapabilityClasses: ["read", "write"] }),
      }),
      { params: Promise.resolve({ bridgeId: BRIDGE }) },
    );
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ status: "error", code: "unauthorized" });
  });

  test("runs behind the session, the selected organization and the console.connectors gate, in that order", () => {
    const source = readFileSync(join(import.meta.dir, "route.ts"), "utf8");
    const session = source.indexOf('if (!authState) return jsonError(401, "unauthorized", requestId);');
    const selected = source.indexOf("if (workspace instanceof NextResponse) return workspace;");
    const gate = source.indexOf('assertInternalConsoleFeature(workspace, "console.connectors", requestId)');
    const gateReturn = source.indexOf("if (featureError) return featureError;");
    const handler = source.indexOf("patchBridgeCapabilityClasses({ workspace, bridgeId, body, requestId })");
    expect(session).toBeGreaterThan(0);
    expect(selected).toBeGreaterThan(session);
    expect(gate).toBeGreaterThan(selected);
    expect(gateReturn).toBeGreaterThan(gate);
    expect(handler).toBeGreaterThan(gateReturn);
    // The route exports only the handler Next calls: no POST or GET that would skip it.
    expect(source).not.toMatch(/export async function (GET|POST|PUT|DELETE)\b/);
    // The change is checked for its origin and an impersonated session before the workspace is read.
    const refusal = source.indexOf("mcpSettingsRequestRefusal({ request, auth: authState, expandsAuthority: bridgeClassesBodyExpands(body) })");
    expect(refusal).toBeGreaterThan(session);
    expect(source.indexOf("if (refusal) return jsonError(refusal.status, refusal.code, requestId);")).toBeGreaterThan(refusal);
    expect(selected).toBeGreaterThan(refusal);
  });

  test("refuses a change that does not come from the Console's own pages, before reading the workspace", async () => {
    process.env.RAVI_CONSOLE_ANONYMOUS_MODE = "true";
    for (const headers of [{ "sec-fetch-site": "cross-site" }, { origin: "https://evil.example" }, {}] as Array<Record<string, string>>) {
      const response = await PATCH(
        new Request(`https://console.example.test/api/internal/mcp/bridges/${BRIDGE}`, {
          method: "PATCH",
          headers: { "content-type": "application/json", ...headers },
          body: JSON.stringify({ allowedCapabilityClasses: ["read", "write"] }),
        }),
        { params: Promise.resolve({ bridgeId: BRIDGE }) },
      );
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ status: "error", code: "forbidden" });
    }
  });
});

describe("patchBridgeCapabilityClasses", () => {
  test("accepts only [\"read\"] or [\"read\",\"write\"] and changes nothing otherwise", async () => {
    const store = fakeStore({ [BRIDGE]: { projectId: PROJECT, classes: ["read"] } });
    for (const body of [
      null,
      "read",
      [],
      {},
      { allowedCapabilityClasses: [] },
      { allowedCapabilityClasses: ["write"] },
      { allowedCapabilityClasses: ["write", "read"] },
      { allowedCapabilityClasses: ["read", "read"] },
      { allowedCapabilityClasses: ["read", "write", "destructive"] },
      { allowedCapabilityClasses: ["read", "destructive"] },
      { allowedCapabilityClasses: "read" },
      { allowedCapabilityClasses: ["read"], extra: true },
    ]) {
      expect(await patch(store.deps, "owner", body)).toEqual({ status: 400, body: { status: "error", code: "payload_invalid" } });
    }
    expect(store.updates).toHaveLength(0);
    expect(store.bridges[BRIDGE]!.classes).toEqual(["read"]);
  });

  test("a bridge id that is not a uuid is not found, without a lookup", async () => {
    const store = fakeStore({});
    expect(await patch(store.deps, "owner", { allowedCapabilityClasses: ["read"] }, "not-a-uuid")).toEqual({
      status: 404,
      body: { status: "error", code: "bridge_not_found" },
    });
    expect(store.updates).toHaveLength(0);
  });

  test("organization owners and admins turn changes on and off, and each change is one audited write", async () => {
    for (const role of ["owner", "admin"]) {
      const store = fakeStore({ [BRIDGE]: { projectId: PROJECT, classes: ["read"] } });
      const on = await patch(store.deps, role, { allowedCapabilityClasses: ["read", "write"] });
      expect(on).toEqual({
        status: 200,
        body: { status: "ok", bridgeId: BRIDGE, allowedCapabilityClasses: ["read", "write"], changed: true },
      });
      const off = await patch(store.deps, role, { allowedCapabilityClasses: ["read"] });
      expect(off.body).toMatchObject({ allowedCapabilityClasses: ["read"], changed: true });
      expect(store.audits).toEqual([
        { before: ["read"], after: ["read", "write"] },
        { before: ["read", "write"], after: ["read"] },
      ]);
      expect(store.updates[0]).toMatchObject({
        organizationId: ORG,
        bridgeId: BRIDGE,
        classes: ["read", "write"],
        actor: { type: "user", userId: USER },
        requestId: "req_classes",
      });
    }
  });

  test("turning changes on takes write access to the bridge's project, the access that creates a bridge with changes", async () => {
    const allowed: Array<{ role: string; projectRole?: string }> = [
      { role: "developer" },
      { role: "viewer", projectRole: "project_admin" },
      { role: "viewer", projectRole: "developer" },
      { role: "billing", projectRole: "developer" },
    ];
    for (const { role, projectRole } of allowed) {
      const store = fakeStore({ [BRIDGE]: { projectId: PROJECT, classes: ["read"] } }, projectRole ? { [PROJECT]: projectRole } : {});
      expect((await patch(store.deps, role, { allowedCapabilityClasses: ["read", "write"] })).status).toBe(200);
      expect(store.bridges[BRIDGE]!.classes).toEqual(["read", "write"]);
      if (projectRole) expect(store.projectRoleLookups).toContainEqual({ userId: USER, projectId: PROJECT });
    }
  });

  test("viewers, billing, project viewers and other projects' members may not turn changes on, and nothing changes", async () => {
    const OTHER = "5a5a5a5a-5a5a-4a5a-8a5a-5a5a5a5a5a5a";
    const cases: Array<{ role: string; projectRoles?: Record<string, string> }> = [
      { role: "viewer" },
      { role: "billing" },
      { role: "viewer", projectRoles: { [PROJECT]: "viewer" } },
      { role: "viewer", projectRoles: { [OTHER]: "project_admin" } },
      { role: "OWNER" },
      { role: "" },
    ];
    for (const { role, projectRoles } of cases) {
      const store = fakeStore({ [BRIDGE]: { projectId: PROJECT, classes: ["read"] } }, projectRoles ?? {});
      expect(await patch(store.deps, role, { allowedCapabilityClasses: ["read", "write"] })).toEqual({
        status: 403,
        body: { status: "error", code: "bridge_forbidden" },
      });
      expect(store.bridges[BRIDGE]!.classes).toEqual(["read"]);
      expect(store.audits).toHaveLength(0);
    }
  });

  test("turning changes off only takes read access: a project viewer may, a member outside the project may not", async () => {
    const viewer = fakeStore({ [BRIDGE]: { projectId: PROJECT, classes: ["read", "write"] } }, { [PROJECT]: "viewer" });
    expect((await patch(viewer.deps, "viewer", { allowedCapabilityClasses: ["read"] })).body).toMatchObject({
      allowedCapabilityClasses: ["read"],
      changed: true,
    });
    expect(viewer.audits).toEqual([{ before: ["read", "write"], after: ["read"] }]);
    // The viewer still cannot turn them back on.
    expect((await patch(viewer.deps, "viewer", { allowedCapabilityClasses: ["read", "write"] })).status).toBe(403);

    for (const role of ["viewer", "billing"]) {
      const outside = fakeStore(
        { [BRIDGE]: { projectId: PROJECT, classes: ["read", "write"] } },
        { "5a5a5a5a-5a5a-4a5a-8a5a-5a5a5a5a5a5a": "project_admin" },
      );
      expect((await patch(outside.deps, role, { allowedCapabilityClasses: ["read"] })).status).toBe(403);
      expect(outside.bridges[BRIDGE]!.classes).toEqual(["read", "write"]);
    }
  });

  test("an unknown bridge, a managed one and a revoked one are refused with their own codes", async () => {
    const managed = "66666666-6666-4666-8666-666666666666";
    const revoked = "77777777-7777-4777-8777-777777777777";
    const store = fakeStore({
      [managed]: { projectId: PROJECT, classes: ["read", "write"], managed: true },
      [revoked]: { projectId: PROJECT, classes: ["read"], revoked: true },
    });
    const body = { allowedCapabilityClasses: ["read"] };
    expect(await patch(store.deps, "owner", body)).toEqual({ status: 404, body: { status: "error", code: "bridge_not_found" } });
    expect(await patch(store.deps, "owner", body, managed)).toEqual({ status: 409, body: { status: "error", code: "bridge_managed" } });
    expect(await patch(store.deps, "owner", { allowedCapabilityClasses: ["read", "write"] }, revoked)).toEqual({
      status: 409,
      body: { status: "error", code: "bridge_revoked" },
    });
    expect(store.bridges[managed]!.classes).toEqual(["read", "write"]);
    expect(store.bridges[revoked]!.classes).toEqual(["read"]);
    expect(store.audits).toHaveLength(0);
  });

  test("setting the classes a bridge already has answers ok without a change", async () => {
    const store = fakeStore({ [BRIDGE]: { projectId: PROJECT, classes: ["read", "write"] } });
    expect((await patch(store.deps, "admin", { allowedCapabilityClasses: ["read", "write"] })).body).toMatchObject({
      changed: false,
    });
    expect(store.audits).toHaveLength(0);
  });

  test("an anonymous local workspace is audited as anonymous", async () => {
    const store = fakeStore({ [BRIDGE]: { projectId: PROJECT, classes: ["read"] } });
    await patch(store.deps, "owner", { allowedCapabilityClasses: ["read", "write"] }, BRIDGE, "anonymous");
    expect(store.updates[0]!.actor).toEqual({ type: "anonymous", userId: USER });
  });
});
