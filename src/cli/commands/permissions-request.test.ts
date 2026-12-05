import "reflect-metadata";
import "../../permissions/source/owner-check.js";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  APPROVAL_TEST_SLACK_OWNER_PHONE,
  APPROVAL_TEST_STRANGER_PHONE,
  APPROVAL_TEST_SUPERADMIN_PHONE,
  APPROVAL_TEST_WA_OWNER_PHONE,
  seedApprovalContact,
} from "../../approval/test-support.js";
import { materializeSubjectCapabilities } from "../../permissions/provider-runtime.js";
import { canWithCapabilities } from "../../permissions/capability-snapshot.js";
import { agentContactSandboxOf, agentRuntimeProfileOf } from "../../permissions/grant-requests/apply-agent.js";
import { runApprovedAgentContactSandboxChange, runApprovedBreakGlassGrant } from "../../permissions/break-glass.js";
import { addContactTag, blockContact, removeContactTag } from "../../contacts.js";
import { dbGetContactChatGrant, dbListContactChatGrants } from "../../permissions/contact-chat-grants.js";
import { setPermissionAuditPublisherForTest } from "../../permissions/denials.js";
import {
  decideGrantRequest,
  registerGrantApprovalAdapter,
  resetGrantApprovalAdaptersForTest,
  setGrantRequestClockForTest,
} from "../../permissions/grant-requests/service.js";
import type { GrantApprovalChannelAdapter } from "../../permissions/grant-requests/types.js";
import { getGrantRequest, listOpenGrantRequests } from "../../permissions/grant-requests/store.js";
import { dbCreateAgent, dbGetAgent, dbUpdateAgent, dbUpsertChat } from "../../router/router-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { runWithContext } from "../context.js";
import { getCommandAccessMetadata, getCommandsMetadata, getOptionsMetadata } from "../decorators.js";
import { PermissionsCommands, requestFullAccessApproval } from "./permissions.js";
import { sendOwnerRequest } from "../app-owner-request.js";
import { registerOwnerCommand } from "../../permissions/grant-requests/owner-commands.js";
import { AgentsCommands } from "./agents.js";

let stateDir: string | null = null;
let delivered: Array<{ contactId: string; requestId: string }> = [];

/**
 * A blocked contact that still holds the owner tag: data from before "the owner is never blocked". It cannot be made
 * through the commands any more, so the tag goes back after the block.
 */
function blockOwnerLikeOldData() {
  removeContactTag(APPROVAL_TEST_WA_OWNER_PHONE, "permission-owner");
  blockContact(APPROVAL_TEST_WA_OWNER_PHONE);
  addContactTag(APPROVAL_TEST_WA_OWNER_PHONE, "permission-owner");
}

describe("permissions request / request-status", () => {
  let admin: ReturnType<typeof seedApprovalContact>;
  let grantee: ReturnType<typeof seedApprovalContact>;
  let chatId: string;

  function register(options: { reachable?: boolean; failDelivery?: boolean } = {}) {
    const adapter: GrantApprovalChannelAdapter = {
      channel: "test-channel",
      listReachableContacts: () => (options.reachable === false ? [] : [{ contactId: admin.id, address: {} }]),
      deliver: async ({ request, contactId }) => {
        if (options.failDelivery) throw new Error("channel is down");
        delivered.push({ contactId, requestId: request.id });
        return { ref: { messageId: "m1" } };
      },
    };
    registerGrantApprovalAdapter(adapter);
  }

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-permissions-request-");
    setPermissionAuditPublisherForTest(async () => {});
    resetGrantApprovalAdaptersForTest();
    delivered = [];
    admin = seedApprovalContact({ phone: APPROVAL_TEST_SLACK_OWNER_PHONE, name: "Admin", tags: ["permission.admin"] });
    // Every grant request is offered to the installation owner only (04/12/2026).
    addContactTag(admin.id, "permission-owner");
    grantee = seedApprovalContact({ phone: APPROVAL_TEST_STRANGER_PHONE, name: "Breno", tags: ["lead"] });
    chatId = dbUpsertChat({
      channel: "whatsapp",
      instanceId: "main",
      platformChatId: "120363000000000001@g.us",
      chatType: "group",
      title: "Rbbt <> X-One",
    }).id;
    for (const [id, profile] of [
      ["xone", "full-access"],
      ["chatonly", "chat-only"],
      ["plain", undefined],
    ] as const) {
      dbCreateAgent({ id, cwd: `/tmp/${id}` });
      if (profile) dbUpdateAgent(id, { defaults: { runtimePermissions: { profile } } });
    }
  });

  afterEach(async () => {
    setPermissionAuditPublisherForTest();
    resetGrantApprovalAdaptersForTest();
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  function request(
    input: Partial<Parameters<typeof requestFullAccessApproval>[0]> = {},
    source?: { channel: string; accountId: string; chatId: string } | null,
  ) {
    return runWithContext(
      {
        agentId: "main",
        sessionName: "main",
        suppressCliOutput: true,
        ...(source === null ? {} : { source: source ?? { channel: "slack", accountId: "main", chatId: "D1" } }),
      },
      () =>
        requestFullAccessApproval({
          profile: "full-access",
          to: `contact:${grantee.id}`,
          chat: chatId,
          agentId: "xone",
          execute: true,
          ...input,
        }),
    ).catch((error: unknown) => error);
  }

  it("asks the approvers and returns at once, whatever channel the turn came from", async () => {
    register();

    const fromSlack = await request({}, { channel: "slack", accountId: "main", chatId: "D1" });
    expect(fromSlack).toMatchObject({
      status: "pending",
      contactId: grantee.id,
      chatId,
      agent: "xone",
      reused: false,
      deliveries: [{ contactId: admin.id, channel: "test-channel" }],
    });
    // A second ask for the same plan from a turn of another channel reuses the open request.
    const fromWhatsapp = await request({}, { channel: "whatsapp", accountId: "main", chatId: "G1" });
    const fromTerminal = await request({}, null);
    expect(fromWhatsapp).toMatchObject({ status: "pending", reused: true });
    expect(fromTerminal).toMatchObject({ status: "pending", reused: true });
    expect(delivered).toHaveLength(1);
    expect(dbListContactChatGrants({ contactId: grantee.id })).toEqual([]);
  });

  it("only plans without --execute: nobody is asked", async () => {
    register();

    const error = await request({ execute: false });

    expect(error).toMatchObject({ code: "WRITE_REQUIRES_EXECUTE", exitCode: 3 });
    expect(delivered).toEqual([]);
  });

  it("fails closed with a clear code when nobody can be asked", async () => {
    // No adapter at all (for example a CLI outside the daemon).
    expect(await request()).toMatchObject({ code: "FULL_ACCESS_APPROVAL_UNAVAILABLE", exitCode: 3 });
    register({ reachable: false });
    expect(await request()).toMatchObject({ code: "FULL_ACCESS_APPROVER_UNAVAILABLE", exitCode: 3 });
    resetGrantApprovalAdaptersForTest();
    register({ failDelivery: true });
    expect(await request()).toMatchObject({ code: "FULL_ACCESS_APPROVER_UNREACHABLE", exitCode: 3 });
    expect(dbListContactChatGrants({ contactId: grantee.id })).toEqual([]);
  });

  it("refuses a contact who already holds full access in that chat, in the plan too, asking nobody", async () => {
    register();
    // 24/11: an admin (the operator) asked full access for themselves; the card went to another admin.
    for (const execute of [true, false]) {
      const error = await request({ to: `contact:${admin.id}`, execute });
      expect(error).toMatchObject({ code: "FULL_ACCESS_ALREADY_HELD", exitCode: 3 });
      const message = (error as Error).message;
      expect(message).toContain(`Contact ${admin.id} already holds full access in chat ${chatId}`);
      // Says only what holds: the grant adds nothing; it never claims their turns run with the whole agent.
      expect(message).toContain("would add nothing to what their own turns hold");
      expect(message).not.toContain("whole authority");
      // Nothing was open, so nothing was closed, in the plan or the real request.
      expect(message).not.toContain("was closed");
      const suggestedAction = (error as { details?: { suggestedAction?: string } }).details?.suggestedAction;
      // In a governed chat their turn is narrowed to those grants: automation stays refused there too,
      // except a cron job bound to that chat, unless their own power outside the chat covers the agent.
      expect(suggestedAction).toContain("a chat governed by contact grants");
      expect(suggestedAction).toContain("unless their full access comes from their own permissions outside that chat");
      expect(suggestedAction).toContain("a cron job bound to that chat is allowed");
      expect(suggestedAction).toContain("No chat grant lifts either");
    }
    expect(delivered).toEqual([]);
    expect(dbListContactChatGrants({ contactId: admin.id })).toEqual([]);
  });

  it("accepts only full-access, one contact, one chat and an executor that already holds admin", async () => {
    register();

    expect(await request({ profile: "bootstrap" })).toMatchObject({ code: "USAGE_ERROR" });
    expect(await request({ to: `contact:${grantee.id},contact:other` })).toMatchObject({ code: "USAGE_ERROR" });
    expect(await request({ to: "agent:xone" })).toMatchObject({ code: "USAGE_ERROR" });
    expect(await request({ chat: undefined })).toMatchObject({ code: "USAGE_ERROR" });
    expect(await request({ agentId: undefined })).toMatchObject({ code: "USAGE_ERROR" });
    expect(await request({ agentId: "no-such-agent" })).toMatchObject({ code: "USAGE_ERROR" });
    // A chat-only executor drops every capability: raising its ceiling would do nothing.
    expect(await request({ agentId: "chatonly" })).toMatchObject({ code: "FULL_ACCESS_EXECUTOR_CEILING", exitCode: 3 });
    // Only the owner may approve: with the only admin no longer the owner, nobody is asked.
    removeContactTag(admin.id, "permission-owner");
    expect(await request({ agentId: "plain" })).toMatchObject({
      code: "FULL_ACCESS_APPROVER_UNAVAILABLE",
      exitCode: 3,
    });
    addContactTag(admin.id, "permission-owner");
    expect(delivered).toEqual([]);
  });

  it("reports the request state, and 'applied' only once the grant is read back in place", async () => {
    register();
    const asked = (await request()) as { requestId: string };
    const status = () =>
      runWithContext({ suppressCliOutput: true }, () => new PermissionsCommands().requestStatus(asked.requestId, true));

    expect(status()).toMatchObject({ status: "pending", applied: false, contactId: grantee.id, agent: "xone" });

    decideGrantRequest({
      requestId: asked.requestId,
      decision: "approve",
      deliveredTo: admin.id,
      actor: { channel: "test-channel", senderId: APPROVAL_TEST_SLACK_OWNER_PHONE },
    });

    expect(status()).toMatchObject({
      status: "approved",
      applied: true,
      decidedByContactId: admin.id,
      decidedVia: "test-channel",
    });
    expect(
      dbGetContactChatGrant({
        contactId: grantee.id,
        profileSlug: "permission-admin",
        scopeType: "chat",
        scopeId: chatId,
      }),
    ).not.toBeNull();
    // The revoke command the request printed really removes the grant.
    const revoked = runWithContext({ suppressCliOutput: true }, () =>
      new PermissionsCommands().deny("permission-admin", `contact:${grantee.id}`, chatId, undefined, false, true, true),
    );
    expect(revoked.changedCount).toBe(1);
    expect(dbListContactChatGrants({ contactId: grantee.id })).toEqual([]);
    expect(() =>
      runWithContext({ suppressCliOutput: true }, () => new PermissionsCommands().requestStatus("pgr_missing", true)),
    ).toThrow();
  });

  it("declares its confirmation brake and does not hold the gateway waiting for a decision", () => {
    const meta = getCommandsMetadata(PermissionsCommands).find((command) => command.name === "request");
    const access = getCommandAccessMetadata(PermissionsCommands).get("request");
    expect(access).toMatchObject({ kind: "mutate", requiresConfirmation: true });
    // It returns as soon as the approvers are asked, so no long remote timeout is needed.
    expect(meta?.remoteTimeoutMs).toBeUndefined();
    const options = getOptionsMetadata(PermissionsCommands.prototype, "request");
    const execute = options.find((option) => option.flags.includes("--execute"));
    expect(execute?.index).toBe(Math.max(...options.map((option) => option.index)));
    expect(getCommandAccessMetadata(PermissionsCommands).get("requestStatus")).toMatchObject({ kind: "read" });
  });
});

// The operator never needs a terminal: widening an agent (its own profile, or an executor's ceiling)
// is asked to the owner in whatever channel reaches them, and applied only on their approval.
describe("permissions request: the owner approves widening an agent", () => {
  let owner: ReturnType<typeof seedApprovalContact>;
  let admin: ReturnType<typeof seedApprovalContact>;
  let grantee: ReturnType<typeof seedApprovalContact>;
  let chatId: string;

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-permissions-request-owner-");
    setPermissionAuditPublisherForTest(async () => {});
    resetGrantApprovalAdaptersForTest();
    delivered = [];
    owner = seedApprovalContact({ phone: APPROVAL_TEST_WA_OWNER_PHONE, name: "Owner", tags: ["permission-owner"] });
    admin = seedApprovalContact({ phone: APPROVAL_TEST_SLACK_OWNER_PHONE, name: "Admin", tags: ["permission.admin"] });
    grantee = seedApprovalContact({ phone: APPROVAL_TEST_STRANGER_PHONE, name: "Breno", tags: ["lead"] });
    chatId = dbUpsertChat({
      channel: "whatsapp",
      instanceId: "main",
      platformChatId: "120363000000000002@g.us",
      chatType: "group",
      title: "Cliente",
    }).id;
    dbCreateAgent({ id: "plain", cwd: "/tmp/plain" });
    registerGrantApprovalAdapter({
      channel: "test-channel",
      listReachableContacts: () => [
        { contactId: owner.id, address: {} },
        { contactId: admin.id, address: {} },
      ],
      deliver: async ({ request, contactId }) => {
        delivered.push({ contactId, requestId: request.id });
        return { ref: { messageId: `m-${contactId}` } };
      },
    });
  });

  afterEach(async () => {
    setPermissionAuditPublisherForTest();
    resetGrantApprovalAdaptersForTest();
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  const ask = (input: Partial<Parameters<typeof requestFullAccessApproval>[0]>) =>
    runWithContext({ agentId: "main", sessionName: "main", suppressCliOutput: true }, () =>
      requestFullAccessApproval({ profile: "full-access", execute: true, ...input }),
    ).catch((error: unknown) => error);
  const decide = (requestId: string, contact: { id: string }, phone: string) =>
    decideGrantRequest({
      requestId,
      decision: "approve",
      deliveredTo: contact.id,
      actor: { channel: "test-channel", senderId: phone },
    });
  const agentHoldsAdmin = (agentId: string) =>
    canWithCapabilities(materializeSubjectCapabilities("agent", agentId), "admin", "system", "*");

  it("raises an agent to full-access on the owner's approval, never on another admin's", async () => {
    const preview = await ask({ to: "agent:plain", execute: false });
    expect(preview).toMatchObject({ code: "WRITE_REQUIRES_EXECUTE" });
    expect((preview as { details: { plan: Record<string, unknown> } }).details.plan).toMatchObject({
      profile: "agent-full-access",
      agentId: "plain",
      beforeProfile: "bootstrap",
      afterProfile: "full-access",
      approverMode: "owner",
      approvers: 1,
    });
    expect(delivered).toEqual([]);

    const asked = (await ask({ to: "agent:plain" })) as { requestId: string; profile: string };
    expect(asked).toMatchObject({ status: "pending", profile: "agent-full-access", agent: "plain" });
    // Only the owner was asked.
    expect(delivered.map((entry) => entry.contactId)).toEqual([owner.id]);
    expect(agentRuntimeProfileOf("plain")).toBe("bootstrap");

    // An admin who is not the owner cannot decide it.
    expect(decide(asked.requestId, admin, APPROVAL_TEST_SLACK_OWNER_PHONE)).toMatchObject({
      kind: "refused",
      reason: "not_grantor",
    });
    expect(agentRuntimeProfileOf("plain")).toBe("bootstrap");

    const decided = decide(asked.requestId, owner, APPROVAL_TEST_WA_OWNER_PHONE);
    expect(decided).toMatchObject({ kind: "decided", request: { status: "approved", outcome: "applied" } });
    expect(agentRuntimeProfileOf("plain")).toBe("full-access");
    // Single use: the same approval cannot be replayed.
    expect(decide(asked.requestId, owner, APPROVAL_TEST_WA_OWNER_PHONE)).toMatchObject({
      kind: "refused",
      reason: "already_decided",
    });
    const status = runWithContext({ suppressCliOutput: true }, () =>
      new PermissionsCommands().requestStatus(asked.requestId, true),
    );
    expect(status).toMatchObject({ status: "approved", applied: true, profile: "agent-full-access", agent: "plain" });
    // Nothing left to ask.
    expect(await ask({ to: "agent:plain" })).toMatchObject({ code: "FULL_ACCESS_ALREADY_HELD" });
  });

  it("applies nothing when the agent changed after the request: the owner approved that exact plan", async () => {
    const asked = (await ask({ to: "agent:plain" })) as { requestId: string };
    dbUpdateAgent("plain", { defaults: { runtimePermissions: { profile: "chat-only" } } });
    const decided = decide(asked.requestId, owner, APPROVAL_TEST_WA_OWNER_PHONE);
    expect(decided).toMatchObject({ kind: "decided", request: { outcome: "failed" } });
    expect(agentRuntimeProfileOf("plain")).toBe("chat-only");
  });

  it("refuses --chat for an agent, and asks nobody when no owner is reachable", async () => {
    expect(await ask({ to: "agent:plain", chat: chatId })).toMatchObject({ code: "USAGE_ERROR" });
    resetGrantApprovalAdaptersForTest();
    registerGrantApprovalAdapter({
      channel: "test-channel",
      listReachableContacts: () => [{ contactId: admin.id, address: {} }],
      deliver: async () => ({ ref: {} }),
    });
    expect(await ask({ to: "agent:plain" })).toMatchObject({ code: "FULL_ACCESS_APPROVER_UNAVAILABLE", exitCode: 3 });
    expect(agentRuntimeProfileOf("plain")).toBe("bootstrap");
  });

  it("decides by the owner as they are now: an owner who lost the tag or was blocked cannot approve", async () => {
    // The owner also holds admin by another tag, so only the owner check can refuse below.
    addContactTag(APPROVAL_TEST_WA_OWNER_PHONE, "permission-admin");
    const asked = (await ask({ to: "agent:plain" })) as { requestId: string };
    removeContactTag(APPROVAL_TEST_WA_OWNER_PHONE, "permission-owner");
    // Still admin through another tag does not help: the plan needs the owner, now.
    expect(decide(asked.requestId, owner, APPROVAL_TEST_WA_OWNER_PHONE)).toMatchObject({
      kind: "refused",
      reason: "not_grantor",
    });
    expect(agentRuntimeProfileOf("plain")).toBe("bootstrap");

    const again = (await ask({ to: "agent:plain" })) as { requestId?: string; code?: string };
    expect(again.code).toBe("FULL_ACCESS_APPROVER_UNAVAILABLE");
  });

  it("a blocked owner cannot approve a pending agent request", async () => {
    const asked = (await ask({ to: "agent:plain" })) as { requestId: string };
    blockOwnerLikeOldData();
    const outcome = decide(asked.requestId, owner, APPROVAL_TEST_WA_OWNER_PHONE);
    expect(outcome.kind).toBe("refused");
    expect(agentRuntimeProfileOf("plain")).toBe("bootstrap");
  });

  it("reuses an open request only for the very same plan: another executor is a new request", async () => {
    dbCreateAgent({ id: "plain2", cwd: "/tmp/plain2" });
    const first = (await ask({ to: `contact:${grantee.id}`, chat: chatId, agentId: "plain" })) as {
      requestId: string;
      reused: boolean;
    };
    const second = (await ask({ to: `contact:${grantee.id}`, chat: chatId, agentId: "plain2" })) as {
      requestId: string;
      reused: boolean;
      agent: string;
    };
    expect(second.reused).toBe(false);
    expect(second.requestId).not.toBe(first.requestId);
    expect(second.agent).toBe("plain2");
    const same = (await ask({ to: `contact:${grantee.id}`, chat: chatId, agentId: "plain" })) as {
      requestId: string;
      reused: boolean;
    };
    expect(same).toMatchObject({ reused: true, requestId: first.requestId });
  });

  it("applies nothing when the executor changed after the request: the owner approved that plan", async () => {
    const asked = (await ask({ to: `contact:${grantee.id}`, chat: chatId, agentId: "plain" })) as {
      requestId: string;
    };
    dbUpdateAgent("plain", { defaults: { runtimePermissions: { profile: "chat-only" } } });
    const decided = decide(asked.requestId, owner, APPROVAL_TEST_WA_OWNER_PHONE);
    expect(decided).toMatchObject({ kind: "decided", request: { outcome: "failed" } });
    expect(
      dbGetContactChatGrant({
        contactId: grantee.id,
        profileSlug: "permission-admin",
        scopeType: "chat",
        scopeId: chatId,
      }),
    ).toBeNull();
    expect(agentHoldsAdmin("plain")).toBe(false);
  });

  it("does not let the same target be asked again right after the owner said no", async () => {
    const asked = (await ask({ to: "agent:plain" })) as { requestId: string };
    expect(
      decideGrantRequest({
        requestId: asked.requestId,
        decision: "reject",
        deliveredTo: owner.id,
        actor: { channel: "test-channel", senderId: APPROVAL_TEST_WA_OWNER_PHONE },
      }),
    ).toMatchObject({ kind: "decided", request: { status: "rejected" } });
    const before = delivered.length;
    expect(await ask({ to: "agent:plain" })).toMatchObject({
      code: "FULL_ACCESS_REQUEST_RECENTLY_REJECTED",
      exitCode: 3,
    });
    // Nobody was asked again.
    expect(delivered).toHaveLength(before);
    // Another target is not held by that "no".
    dbCreateAgent({ id: "other", cwd: "/tmp/other" });
    expect(await ask({ to: "agent:other" })).toMatchObject({ status: "pending" });
  });

  it("the revert hint names the profile back, and that keeps the agent's capabilities", async () => {
    dbUpdateAgent("plain", {
      defaults: {
        runtimePermissions: { profile: "explicit-only", capabilities: ["use:tool:Bash", "execute:group:sessions"] },
      },
    });
    const asked = (await ask({ to: "agent:plain" })) as { requestId: string; hints: string[] };
    const revert = asked.hints.find((hint) => hint.includes("revert with"));
    expect(revert).toContain("ravi agents permissions plain explicit-only");
    expect(decide(asked.requestId, owner, APPROVAL_TEST_WA_OWNER_PHONE)).toMatchObject({
      request: { outcome: "applied" },
    });
    expect(agentRuntimeProfileOf("plain")).toBe("full-access");
    // Running the hint restores the profile and the capabilities it had.
    runWithContext({ suppressCliOutput: true }, () =>
      new AgentsCommands().permissions("plain", "explicit-only", undefined, true, undefined, undefined, true),
    );
    expect(dbGetAgent("plain")?.defaults?.runtimePermissions).toEqual({
      profile: "explicit-only",
      capabilities: [
        { permission: "use", objectType: "tool", objectId: "Bash" },
        { permission: "execute", objectType: "group", objectId: "sessions" },
      ],
    });
  });

  it("request-status says applied only when the raised executor's ceiling still holds admin", async () => {
    const asked = (await ask({ to: `contact:${grantee.id}`, chat: chatId, agentId: "plain" })) as {
      requestId: string;
    };
    decide(asked.requestId, owner, APPROVAL_TEST_WA_OWNER_PHONE);
    const status = () =>
      runWithContext({ suppressCliOutput: true }, () => new PermissionsCommands().requestStatus(asked.requestId, true));
    expect(status()).toMatchObject({ status: "approved", applied: true });
    // The ceiling is taken away afterwards: the contact grant alone is not "applied".
    dbUpdateAgent("plain", { defaults: { runtimePermissions: { profile: "bootstrap" } } });
    expect(agentHoldsAdmin("plain")).toBe(false);
    expect(status()).toMatchObject({ status: "approved", applied: false });
  });

  it("a blocked owner is no owner: the request is not offered to them", async () => {
    blockOwnerLikeOldData();
    expect(await ask({ to: "agent:plain" })).toMatchObject({ code: "FULL_ACCESS_APPROVER_UNAVAILABLE" });
    expect(delivered).toEqual([]);
  });

  it("raises an executor without admin together with the contact grant, in one owner approval", async () => {
    expect(agentHoldsAdmin("plain")).toBe(false);
    const asked = (await ask({ to: `contact:${grantee.id}`, chat: chatId, agentId: "plain" })) as {
      requestId: string;
    };
    expect(asked).toMatchObject({ status: "pending", raiseExecutorCeiling: true, agent: "plain" });
    expect(delivered.map((entry) => entry.contactId)).toEqual([owner.id]);
    expect(decide(asked.requestId, admin, APPROVAL_TEST_SLACK_OWNER_PHONE)).toMatchObject({ reason: "not_grantor" });

    expect(decide(asked.requestId, owner, APPROVAL_TEST_WA_OWNER_PHONE)).toMatchObject({
      kind: "decided",
      request: { outcome: "applied" },
    });
    expect(agentHoldsAdmin("plain")).toBe(true);
    expect(
      dbGetContactChatGrant({
        contactId: grantee.id,
        profileSlug: "permission-admin",
        scopeType: "chat",
        scopeId: chatId,
      }),
    ).not.toBeNull();
  });
  it("refuses to ask the owner for an agent whose contacts already run in its own sandbox (the default)", async () => {
    expect(agentContactSandboxOf("plain")).toBe("agent");
    expect(await ask({ profile: "contact-sandbox", to: "agent:plain" })).toMatchObject({
      code: "CONTACT_SANDBOX_ALREADY_HELD",
    });
    expect(delivered).toEqual([]);
  });

  it("lifts an agent's explicit contact sandbox on the owner's approval only, from the mode it had when asked", async () => {
    dbUpdateAgent("plain", {
      defaults: { runtimePermissions: { profile: "bootstrap", contactSandbox: "restricted" } },
    });
    const preview = await ask({ profile: "contact-sandbox", to: "agent:plain", execute: false });
    expect((preview as { details: { plan: Record<string, unknown> } }).details.plan).toMatchObject({
      profile: "agent-contact-sandbox",
      agentId: "plain",
      beforeContactSandbox: "restricted",
      afterContactSandbox: "agent",
      approverMode: "owner",
      approvers: 1,
    });
    const asked = (await ask({ profile: "contact-sandbox", to: "agent:plain" })) as { requestId: string };
    expect(asked).toMatchObject({ status: "pending", profile: "agent-contact-sandbox", agent: "plain" });
    expect(delivered.map((entry) => entry.contactId)).toEqual([owner.id]);
    // Another admin cannot decide it; nothing changes until the owner approves.
    expect(decide(asked.requestId, admin, APPROVAL_TEST_SLACK_OWNER_PHONE)).toMatchObject({ reason: "not_grantor" });
    expect(agentContactSandboxOf("plain")).toBe("restricted");
    // Applied even where an agent scope is live: the owner's approval of this exact plan is what opens it.
    expect(
      runWithContext({ agentId: "main", sessionName: "main", suppressCliOutput: true }, () =>
        decide(asked.requestId, owner, APPROVAL_TEST_WA_OWNER_PHONE),
      ),
    ).toMatchObject({
      request: { status: "approved", outcome: "applied" },
    });
    expect(agentContactSandboxOf("plain")).toBe("agent");
    // The profile is untouched: only the sandbox mode was approved.
    expect(agentRuntimeProfileOf("plain")).toBe("bootstrap");
    const status = runWithContext({ suppressCliOutput: true }, () =>
      new PermissionsCommands().requestStatus(asked.requestId, true),
    );
    expect(status).toMatchObject({ applied: true, profile: "agent-contact-sandbox" });
    expect(await ask({ profile: "contact-sandbox", to: "agent:plain" })).toMatchObject({
      code: "CONTACT_SANDBOX_ALREADY_HELD",
    });
  });

  it("writes nothing when the restriction was lifted by other means before the approval", async () => {
    dbUpdateAgent("plain", {
      defaults: { runtimePermissions: { profile: "bootstrap", contactSandbox: "restricted" } },
    });
    const asked = (await ask({ profile: "contact-sandbox", to: "agent:plain" })) as { requestId: string };
    dbUpdateAgent("plain", { defaults: { runtimePermissions: { profile: "bootstrap", contactSandbox: "agent" } } });
    expect(agentContactSandboxOf("plain")).toBe("agent");
    expect(decide(asked.requestId, owner, APPROVAL_TEST_WA_OWNER_PHONE)).toMatchObject({
      request: { outcome: "applied" },
    });
    expect(agentContactSandboxOf("plain")).toBe("agent");
    expect(agentRuntimeProfileOf("plain")).toBe("bootstrap");
  });

  it("asks only for one agent, and the full-access request does not lift the restriction", async () => {
    dbUpdateAgent("plain", {
      defaults: { runtimePermissions: { profile: "bootstrap", contactSandbox: "restricted" } },
    });
    expect(await ask({ profile: "contact-sandbox", to: `contact:${grantee.id}`, chat: chatId })).toMatchObject({
      code: "USAGE_ERROR",
    });
    expect(await ask({ profile: "contact-sandbox", to: "agent:plain", chat: chatId })).toMatchObject({
      code: "USAGE_ERROR",
    });
    const asked = (await ask({ to: "agent:plain" })) as { requestId: string };
    decide(asked.requestId, owner, APPROVAL_TEST_WA_OWNER_PHONE);
    expect(agentRuntimeProfileOf("plain")).toBe("full-access");
    expect(agentContactSandboxOf("plain")).toBe("restricted");
  });

  it("an agent turn still cannot lift the restriction, even inside another approval, and is told to ask the owner", async () => {
    dbUpdateAgent("plain", {
      defaults: { runtimePermissions: { profile: "bootstrap", contactSandbox: "restricted" } },
    });
    const attempt = () =>
      runWithContext({ agentId: "main", sessionName: "main", suppressCliOutput: true }, () =>
        new AgentsCommands().permissions("plain", undefined, undefined, true, undefined, "agent", true),
      );
    let refusal: unknown;
    try {
      attempt();
    } catch (error) {
      refusal = error;
    }
    expect(String((refusal as { suggestedAction?: string })?.suggestedAction ?? refusal)).toContain(
      "ravi permissions request contact-sandbox --to agent:plain",
    );
    // A full-access approval scope does not open the contact-sandbox guard.
    let insideOther: unknown;
    try {
      runApprovedBreakGlassGrant("pgr_full_access_scope", () => attempt());
    } catch (error) {
      insideOther = error;
    }
    expect(insideOther).toBeDefined();
    expect(agentContactSandboxOf("plain")).toBe("restricted");
    // Authority is the scope's typed kind, not its id: a grant scope whose id
    // looks like a contact-sandbox approval opens nothing (review N1 of #1206).
    let lookalike: unknown;
    try {
      runApprovedBreakGlassGrant("agent-contact-sandbox:pgr_forged", () => attempt());
    } catch (error) {
      lookalike = error;
    }
    expect(lookalike).toBeDefined();
    expect(agentContactSandboxOf("plain")).toBe("restricted");
    // The typed scope is the one that opens it.
    runApprovedAgentContactSandboxChange("pgr_typed_scope", () => attempt());
    expect(agentContactSandboxOf("plain")).toBe("agent");
  });
});

describe("permissions request: who may still decide, with two owners, and what to do when nobody can", () => {
  let ownerA: ReturnType<typeof seedApprovalContact>;
  let ownerB: ReturnType<typeof seedApprovalContact>;
  let grantee: ReturnType<typeof seedApprovalContact>;
  let chatId: string;
  let failFor: Set<string>;
  let reachable: () => string[];
  let hold: Promise<void> | null;
  let holdFor: Map<string, Promise<void>>;

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-permissions-request-two-owners-");
    setPermissionAuditPublisherForTest(async () => {});
    resetGrantApprovalAdaptersForTest();
    delivered = [];
    failFor = new Set();
    hold = null;
    holdFor = new Map();
    ownerA = seedApprovalContact({ phone: APPROVAL_TEST_WA_OWNER_PHONE, name: "Owner A", tags: ["permission-owner"] });
    ownerB = seedApprovalContact({
      phone: APPROVAL_TEST_SLACK_OWNER_PHONE,
      name: "Owner B",
      tags: ["permission-owner"],
    });
    grantee = seedApprovalContact({ phone: APPROVAL_TEST_STRANGER_PHONE, name: "Breno", tags: ["lead"] });
    reachable = () => [ownerA.id, ownerB.id];
    chatId = dbUpsertChat({
      channel: "whatsapp",
      instanceId: "main",
      platformChatId: "120363000000000003@g.us",
      chatType: "group",
      title: "Cliente",
    }).id;
    dbCreateAgent({ id: "xone", cwd: "/tmp/xone" });
    dbUpdateAgent("xone", { defaults: { runtimePermissions: { profile: "full-access" } } });
    dbCreateAgent({ id: "plain", cwd: "/tmp/plain" });
    registerGrantApprovalAdapter({
      channel: "test-channel",
      listReachableContacts: () => reachable().map((contactId) => ({ contactId, address: {} })),
      deliver: async ({ request, contactId }) => {
        if (hold) await hold;
        const held = holdFor.get(contactId);
        if (held) await held;
        if (failFor.has(contactId)) throw new Error(`channel is down for ${contactId}`);
        delivered.push({ contactId, requestId: request.id });
        return { ref: { messageId: `m-${contactId}` } };
      },
    });
  });

  afterEach(async () => {
    setGrantRequestClockForTest();
    setPermissionAuditPublisherForTest();
    resetGrantApprovalAdaptersForTest();
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  const ask = (input: Partial<Parameters<typeof requestFullAccessApproval>[0]> = {}) =>
    runWithContext(
      {
        agentId: "main",
        sessionName: "main",
        suppressCliOutput: true,
        source: { channel: "whatsapp", accountId: "main", chatId: "120363000000000003@g.us" },
      },
      () =>
        requestFullAccessApproval({
          profile: "full-access",
          to: `contact:${grantee.id}`,
          chat: chatId,
          agentId: "xone",
          execute: true,
          ...input,
        }),
    ).catch((error: unknown) => error) as Promise<Record<string, any>>;
  const suggested = (error: Record<string, any>) => String(error?.details?.suggestedAction ?? "");

  it("reuses an open request only while a prompt that went out is with someone who can still decide it", async () => {
    // A's channels fail; only B's prompt goes out.
    failFor.add(ownerA.id);
    const first = await ask();
    expect(first).toMatchObject({ status: "pending", reused: false, deliveries: [{ contactId: ownerB.id }] });

    // B stops being an owner. A was offered the request but never got a prompt: it cannot be reused.
    removeContactTag(APPROVAL_TEST_SLACK_OWNER_PHONE, "permission-owner");
    const again = await ask();
    expect(again).toMatchObject({ code: "FULL_ACCESS_APPROVER_UNREACHABLE" });
    expect(String(again.message)).toContain(`channel is down for ${ownerA.id}`);
    expect(suggested(again)).toContain("Check the connection of the channel");
    expect(getGrantRequest(first.requestId)?.status).toBe("failed");
    expect(listOpenGrantRequests(Date.now())).toEqual([]);

    // A's channel is back: a new request goes to A, the only one who can decide it now.
    failFor.clear();
    const fresh = await ask();
    expect(fresh).toMatchObject({ status: "pending", reused: false, deliveries: [{ contactId: ownerA.id }] });
    expect(fresh.requestId).not.toBe(first.requestId);
    // And that one is reused while A holds its prompt.
    expect(await ask()).toMatchObject({
      reused: true,
      requestId: fresh.requestId,
      deliveries: [{ contactId: ownerA.id }],
    });
  });

  it("a request still being delivered is the same request, with nothing reported as delivered yet", async () => {
    let release = () => {};
    hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const inFlight = ask();
    // Let the first ask reach the adapter before the second one.
    await new Promise((resolve) => setTimeout(resolve, 20));
    const second = await ask();
    expect(second).toMatchObject({ status: "pending", reused: true, deliveries: [] });
    release();
    const first = await inFlight;
    expect(first).toMatchObject({ status: "pending", reused: false });
    expect(second.requestId).toBe(first.requestId);
    expect(listOpenGrantRequests(Date.now())).toHaveLength(1);
  });

  const gate = () => {
    let open = () => {};
    const promise = new Promise<void>((resolve) => {
      open = resolve;
    });
    return { promise, open };
  };
  const tick = () => new Promise((resolve) => setTimeout(resolve, 20));

  it("a prompt still going only to someone who lost the owner tag is not reused: the plan goes to the owner now", async () => {
    reachable = () => [ownerA.id];
    const aGate = gate();
    holdFor.set(ownerA.id, aGate.promise);
    const first = ask();
    await tick();
    // A stops being the owner while its prompt is still going out; B is the owner now.
    removeContactTag(APPROVAL_TEST_WA_OWNER_PHONE, "permission-owner");
    reachable = () => [ownerA.id, ownerB.id];
    const repeat = await ask();
    expect(repeat).toMatchObject({ status: "pending", reused: false, deliveries: [{ contactId: ownerB.id }] });
    aGate.open();
    const original = await first;
    // The first call answers with what is stored now: its request was closed and replaced by B's.
    expect(original).toMatchObject({ status: "pending", reused: true, requestId: repeat.requestId });
    expect(listOpenGrantRequests(Date.now()).map((request) => request.id)).toEqual([repeat.requestId]);
  });

  it("a prompt still going to an owner keeps the request while the delivered one lost the tag: one card each, one request", async () => {
    const bGate = gate();
    holdFor.set(ownerB.id, bGate.promise);
    const first = ask();
    await tick();
    // A got its prompt; B's is still going out. A stops being an owner.
    removeContactTag(APPROVAL_TEST_WA_OWNER_PHONE, "permission-owner");
    const repeat = await ask();
    expect(repeat).toMatchObject({ status: "pending", reused: true, deliveries: [] });
    bGate.open();
    const original = await first;
    expect(original).toMatchObject({ status: "pending", reused: false, requestId: repeat.requestId });
    expect(getGrantRequest(repeat.requestId)?.status).toBe("pending");
    expect(delivered.filter((entry) => entry.contactId === ownerB.id)).toHaveLength(1);
    expect(listOpenGrantRequests(Date.now())).toHaveLength(1);
  });

  it("once a request is closed while its prompts go out, its remaining prompts are not sent", async () => {
    const aGate = gate();
    holdFor.set(ownerA.id, aGate.promise);
    const first = ask();
    await tick();
    // Neither offered owner can decide any more; C is the owner now.
    removeContactTag(APPROVAL_TEST_WA_OWNER_PHONE, "permission-owner");
    removeContactTag(APPROVAL_TEST_SLACK_OWNER_PHONE, "permission-owner");
    const ownerC = seedApprovalContact({
      phone: APPROVAL_TEST_SUPERADMIN_PHONE,
      name: "Owner C",
      tags: ["permission-owner"],
    });
    reachable = () => [ownerA.id, ownerB.id, ownerC.id];
    const repeat = await ask();
    expect(repeat).toMatchObject({ reused: false, deliveries: [{ contactId: ownerC.id }] });
    aGate.open();
    const original = await first;
    expect(original).toMatchObject({ reused: true, requestId: repeat.requestId });
    // B was next in line for the closed request and never got it.
    expect(delivered.filter((entry) => entry.contactId === ownerB.id)).toEqual([]);
  });

  it("who may decide is read again before each prompt: an owner who lost the tag mid-delivery gets no second card", async () => {
    // The same owner is reached on a second channel, tried after the first.
    const second: Array<{ contactId: string; requestId: string }> = [];
    registerGrantApprovalAdapter({
      channel: "second-channel",
      listReachableContacts: () => reachable().map((contactId) => ({ contactId, address: {} })),
      deliver: async ({ request, contactId }) => {
        second.push({ contactId, requestId: request.id });
        return { ref: { messageId: `s-${contactId}` } };
      },
    });
    reachable = () => [ownerA.id];
    const aGate = gate();
    holdFor.set(ownerA.id, aGate.promise);
    const first = ask();
    await tick();
    removeContactTag(APPROVAL_TEST_WA_OWNER_PHONE, "permission-owner");
    aGate.open();
    const answer = await first;
    // The first prompt was out before the change; the second channel never got one.
    expect(second).toEqual([]);
    // Nobody who got a prompt can decide it: the request is closed with that cause, nothing pending.
    expect(answer).toMatchObject({ code: "FULL_ACCESS_REQUEST_CLOSED", exitCode: 3 });
    expect(String(answer.message)).toContain("can no longer decide it");
    expect(listOpenGrantRequests(Date.now())).toEqual([]);
  });

  it("a repeat while the only offered owner lost the tag finds nobody: refused, nothing pending", async () => {
    reachable = () => [ownerA.id];
    const aGate = gate();
    holdFor.set(ownerA.id, aGate.promise);
    const first = ask();
    await tick();
    // No owner can decide any more (B is not reachable, A lost the tag).
    removeContactTag(APPROVAL_TEST_WA_OWNER_PHONE, "permission-owner");
    reachable = () => [];
    const repeat = await ask();
    expect(repeat).toMatchObject({ code: "FULL_ACCESS_APPROVER_UNAVAILABLE", exitCode: 3 });
    aGate.open();
    const original = await first;
    expect(original).toMatchObject({ exitCode: expect.any(Number) });
    expect(original.status).toBeUndefined();
    expect(listOpenGrantRequests(Date.now())).toEqual([]);
  });

  for (const decision of ["reject", "approve"] as const) {
    it(`answers with the stored state when the owner decides (${decision}) before the last prompt went out`, async () => {
      const second: string[] = [];
      const gateSecond = gate();
      registerGrantApprovalAdapter({
        channel: "second-channel",
        listReachableContacts: () => reachable().map((contactId) => ({ contactId, address: {} })),
        deliver: async ({ contactId }) => {
          await gateSecond.promise;
          second.push(contactId);
          return { ref: { messageId: `s-${contactId}` } };
        },
      });
      reachable = () => [ownerA.id];
      const first = ask();
      await tick();
      // A has the first card; the second channel is still sending. A decides on the first card.
      const pendingNow = listOpenGrantRequests(Date.now());
      expect(pendingNow).toHaveLength(1);
      const requestId = pendingNow[0].id;
      expect(
        decideGrantRequest({
          requestId,
          decision,
          deliveredTo: ownerA.id,
          actor: { channel: "test-channel", senderId: APPROVAL_TEST_WA_OWNER_PHONE },
        }),
      ).toMatchObject({ kind: "decided" });
      gateSecond.open();
      const answer = await first;
      const stored = getGrantRequest(requestId);
      expect(stored?.status).toBe(decision === "reject" ? "rejected" : "approved");
      // The answer is what request-status reads, never pending.
      expect(answer).toMatchObject({ requestId, status: stored?.status });
      expect(String(answer.hints?.[0])).toContain(`already ${stored?.status}`);
    });
  }

  // One state machine: a request leaves `pending` once (approved, rejected, expired, failed) and a call
  // answers with the stored state after its prompts went out, whoever is owner by then.
  const secondChannel = () => {
    const sent: string[] = [];
    const held = gate();
    registerGrantApprovalAdapter({
      channel: "second-channel",
      listReachableContacts: () => reachable().map((contactId) => ({ contactId, address: {} })),
      deliver: async ({ contactId }) => {
        await held.promise;
        sent.push(contactId);
        return { ref: { messageId: `s-${contactId}` } };
      },
    });
    return { sent, open: held.open };
  };
  const decideOnFirstCard = (requestId: string, decision: "approve" | "reject") =>
    decideGrantRequest({
      requestId,
      decision,
      deliveredTo: ownerA.id,
      actor: { channel: "test-channel", senderId: APPROVAL_TEST_WA_OWNER_PHONE },
    });

  for (const decision of ["approve", "reject"] as const) {
    it(`a decision stands when the owner changes after it (${decision}), and a repeat reads it`, async () => {
      const second = secondChannel();
      reachable = () => [ownerA.id];
      const first = ask();
      await tick();
      const [request] = listOpenGrantRequests(Date.now());
      expect(decideOnFirstCard(request.id, decision)).toMatchObject({ kind: "decided" });
      // The owner changes after the decision, before the call answers.
      removeContactTag(APPROVAL_TEST_WA_OWNER_PHONE, "permission-owner");
      second.open();
      const answer = await first;
      const stored = getGrantRequest(request.id)?.status;
      expect(stored).toBe(decision === "approve" ? "approved" : "rejected");
      expect(answer).toMatchObject({ requestId: request.id, status: stored });
      // The second prompt had already started before the decision; it is the last one.
      expect(second.sent).toEqual([ownerA.id]);
      // A repeat reads what was decided: already in place, or rejected moments ago.
      expect(await ask()).toMatchObject({
        code: decision === "approve" ? "FULL_ACCESS_ALREADY_HELD" : "FULL_ACCESS_REQUEST_RECENTLY_REJECTED",
      });
    });
  }

  it("a request that expires while its prompts go out sends no more and answers closed; a repeat asks again", async () => {
    let now = Date.now();
    setGrantRequestClockForTest(() => now);
    const second = secondChannel();
    reachable = () => [ownerA.id];
    const aGate = gate();
    holdFor.set(ownerA.id, aGate.promise);
    const first = ask();
    await tick();
    const [request] = listOpenGrantRequests(now);
    now = request.expiresAt + 1_000;
    aGate.open();
    second.open();
    const answer = await first;
    expect(answer).toMatchObject({ code: "FULL_ACCESS_REQUEST_CLOSED", exitCode: 3 });
    expect(String(answer.message)).toContain("expired");
    expect(getGrantRequest(request.id)?.status).toBe("expired");
    expect(second.sent).toEqual([]);
    holdFor.clear();
    const again = await ask();
    expect(again).toMatchObject({ status: "pending", reused: false });
    expect(again.requestId).not.toBe(request.id);
  });

  it("a replacement nobody can decide is closed too: no call answers pending without an owner", async () => {
    reachable = () => [ownerA.id];
    const aGate = gate();
    holdFor.set(ownerA.id, aGate.promise);
    const first = ask();
    await tick();
    // A loses the tag; B is the owner and the repeat sends B a prompt, still going out.
    removeContactTag(APPROVAL_TEST_WA_OWNER_PHONE, "permission-owner");
    reachable = () => [ownerB.id];
    const bGate = gate();
    holdFor.set(ownerB.id, bGate.promise);
    const repeat = ask();
    await tick();
    // B loses the tag too, while its prompt is still going out.
    removeContactTag(APPROVAL_TEST_SLACK_OWNER_PHONE, "permission-owner");
    aGate.open();
    const original = await first;
    expect(original.status).toBeUndefined();
    expect(original).toMatchObject({ code: "FULL_ACCESS_REQUEST_CLOSED" });
    bGate.open();
    const replaced = await repeat;
    expect(replaced.status).toBeUndefined();
    expect(listOpenGrantRequests(Date.now())).toEqual([]);
  });

  const recorderChannel = (channel: string) => {
    const sent: string[] = [];
    registerGrantApprovalAdapter({
      channel,
      listReachableContacts: () => reachable().map((contactId) => ({ contactId, address: {} })),
      deliver: async ({ contactId }) => {
        sent.push(contactId);
        return { ref: { messageId: `${channel}-${contactId}` } };
      },
    });
    return sent;
  };

  it("a request decided between two prompts sends no more prompts", async () => {
    reachable = () => [ownerA.id];
    // A is reached on three channels, in order: the first card, a second still sending, a third not yet tried.
    const second = secondChannel();
    const third = recorderChannel("third-channel");
    const first = ask();
    await tick();
    const [request] = listOpenGrantRequests(Date.now());
    expect(decideOnFirstCard(request.id, "reject")).toMatchObject({ kind: "decided" });
    second.open();
    expect(await first).toMatchObject({ requestId: request.id, status: "rejected" });
    expect(third).toEqual([]);
  });

  it("every request command answers with the stored decision and counts approvers as people", async () => {
    reachable = () => [ownerA.id];
    dbUpdateAgent("plain", {
      defaults: { runtimePermissions: { profile: "bootstrap", contactSandbox: "restricted" } },
    });
    // One owner on two channels is one approver, in every plan.
    recorderChannel("plan-channel");
    for (const input of [
      {},
      { to: "agent:plain", agentId: undefined, chat: undefined },
      { profile: "contact-sandbox", to: "agent:plain", agentId: undefined, chat: undefined },
    ]) {
      const plan = await ask({ ...input, execute: false });
      expect((plan as { details: { plan: Record<string, unknown> } }).details.plan).toMatchObject({
        approverMode: "owner",
        approvers: 1,
        channels: ["test-channel", "plan-channel"],
      });
    }
    resetGrantApprovalAdaptersForTest();
    registerGrantApprovalAdapter({
      channel: "test-channel",
      listReachableContacts: () => reachable().map((contactId) => ({ contactId, address: {} })),
      deliver: async ({ request, contactId }) => {
        delivered.push({ contactId, requestId: request.id });
        return { ref: { messageId: `m-${contactId}` } };
      },
    });

    // Raising the agent, then lifting its contact sandbox: the owner rejects on the first card while
    // the second channel is still sending; each call answers rejected.
    for (const input of [
      { to: "agent:plain", agentId: undefined, chat: undefined },
      { profile: "contact-sandbox", to: "agent:plain", agentId: undefined, chat: undefined },
    ]) {
      const second = secondChannel();
      const call = ask(input);
      await tick();
      const [request] = listOpenGrantRequests(Date.now());
      expect(decideOnFirstCard(request.id, "reject")).toMatchObject({ kind: "decided" });
      second.open();
      expect(await call).toMatchObject({ requestId: request.id, status: "rejected" });
      resetGrantApprovalAdaptersForTest();
      registerGrantApprovalAdapter({
        channel: "test-channel",
        listReachableContacts: () => reachable().map((contactId) => ({ contactId, address: {} })),
        deliver: async ({ request: r, contactId }) => {
          delivered.push({ contactId, requestId: r.id });
          return { ref: { messageId: `m-${contactId}` } };
        },
      });
    }

    // An owner command (the shared path of apps and operator commands), and its plan.
    registerOwnerCommand({
      command: "test.owner-state",
      describe: () => ({ title: "Test", lines: ["test"], scope: "test", applied: "done" }),
      held: () => false,
      apply: () => ({ changed: true }),
    });
    const ownerPlan = { profile: "owner-command" as const, command: "test.owner-state", target: "t1", pins: {} };
    const runOwner = (execute: boolean) =>
      runWithContext({ agentId: "main", sessionName: "main", suppressCliOutput: true }, () =>
        sendOwnerRequest("test owner-state", ownerPlan, { execute }),
      ).catch((error: unknown) => error) as Promise<Record<string, any>>;
    recorderChannel("plan-channel");
    const ownerPreview = await runOwner(false);
    expect(ownerPreview?.details?.plan).toMatchObject({ approvers: 1 });
    resetGrantApprovalAdaptersForTest();
    registerGrantApprovalAdapter({
      channel: "test-channel",
      listReachableContacts: () => reachable().map((contactId) => ({ contactId, address: {} })),
      deliver: async ({ request: r, contactId }) => {
        delivered.push({ contactId, requestId: r.id });
        return { ref: { messageId: `m-${contactId}` } };
      },
    });
    const second = secondChannel();
    const ownerCall = runOwner(true);
    await tick();
    const [ownerRequest] = listOpenGrantRequests(Date.now());
    expect(decideOnFirstCard(ownerRequest.id, "reject")).toMatchObject({ kind: "decided" });
    second.open();
    expect(await ownerCall).toMatchObject({ requestId: ownerRequest.id, status: "rejected" });
  });

  it("a repeat while the prompt is still going out says so, instead of 'asked 0 approvers'", async () => {
    reachable = () => [ownerA.id];
    const aGate = gate();
    holdFor.set(ownerA.id, aGate.promise);
    const first = ask();
    await tick();
    const repeat = await ask();
    expect(repeat).toMatchObject({ status: "pending", reused: true, deliveries: [] });
    expect(String(repeat.hints?.[0])).toContain("still being sent");
    expect(String(repeat.hints?.[0])).not.toContain("Asked 0");
    aGate.open();
    await first;
  });

  for (const outcome of ["approve", "reject", "expire"] as const) {
    it(`the call of a replaced request answers with its replacement's stored state (${outcome})`, async () => {
      let now = Date.now();
      setGrantRequestClockForTest(() => now);
      reachable = () => [ownerA.id];
      const aGate = gate();
      holdFor.set(ownerA.id, aGate.promise);
      const first = ask();
      await tick();
      // A stops being the owner while its prompt is going out; the repeat offers the plan to B.
      removeContactTag(APPROVAL_TEST_WA_OWNER_PHONE, "permission-owner");
      reachable = () => [ownerB.id];
      const repeat = await ask();
      expect(repeat).toMatchObject({ status: "pending", reused: false, deliveries: [{ contactId: ownerB.id }] });
      if (outcome === "expire") {
        now = (getGrantRequest(repeat.requestId)?.expiresAt ?? now) + 1_000;
      } else {
        expect(
          decideGrantRequest({
            requestId: repeat.requestId,
            decision: outcome,
            deliveredTo: ownerB.id,
            actor: { channel: "test-channel", senderId: APPROVAL_TEST_SLACK_OWNER_PHONE },
          }),
        ).toMatchObject({ kind: "decided" });
      }
      aGate.open();
      const original = await first;
      const stored = getGrantRequest(repeat.requestId)?.status;
      if (outcome === "expire") {
        expect(stored).toBe("expired");
        expect(original).toMatchObject({ code: "FULL_ACCESS_REQUEST_CLOSED" });
        expect(String(original.message)).toContain(repeat.requestId);
      } else {
        expect(stored).toBe(outcome === "approve" ? "approved" : "rejected");
        expect(original).toMatchObject({ requestId: repeat.requestId, status: stored, reused: true });
      }
    });
  }

  for (const late of ["confirmation", "error"] as const) {
    it(`a late transport ${late} does not change how a request closed by someone else is reported`, async () => {
      reachable = () => [ownerA.id];
      const aGate = gate();
      holdFor.set(ownerA.id, aGate.promise);
      const first = ask();
      await tick();
      const [request] = listOpenGrantRequests(Date.now());
      // The only owner loses the tag; a repeat closes the request (and finds nobody to offer it to).
      removeContactTag(APPROVAL_TEST_WA_OWNER_PHONE, "permission-owner");
      reachable = () => [];
      expect(await ask()).toMatchObject({ code: "FULL_ACCESS_APPROVER_UNAVAILABLE" });
      const closed = getGrantRequest(request.id);
      expect(closed?.status).toBe("failed");
      if (late === "error") failFor.add(ownerA.id);
      aGate.open();
      const original = await first;
      // Reported by the close that won, not by this call's transport: same code either way.
      expect(original).toMatchObject({ code: "FULL_ACCESS_REQUEST_CLOSED", exitCode: 3 });
      expect(getGrantRequest(request.id)).toMatchObject({ status: "failed", reason: closed?.reason });
    });
  }

  it("an approval whose apply fails while the prompts go out is reported as approved and failed, not as closed for want of an owner", async () => {
    reachable = () => [ownerA.id];
    const second = secondChannel();
    const call = ask({ to: "agent:plain", agentId: undefined, chat: undefined });
    await tick();
    const [request] = listOpenGrantRequests(Date.now());
    // The agent's profile moves after the request: the approved plan no longer applies.
    dbUpdateAgent("plain", { defaults: { runtimePermissions: { profile: "chat-only" } } });
    expect(decideOnFirstCard(request.id, "approve")).toMatchObject({ kind: "decided" });
    second.open();
    const answer = await call;
    expect(getGrantRequest(request.id)?.status).toBe("failed");
    expect(answer).toMatchObject({ code: "FULL_ACCESS_REQUEST_CLOSED" });
    expect(String(answer.message)).toContain("The owner approved");
    expect(String(answer.message)).toContain("applying it failed");
    expect(String(answer.message)).not.toContain("can no longer decide");
  });

  it("a contact-sandbox request with no owner names what it asks for", async () => {
    dbUpdateAgent("plain", {
      defaults: { runtimePermissions: { profile: "bootstrap", contactSandbox: "restricted" } },
    });
    removeContactTag(APPROVAL_TEST_WA_OWNER_PHONE, "permission-owner");
    removeContactTag(APPROVAL_TEST_SLACK_OWNER_PHONE, "permission-owner");
    const refused = await ask({ profile: "contact-sandbox", to: "agent:plain", agentId: undefined, chat: undefined });
    expect(refused).toMatchObject({ code: "FULL_ACCESS_APPROVER_UNAVAILABLE" });
    expect(String(refused.message)).toContain("Running an agent's contacts in its own sandbox");
  });

  // The answer to a closed request comes from its stored cause, whoever closed it and whichever call reads it.
  registerOwnerCommand({
    command: "test.owner-cause",
    describe: () => ({ title: "Test", lines: ["test"], scope: "test", applied: "done" }),
    held: () => false,
    apply: () => ({ changed: true }),
  });
  const askOwnerCommand = () =>
    runWithContext({ agentId: "main", sessionName: "main", suppressCliOutput: true }, () =>
      sendOwnerRequest(
        "test owner-cause",
        { profile: "owner-command", command: "test.owner-cause", target: "t-cause", pins: {} },
        { execute: true },
      ),
    ).catch((error: unknown) => error) as Promise<Record<string, any>>;

  for (const [route, call, unreachable] of [
    ["permissions request", () => ask(), "FULL_ACCESS_APPROVER_UNREACHABLE"],
    ["owner command", askOwnerCommand, "OWNER_APPROVER_UNREACHABLE"],
  ] as const) {
    it(`a replacement closed by a transport failure is reported as one by both calls (${route})`, async () => {
      reachable = () => [ownerA.id];
      const aGate = gate();
      holdFor.set(ownerA.id, aGate.promise);
      const first = call();
      await tick();
      // A stops being the owner; the repeat offers the plan to B, whose channel is down.
      removeContactTag(APPROVAL_TEST_WA_OWNER_PHONE, "permission-owner");
      reachable = () => [ownerB.id];
      failFor.add(ownerB.id);
      const repeat = await call();
      expect(repeat).toMatchObject({ code: unreachable });
      // A's late transport answer is an error too; the first call follows the replacement and reads its cause.
      failFor.add(ownerA.id);
      aGate.open();
      const original = await first;
      expect(original).toMatchObject({ code: unreachable, exitCode: repeat.exitCode });
      if (route === "owner command") {
        expect(original.details?.retryable).toBe(true);
        expect(repeat.details?.retryable).toBe(true);
      }
      expect(listOpenGrantRequests(Date.now())).toEqual([]);
    });
  }

  it("a request whose first prompt failed and whose owner lost the tag before the next one is closed for the owner, not for the channel", async () => {
    reachable = () => [ownerA.id];
    const second = recorderChannel("eligibility-channel");
    const aGate = gate();
    holdFor.set(ownerA.id, aGate.promise);
    failFor.add(ownerA.id);
    const first = ask();
    await tick();
    // The first prompt fails; before the second channel is tried, A stops being the owner.
    removeContactTag(APPROVAL_TEST_WA_OWNER_PHONE, "permission-owner");
    aGate.open();
    const answer = await first;
    expect(second).toEqual([]);
    expect(answer).toMatchObject({ code: "FULL_ACCESS_REQUEST_CLOSED" });
  });

  it("an owner's own access is asked of nobody, not even the other owner", async () => {
    // A is the grantee; the executor lacks admin, so the plan is not already in place.
    const own = await ask({ to: `contact:${ownerA.id}`, agentId: "plain" });
    expect(own).toMatchObject({ code: "FULL_ACCESS_APPROVER_UNAVAILABLE", exitCode: 3 });
    expect(String(own.message)).toContain("nobody approves an owner's own access");
    expect(suggested(own)).toContain("no chat approval exists for an owner's own access");
    expect(delivered).toEqual([]);
    // The plan says the same, asking nobody.
    const plan = await ask({ to: `contact:${ownerA.id}`, agentId: "plain", execute: false });
    expect(plan).toMatchObject({ code: "FULL_ACCESS_APPROVER_UNAVAILABLE" });
    expect(delivered).toEqual([]);
  });

  it("an open request for a contact who became an owner is decided by nobody", async () => {
    removeContactTag(APPROVAL_TEST_WA_OWNER_PHONE, "permission-owner");
    reachable = () => [ownerB.id];
    const asked = await ask({ to: `contact:${ownerA.id}`, agentId: "plain" });
    expect(asked).toMatchObject({ status: "pending", deliveries: [{ contactId: ownerB.id }] });
    addContactTag(APPROVAL_TEST_WA_OWNER_PHONE, "permission-owner");
    expect(
      decideGrantRequest({
        requestId: asked.requestId,
        decision: "approve",
        deliveredTo: ownerB.id,
        actor: { channel: "test-channel", senderId: APPROVAL_TEST_SLACK_OWNER_PHONE },
      }),
    ).toMatchObject({ kind: "refused", reason: "not_grantor" });
    expect(dbListContactChatGrants({ contactId: ownerA.id })).toEqual([]);
    // Asking again closes it instead of reusing it: nobody can decide it.
    expect(await ask({ to: `contact:${ownerA.id}`, agentId: "plain" })).toMatchObject({
      code: "FULL_ACCESS_APPROVER_UNAVAILABLE",
    });
    expect(getGrantRequest(asked.requestId)?.status).toBe("failed");
  });

  it("says what to do for each reason nobody can be asked", async () => {
    // Owners exist but no connected channel reaches them.
    reachable = () => [];
    const unreachable = await ask();
    expect(unreachable).toMatchObject({ code: "FULL_ACCESS_APPROVER_UNAVAILABLE", exitCode: 3 });
    expect(String(unreachable.message)).toContain("no connected channel reaches an owner");
    expect(suggested(unreachable)).toContain("Link a direct chat of the owner");

    // No owner at all, even with an admin reachable.
    removeContactTag(APPROVAL_TEST_WA_OWNER_PHONE, "permission-owner");
    removeContactTag(APPROVAL_TEST_SLACK_OWNER_PHONE, "permission-owner");
    addContactTag(APPROVAL_TEST_SLACK_OWNER_PHONE, "permission.admin");
    reachable = () => [ownerB.id];
    const ownerless = await ask();
    expect(ownerless).toMatchObject({ code: "FULL_ACCESS_APPROVER_UNAVAILABLE", exitCode: 3 });
    expect(String(ownerless.message)).toContain("has no owner");
    expect(suggested(ownerless)).toContain("ravi owner claim --execute");
    expect(suggested(ownerless)).not.toContain("Link a direct chat");
    expect(delivered).toEqual([]);
  });
});
