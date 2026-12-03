import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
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
import { disableAppHooks, isAppHookEnabled, listAppHookBindings } from "./bindings.js";
import { buildAppHooksOnPlan } from "./owner-command.js";

let stateDir: string;
const oldCwd = process.cwd();
const oldStateDir = process.env.RAVI_STATE_DIR;
const nowMs = 1_000_000;

function writeApp(match?: { tools: string[] }, command = "bun ./hook.ts"): string {
  const dir = join(stateDir, "apps", "afterdemo");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "ravi.app.json");
  writeFileSync(
    path,
    JSON.stringify({
      schema: "ravi.app/v1",
      id: "afterdemo",
      name: "After demo",
      version: "1.0.0",
      description: "test",
      interfaces: { cli: { command } },
      context: { allow: [] },
      permissions: { required: [], optional: [], mutating: [] },
      operations: { "afterdemo.hooks.after": { interface: "cli", command } },
      hooks: { toolAfter: { operation: "afterdemo.hooks.after", ...(match ? { match } : {}) } },
      health: {},
    }),
  );
  return path;
}

describe("switching an app's tool-after hook on from a turn", () => {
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
    stateDir = await createIsolatedRaviState("ravi-app-tool-after-owner-");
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

  it("shows the tools, the output risk and the manifest sha, and pins that sha to the binding on approval", async () => {
    writeApp({ tools: ["Bash", "Read"] });
    const plan = buildAppHooksOnPlan("afterdemo", "nba", "toolAfter");
    const card = describeOwnerPlan(plan, requester, "en").lines.join("\n");
    expect(card).toContain("OUTPUT");
    expect(card).toContain("Tools the app asked to see: Bash,Read.");
    expect(card).toContain(String(plan.pins.manifestSha256));

    const { request } = await requestGrant({ plan, requester }, deps());
    expect(approve(request.id).outcome).toBe("applied");
    expect(isAppHookEnabled("afterdemo", "nba", "toolAfter")).toBe(true);
    // The binding keeps the manifest the owner saw: it is what the runtime compares on every tool call.
    expect(listAppHookBindings({ agentId: "nba" })).toEqual([
      expect.objectContaining({ appId: "afterdemo", hook: "toolAfter", manifestSha256: plan.pins.manifestSha256 }),
    ]);
  });

  it("says EVERY tool in words, with the star, when the app names none or only the star", async () => {
    writeApp();
    const none = describeOwnerPlan(buildAppHooksOnPlan("afterdemo", "nba", "toolAfter"), requester, "pt").lines.join(
      "\n",
    );
    expect(none).toContain("TODAS as ferramentas (*)");
    writeApp({ tools: ["*"] });
    const star = describeOwnerPlan(buildAppHooksOnPlan("afterdemo", "nba", "toolAfter"), requester, "en").lines.join(
      "\n",
    );
    expect(star).toContain("EVERY tool (*)");
    expect(star).not.toContain("Tools the app asked to see: *");
  });

  it("pins the new manifest when it is switched on again, and keeps the pin when turned off and on", async () => {
    writeApp({ tools: ["Bash"] });
    const first = buildAppHooksOnPlan("afterdemo", "nba", "toolAfter");
    approve((await requestGrant({ plan: first, requester }, deps())).request.id);
    disableAppHooks({ appId: "afterdemo", agentId: "nba" });
    writeApp({ tools: ["Bash", "Read"] });
    const second = buildAppHooksOnPlan("afterdemo", "nba", "toolAfter");
    expect(second.pins.manifestSha256).not.toBe(first.pins.manifestSha256);
    approve((await requestGrant({ plan: second, requester }, deps())).request.id);
    expect(listAppHookBindings({ agentId: "nba" })[0]?.manifestSha256).toBe(String(second.pins.manifestSha256));
  });
});
