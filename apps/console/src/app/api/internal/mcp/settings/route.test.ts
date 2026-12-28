import { testRole } from "@/server/console/authorization/test-helpers";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  getMcpOrgSettings,
  MCP_SKILLS_ENABLED_DEFAULT,
  patchMcpOrgSettings,
  type McpOrgSettingsStore,
  type McpOrgSettingsWorkspace,
} from "@/server/mcp/org-settings";

import { GET, PATCH } from "./route";

// The organization's MCP settings (skills over MCP): who reads and who changes the switch, what PATCH accepts, and that a change
// goes through the one transactional write. The transaction and the audit row against Postgres are in
// `src/server/mcp/org-settings.db.test.ts`. See `.ravi/specs/console/mcp-bridges/CHECKS.md` (Skills).

const ORG = "11111111-1111-4111-8111-111111111111";
const USER = "22222222-2222-4222-8222-222222222222";

function workspace(role: string, mode = "authenticated"): McpOrgSettingsWorkspace {
  return { mode, user: { id: USER }, organization: { id: ORG }, membership: { role: testRole(role) } };
}

/** One organization's stored switch, written like `dbStore.write` (an audit entry per real change). */
function fakeStore(stored: boolean | null) {
  const state = { stored };
  const writes: Array<Parameters<McpOrgSettingsStore["write"]>[0]> = [];
  const audits: Array<{ before: boolean; after: boolean }> = [];
  const store: McpOrgSettingsStore = {
    async read(organizationId) {
      return organizationId === ORG ? state.stored : null;
    },
    async write(input) {
      writes.push(input);
      const before = state.stored ?? MCP_SKILLS_ENABLED_DEFAULT;
      const after = input.skillsEnabled;
      state.stored = after;
      if (before === after) return { before, after, changed: false };
      audits.push({ before, after });
      return { before, after, changed: true };
    },
  };
  return { store, state, writes, audits };
}

describe("/api/internal/mcp/settings", () => {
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

  test("refuses a request without a session, on both methods", async () => {
    const url = "https://console.example.test/api/internal/mcp/settings";
    const get = await GET(new Request(url));
    expect(get.status).toBe(401);
    expect(await get.json()).toEqual({ status: "error", code: "unauthorized" });
    const patch = await PATCH(
      new Request(url, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ skillsEnabled: false }) }),
    );
    expect(patch.status).toBe(401);
    expect(await patch.json()).toEqual({ status: "error", code: "unauthorized" });
  });

  test("both methods run behind the session, the selected organization and the console.connectors gate, in that order", () => {
    const source = readFileSync(join(import.meta.dir, "route.ts"), "utf8");
    const [getSource = "", patchSource = ""] = source.split("export async function PATCH");
    for (const [part, handler] of [
      [getSource, "getMcpOrgSettings(workspace)"],
      [patchSource, "patchMcpOrgSettings({ workspace, body, requestId })"],
    ] as const) {
      const session = part.indexOf('if (!authState) return jsonError(401, "unauthorized", requestId);');
      const selected = part.indexOf("if (workspace instanceof NextResponse) return workspace;");
      const gate = part.indexOf('assertInternalConsoleFeature(workspace, "console.connectors", requestId)');
      const gateReturn = part.indexOf("if (featureError) return featureError;");
      const call = part.indexOf(handler);
      expect(session).toBeGreaterThan(0);
      expect(selected).toBeGreaterThan(session);
      expect(gate).toBeGreaterThan(selected);
      expect(gateReturn).toBeGreaterThan(gate);
      expect(call).toBeGreaterThan(gateReturn);
    }
    // Only the two methods Next calls, nothing that would skip the gate.
    expect(source).not.toMatch(/export async function (POST|PUT|DELETE)\b/);
    // The change is checked for its origin and an impersonated session before the workspace is read.
    const refusal = patchSource.indexOf("mcpSettingsRequestRefusal({ request, auth: authState, expandsAuthority: orgSettingsBodyExpands(body) })");
    expect(refusal).toBeGreaterThan(patchSource.indexOf('if (!authState) return jsonError(401, "unauthorized", requestId);'));
    expect(patchSource.indexOf("if (refusal) return jsonError(refusal.status, refusal.code, requestId);")).toBeGreaterThan(refusal);
    expect(patchSource.indexOf("if (workspace instanceof NextResponse) return workspace;")).toBeGreaterThan(refusal);
  });

  test("refuses a change that does not come from the Console's own pages, before reading the workspace", async () => {
    process.env.RAVI_CONSOLE_ANONYMOUS_MODE = "true";
    const url = "https://console.example.test/api/internal/mcp/settings";
    for (const headers of [{ "sec-fetch-site": "cross-site" }, { origin: "https://evil.example" }, {}] as Array<Record<string, string>>) {
      const response = await PATCH(
        new Request(url, { method: "PATCH", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ skillsEnabled: true }) }),
      );
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ status: "error", code: "forbidden" });
    }
  });
});

describe("getMcpOrgSettings", () => {
  test("an organization without a row serves skills (the default is on)", async () => {
    const { store } = fakeStore(null);
    expect(MCP_SKILLS_ENABLED_DEFAULT).toBe(true);
    const result = await getMcpOrgSettings(workspace("owner"), store);
    expect(result).toEqual({ status: 200, body: { status: "ok", skillsEnabled: true, canManage: true } });
  });

  test("every member reads the stored switch; only owners and admins may change it", async () => {
    const { store } = fakeStore(false);
    for (const [role, canManage] of [
      ["owner", true],
      ["admin", true],
      ["developer", false],
      ["member", false],
      ["viewer", false],
      ["guest", false],
    ] as const) {
      const result = await getMcpOrgSettings(workspace(role), store);
      expect(result.status).toBe(200);
      expect(result.body).toEqual({ status: "ok", skillsEnabled: false, canManage });
    }
  });
});

describe("patchMcpOrgSettings", () => {
  const patch = (store: McpOrgSettingsStore, role: string, body: unknown, mode?: string) =>
    patchMcpOrgSettings({ workspace: workspace(role, mode), body, requestId: "req_skills" }, store);

  test("refuses everyone but owners and admins, before reading the body, and writes nothing", async () => {
    for (const role of ["developer", "member", "viewer", "guest", "unknown"]) {
      const { store, writes } = fakeStore(null);
      expect(await patch(store, role, { skillsEnabled: false })).toEqual({
        status: 403,
        body: { status: "error", code: "organization_forbidden" },
      });
      expect(await patch(store, role, "not a body")).toEqual({ status: 403, body: { status: "error", code: "organization_forbidden" } });
      expect(writes).toEqual([]);
    }
  });

  test("accepts exactly one boolean and nothing else", async () => {
    const { store, writes } = fakeStore(null);
    for (const body of [
      {},
      { skillsEnabled: "false" },
      { skillsEnabled: 0 },
      { skillsEnabled: null },
      { skillsEnabled: false, extra: true },
      [],
      null,
      "skillsEnabled",
    ]) {
      expect(await patch(store, "owner", body)).toEqual({ status: 400, body: { status: "error", code: "payload_invalid" } });
    }
    expect(writes).toEqual([]);
  });

  test("an owner or admin turns it off and on: one write each, an audit entry per real change, the actor and request carried", async () => {
    const { store, state, writes, audits } = fakeStore(null);
    expect(await patch(store, "admin", { skillsEnabled: false })).toEqual({
      status: 200,
      body: { status: "ok", skillsEnabled: false, canManage: true, changed: true },
    });
    expect(state.stored).toBe(false);
    expect(await patch(store, "owner", { skillsEnabled: false })).toEqual({
      status: 200,
      body: { status: "ok", skillsEnabled: false, canManage: true, changed: false },
    });
    expect(await patch(store, "owner", { skillsEnabled: true }, "anonymous")).toEqual({
      status: 200,
      body: { status: "ok", skillsEnabled: true, canManage: true, changed: true },
    });
    expect(audits).toEqual([
      { before: true, after: false },
      { before: false, after: true },
    ]);
    expect(writes.map((write) => [write.organizationId, write.skillsEnabled, write.actor, write.requestId])).toEqual([
      [ORG, false, { type: "user", userId: USER }, "req_skills"],
      [ORG, false, { type: "user", userId: USER }, "req_skills"],
      [ORG, true, { type: "anonymous", userId: USER }, "req_skills"],
    ]);
  });
});
