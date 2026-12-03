import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  APPROVAL_TEST_SLACK_OWNER_PHONE,
  APPROVAL_TEST_SUPERADMIN_PHONE,
  seedApprovalContact,
} from "../../approval/test-support.js";
import { addContactTag } from "../../contacts.js";
import { setPermissionAuditPublisherForTest } from "../../permissions/denials.js";
import { describeOwnerPlan } from "../../permissions/grant-requests/describe-app.js";
import { GRANT_REQUEST_TTL_MS, decideGrantRequest, requestGrant } from "../../permissions/grant-requests/service.js";
import type { GrantApprovalChannelAdapter, ReachableContact } from "../../permissions/grant-requests/types.js";
import { dbCreateAgent } from "../../router/router-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import type { RuntimeLaunchPrompt } from "../../runtime/message-types.js";
import { isAppHookEnabled } from "./bindings.js";
import { buildAppHooksOnPlan } from "./owner-command.js";
import { type AppPromptHookTraceEvent, withAppPromptHooks } from "./prompt-preamble.js";

let stateDir: string;
const oldCwd = process.cwd();
const oldStateDir = process.env.RAVI_STATE_DIR;
const nowMs = 1_000_000;

function writeApp(command = "bun ./hook.ts", key?: { allow: string[] }): string {
  const dir = join(stateDir, "apps", "hookdemo");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "ravi.app.json");
  writeFileSync(
    path,
    JSON.stringify({
      schema: "ravi.app/v1",
      id: "hookdemo",
      name: "Hook demo",
      version: "1.0.0",
      description: "test",
      interfaces: { cli: { command } },
      context: { allow: key?.allow ?? [] },
      permissions: { required: [], optional: [], mutating: [] },
      operations: { "hookdemo.hooks.prompt": { interface: "cli", command } },
      hooks: { prompt: { operation: "hookdemo.hooks.prompt", ...(key ? { context: true } : {}) } },
      health: {},
    }),
  );
  return path;
}

describe("switching an app's prompt hook on from a turn", () => {
  let owner: ReturnType<typeof seedApprovalContact>;
  let adapter: GrantApprovalChannelAdapter;
  const requester = { agentId: "nba", sessionName: "nba-dm", channel: "whatsapp" };
  const deps = () => ({ now: () => nowMs, adapters: () => [adapter], ttlMs: GRANT_REQUEST_TTL_MS });
  const approve = (requestId: string) => {
    const decided = decideGrantRequest(
      {
        requestId,
        decision: "approve",
        actor: { channel: "whatsapp", senderId: APPROVAL_TEST_SLACK_OWNER_PHONE },
        deliveredTo: owner.id,
      },
      deps(),
    );
    if (decided.kind !== "decided") throw new Error(`not decided: ${decided.kind}`);
    return decided.request;
  };

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-app-hooks-owner-");
    process.chdir(stateDir);
    process.env.RAVI_STATE_DIR = stateDir;
    setPermissionAuditPublisherForTest(async () => {});
    owner = seedApprovalContact({ phone: APPROVAL_TEST_SLACK_OWNER_PHONE, name: "Owner", tags: ["permission.admin"] });
    addContactTag(owner.id, "permission-owner");
    seedApprovalContact({ phone: APPROVAL_TEST_SUPERADMIN_PHONE, name: "Admin", tags: ["permission.admin"] });
    const reachable: ReachableContact[] = [{ contactId: owner.id, address: {} }];
    adapter = {
      channel: "chan-a",
      listReachableContacts: () => reachable,
      deliver: async () => ({ ref: { messageId: "m-1" } }),
    };
    dbCreateAgent({ id: "nba", cwd: stateDir });
  });

  afterEach(async () => {
    process.chdir(oldCwd);
    if (oldStateDir === undefined) delete process.env.RAVI_STATE_DIR;
    else process.env.RAVI_STATE_DIR = oldStateDir;
    setPermissionAuditPublisherForTest();
    await cleanupIsolatedRaviState(stateDir);
  });

  it("shows the owner the app, the agent, the command on every turn and the manifest sha, and switches it on", async () => {
    writeApp();
    const plan = buildAppHooksOnPlan("hookdemo", "nba");
    const card = describeOwnerPlan(plan, requester, "pt").lines.join("\n");
    expect(card).toContain("app hookdemo");
    expect(card).toContain("agente nba");
    expect(card).toContain("bun ./hook.ts");
    expect(card).toContain(String(plan.pins.manifestSha256));
    expect(card).toContain("inclusive de contato externo");

    const { request } = await requestGrant({ plan, requester }, deps());
    expect(isAppHookEnabled("hookdemo", "nba", "prompt")).toBe(false);
    expect(approve(request.id).outcome).toBe("applied");
    expect(isAppHookEnabled("hookdemo", "nba", "prompt")).toBe(true);
    await expect(requestGrant({ plan, requester }, deps())).rejects.toMatchObject({ code: "already_held" });
  });

  it("switches nothing on when the manifest changed after the request", async () => {
    writeApp();
    const { request } = await requestGrant({ plan: buildAppHooksOnPlan("hookdemo", "nba"), requester }, deps());
    writeApp("bun ./other-hook.ts");
    const decided = approve(request.id);
    expect(decided.outcome).toBe("failed");
    expect(decided.reason).toContain("changed after the request");
    expect(isAppHookEnabled("hookdemo", "nba", "prompt")).toBe(false);
  });

  it("shows the owner the key the hook asks for, its capabilities and that the turn bounds it (review of #1260, N1)", () => {
    writeApp("bun ./hook.ts", { allow: ["execute:group:bases", "execute:group:sessions"] });
    const plan = buildAppHooksOnPlan("hookdemo", "nba");
    expect(plan.pins.context).toBe(true);
    expect(plan.pins.contextAllow).toBe("execute:group:bases, execute:group:sessions");
    for (const language of ["pt", "en"] as const) {
      const card = describeOwnerPlan(plan, requester, language).lines.join("\n");
      expect(card).toContain("execute:group:bases, execute:group:sessions");
      expect(card).toContain(
        language === "pt" ? "chave própria para chamar o Ravi ao vivo" : "its own key to call Ravi live",
      );
      expect(card).toContain(language === "pt" ? "nunca mais que o turno" : "never more than the turn");
    }
    writeApp();
    const noKey = describeOwnerPlan(buildAppHooksOnPlan("hookdemo", "nba"), requester, "pt").lines.join("\n");
    expect(noKey).toContain("não recebe chave");
  });

  it("a manifest changed after the approval gets no key (nor hook) until the owner approves it again (N2)", async () => {
    const path = writeApp("bun ./hook.ts", { allow: ["execute:group:bases"] });
    const first = buildAppHooksOnPlan("hookdemo", "nba");
    expect(approve((await requestGrant({ plan: first, requester }, deps())).request.id).outcome).toBe("applied");
    expect(
      isAppHookEnabled("hookdemo", "nba", "prompt", {
        manifestSha256: String(first.pins.manifestSha256),
        command: String(first.pins.command),
      }),
    ).toBe(true);

    const issued: string[] = [];
    const traces: AppPromptHookTraceEvent[] = [];
    const turn = async () =>
      withAppPromptHooks(
        { prompt: "oi", _runtimePrompt: "oi" } as RuntimeLaunchPrompt,
        { agentId: "nba", sessionName: "nba-dm" },
        {
          run: async () => ({ ok: true, blocks: [], ms: 1 }),
          issueKey: (input) => {
            issued.push(input.appId);
            return { ok: false, reason: "stub" };
          },
          isLoopTurn: () => false,
          record: (event) => traces.push(event),
        },
      );
    await turn();
    expect(issued).toEqual(["hookdemo"]);

    // The app widens what its key asks for after the approval: the hook (and so its key) waits for a new approval.
    writeFileSync(
      path,
      readFileSync(path, "utf8").replace('"execute:group:bases"', '"execute:group:bases","execute:group:sessions"'),
    );
    await turn();
    expect(issued).toEqual(["hookdemo"]);
    const last = traces.at(-1)?.outcome;
    expect(last && !last.ok ? last.code : "").toBe("APP_HOOK_MANIFEST_CHANGED");

    // Asking again is not "already held", and the new approval brings the key back.
    const second = buildAppHooksOnPlan("hookdemo", "nba");
    expect(approve((await requestGrant({ plan: second, requester }, deps())).request.id).outcome).toBe("applied");
    await turn();
    expect(issued).toEqual(["hookdemo", "hookdemo"]);
  });

  it("refuses an app without a prompt hook and an unknown agent before anyone is asked", () => {
    writeApp();
    expect(() => buildAppHooksOnPlan("hookdemo", "ghost")).toThrow(/no agent "ghost"/);
    expect(() => buildAppHooksOnPlan("nope", "nba")).toThrow(/App not found/);
  });
});
