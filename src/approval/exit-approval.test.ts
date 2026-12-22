import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import "../permissions/source/owner-check.js";
import { setApprovalGrantorRouterConfigForTest } from "../channels/slack/grantors.js";
import { getContactDetails, updateContact } from "../contacts.js";
import { dbUpsertChat, dbUpsertChatParticipant } from "../router/router-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { evaluateApprovalInboundEvent } from "./decision.js";
import {
  APPROVAL_REFUSAL_REASON,
  requestCascadingApproval,
  setApprovalServiceDependenciesForTest,
  type ApprovalServiceDependencies,
  type ApprovalTarget,
} from "./service.js";
import { attachApprovalRequestMessageId, createApprovalRequest } from "./store.js";
import {
  APPROVAL_TEST_FAMILY_PHONE,
  APPROVAL_TEST_NOW_MS,
  APPROVAL_TEST_SLACK_OWNER_PHONE,
  APPROVAL_TEST_SLACK_OWNER_USER,
  APPROVAL_TEST_SLACK_STRANGER_USER,
  APPROVAL_TEST_STRANGER_PHONE,
  APPROVAL_TEST_TIMEOUT_MS,
  APPROVAL_TEST_WA_OWNER_PHONE,
  seedApprovalContact,
} from "./test-support.js";

/**
 * The exit of a plan or a spec is asked of the verified installation owner alone, in the owner's own private chat, and
 * a turn of anyone else is refused with nothing posted. These tests drive the real service and the real decision gate;
 * only the outbound delivery and the event stream are doubles.
 */

const OWNER_PHONE = APPROVAL_TEST_WA_OWNER_PHONE;
const OWNER_DM = `${OWNER_PHONE}@s.whatsapp.net`;
const GROUP_JID = "120363000000000042@g.us";
const PLAN = "1. mudar o hook\n2. rodar o teste";

let stateDir: string | null = null;
let delivered: Array<{ topic: string; data: Record<string, unknown> }> = [];
let emitted: Array<{ topic: string; data: Record<string, unknown> }> = [];
let inbound: Array<{ topic: string; data: Record<string, unknown> }> = [];
let messageId = "msg_1";
let failDelivery = false;

function install(): void {
  const dependencies: Partial<ApprovalServiceDependencies> = {
    now: () => APPROVAL_TEST_NOW_MS,
    requestReply: (async <T>(topic: string, data: Record<string, unknown>) => {
      if (failDelivery) throw new Error("transport down");
      delivered.push({ topic, data });
      return { messageId, deliveries: [] } as T;
    }) satisfies ApprovalServiceDependencies["requestReply"],
    finalizeSlackApproval: async () => {},
    respondSlackInteraction: async () => {},
    nats: {
      emit: async (topic: string, data: Record<string, unknown>) => {
        emitted.push({ topic, data });
      },
      subscribe: ((...args: unknown[]) => {
        const topics = args.filter((arg): arg is string => typeof arg === "string");
        return (async function* () {
          for (const event of inbound) if (topics.includes(event.topic)) yield event;
        })();
      }) satisfies ApprovalServiceDependencies["nats"]["subscribe"],
    },
  };
  setApprovalServiceDependenciesForTest(dependencies);
}

function seedOwner(owner = true) {
  const contact = seedApprovalContact({
    phone: OWNER_PHONE,
    name: "Owner",
    tags: owner ? ["permission.admin", "permission-owner"] : ["permission.admin"],
  });
  return contact;
}

function seedDm(input: {
  contactId: string;
  userId: string;
  platformChatId: string;
  channel?: string;
  instanceId?: string;
}) {
  const channel = input.channel ?? "whatsapp";
  const chat = dbUpsertChat({
    channel,
    instanceId: input.instanceId ?? "main",
    platformChatId: input.platformChatId,
    chatType: "dm",
  });
  const identity = getContactDetails(input.contactId)?.platformIdentities.find(
    (entry) => entry.normalizedPlatformUserId.toLowerCase() === input.userId.toLowerCase(),
  );
  dbUpsertChatParticipant({
    chatId: chat.id,
    contactId: input.contactId,
    ...(identity ? { platformIdentityId: identity.id } : {}),
    rawPlatformUserId: input.userId,
    normalizedPlatformUserId: input.userId,
    role: "member",
    source: "inbound_message",
  });
  return chat;
}

const groupSource: ApprovalTarget = { channel: "whatsapp", accountId: "main", chatId: GROUP_JID };

function ask(
  overrides: Partial<Parameters<typeof requestCascadingApproval>[0]> = {},
  source: ApprovalTarget | null = groupSource,
) {
  return requestCascadingApproval({
    ...(source ? { resolvedSource: source } : {}),
    type: "plan",
    sessionName: "dev-main",
    agentId: "dev",
    text: PLAN,
    timeoutMs: APPROVAL_TEST_TIMEOUT_MS,
    ...overrides,
  });
}

function exitAudit() {
  return emitted.filter((event) => event.topic === "ravi.approval.exit").map((event) => event.data);
}

describe("exit of a plan or a spec (D-005)", () => {
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-exit-approval-test-");
    setApprovalGrantorRouterConfigForTest(() => ({ instances: {}, instanceToAccount: {} }));
    delivered = [];
    emitted = [];
    inbound = [];
    messageId = "msg_1";
    failDelivery = false;
    install();
  });

  afterEach(async () => {
    setApprovalServiceDependenciesForTest();
    setApprovalGrantorRouterConfigForTest();
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("asks the owner in the owner's private chat, never in the chat of the turn, and the owner's answer decides", async () => {
    const owner = seedOwner();
    seedDm({ contactId: owner.id, userId: OWNER_PHONE, platformChatId: OWNER_DM });
    inbound = [
      { topic: "ravi.inbound.reaction", data: { targetMessageId: "msg_1", senderId: OWNER_PHONE, emoji: "👍" } },
    ];

    const result = await ask({ turnOwnerContactId: owner.id });

    expect(result.approved).toBe(true);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.data.to).toBe(OWNER_DM);
    expect(delivered.some((event) => event.data.to === GROUP_JID)).toBe(false);
    // The request says whose it is, since it no longer appears in the chat where the turn runs.
    expect(String(delivered[0]?.data.text)).toContain("de _dev_, sessão _dev-main_");
    expect(exitAudit().at(-1)).toMatchObject({
      type: "plan",
      outcome: "approved",
      sessionName: "dev-main",
      ownerContactId: owner.id,
      textSha256: createHash("sha256").update(PLAN).digest("hex"),
    });
    // The audit never carries the text itself.
    expect(JSON.stringify(exitAudit())).not.toContain("mudar o hook");
  });

  it("refuses a turn that is not the owner's and posts nothing anywhere (a contact's turn carries no owner mark)", async () => {
    const owner = seedOwner();
    seedDm({ contactId: owner.id, userId: OWNER_PHONE, platformChatId: OWNER_DM });

    const result = await ask({});

    expect(result).toEqual({ approved: false, reason: APPROVAL_REFUSAL_REASON.exitNotOwner, isDelegated: false });
    expect(delivered).toEqual([]);
    expect(exitAudit().at(-1)).toMatchObject({ outcome: "refused", reason: "not_owner" });
  });

  it("refuses a turn that names a contact who is an admin but not the owner", async () => {
    const owner = seedOwner(false);
    seedDm({ contactId: owner.id, userId: OWNER_PHONE, platformChatId: OWNER_DM });

    const result = await ask({ turnOwnerContactId: owner.id });

    expect(result.approved).toBe(false);
    expect(result.reason).toBe(APPROVAL_REFUSAL_REASON.exitNotOwner);
    expect(delivered).toEqual([]);
  });

  it("refuses when the owner has no private chat Ravi can prove on this instance, and never falls back to the turn's chat", async () => {
    const owner = seedOwner();

    const result = await ask({ turnOwnerContactId: owner.id });

    expect(result).toEqual({
      approved: false,
      reason: APPROVAL_REFUSAL_REASON.exitOwnerUnreachable,
      isDelegated: false,
    });
    expect(delivered).toEqual([]);
    expect(exitAudit().at(-1)).toMatchObject({
      outcome: "refused",
      reason: "owner_unreachable",
      ownerContactId: owner.id,
    });
  });

  it("keeps passing a turn with no chat at all (a cron or a job has nobody to ask) and says so in the audit", async () => {
    const result = await ask({}, null);

    expect(result).toEqual({ approved: true, isDelegated: false });
    expect(delivered).toEqual([]);
    expect(exitAudit().at(-1)).toMatchObject({ type: "plan", outcome: "auto_approved", reason: "no_source" });
  });

  it("a spec exit follows the same rule as a plan exit", async () => {
    const result = await ask({ type: "spec" });

    expect(result.approved).toBe(false);
    expect(result.reason).toBe(APPROVAL_REFUSAL_REASON.exitNotOwner);
    expect(exitAudit().at(-1)).toMatchObject({ type: "spec", outcome: "refused" });
  });

  it("a reaction from another admin does not decide it: the request times out", async () => {
    const owner = seedOwner();
    seedDm({ contactId: owner.id, userId: OWNER_PHONE, platformChatId: OWNER_DM });
    seedApprovalContact({ phone: APPROVAL_TEST_FAMILY_PHONE, name: "Other admin", tags: ["permission.admin"] });
    inbound = [
      {
        topic: "ravi.inbound.reaction",
        data: { targetMessageId: "msg_1", senderId: APPROVAL_TEST_FAMILY_PHONE, emoji: "👍" },
      },
    ];

    const result = await ask({ turnOwnerContactId: owner.id });

    expect(result.approved).toBe(false);
    // Nobody who counts answered: it expired. It is not a refusal by the owner.
    expect(exitAudit().at(-1)).toMatchObject({ outcome: "expired", reason: "timeout" });
  });

  it("an owner who rejects in their own words: the audit carries a closed cause and who decided, never the words", async () => {
    const owner = seedOwner();
    seedDm({ contactId: owner.id, userId: OWNER_PHONE, platformChatId: OWNER_DM });
    for (const type of ["plan", "spec"] as const) {
      emitted = [];
      messageId = `msg_reject_${type}`;
      inbound = [
        {
          topic: "ravi.inbound.reply",
          data: { targetMessageId: messageId, senderId: OWNER_PHONE, text: "não: mudar o hook é arriscado" },
        },
      ];

      const result = await ask({ type, turnOwnerContactId: owner.id });

      // The agent gets the owner's words back (they are for it) ...
      expect(result.approved).toBe(false);
      expect(result.reason).toContain("mudar o hook");
      // ... the audit event does not: a closed cause, the id of who decided, the hash of the document.
      expect(exitAudit().at(-1)).toMatchObject({
        type,
        outcome: "rejected",
        reason: "owner_rejected",
        decidedBy: OWNER_PHONE,
        ownerContactId: owner.id,
      });
      expect(JSON.stringify(exitAudit())).not.toContain("mudar o hook");
    }
  });

  it("a delivery that fails is an undeliverable audit event, never a rejection by the owner", async () => {
    const owner = seedOwner();
    seedDm({ contactId: owner.id, userId: OWNER_PHONE, platformChatId: OWNER_DM });
    for (const type of ["plan", "spec"] as const) {
      emitted = [];
      failDelivery = true;

      const result = await ask({ type, turnOwnerContactId: owner.id });

      expect(result.approved).toBe(false);
      const audit = exitAudit().at(-1);
      expect(audit).toMatchObject({
        type,
        outcome: "undeliverable",
        reason: "delivery_failed",
        ownerContactId: owner.id,
      });
      expect(audit).not.toHaveProperty("decidedBy");
      expect(exitAudit().some((event) => event.outcome === "rejected")).toBe(false);
    }
  });

  describe("a turn with no chat", () => {
    it("passes when no person stands behind it (a job) and also for the owner's own turn", async () => {
      const owner = seedOwner();
      expect(await ask({}, null)).toEqual({ approved: true, isDelegated: false });
      expect(await ask({ turnOwnerContactId: owner.id, turnPersonContactId: owner.id }, null)).toEqual({
        approved: true,
        isDelegated: false,
      });
      expect(delivered).toEqual([]);
    });

    it("is refused when the person behind it is not the owner (a relay of a contact's request): nothing passes by lacking a chat", async () => {
      seedOwner();
      const contact = seedApprovalContact({ phone: APPROVAL_TEST_FAMILY_PHONE, name: "Family", tags: [] });
      for (const type of ["plan", "spec"] as const) {
        const result = await ask({ type, turnPersonContactId: contact.id }, null);
        expect(result).toEqual({ approved: false, reason: APPROVAL_REFUSAL_REASON.exitNotOwner, isDelegated: false });
        expect(exitAudit().at(-1)).toMatchObject({ type, outcome: "refused", reason: "not_owner" });
      }
      expect(delivered).toEqual([]);
    });
  });

  describe("every refusal ends with the terminal ravi.approval.response, as every request always did", () => {
    const responses = () =>
      emitted.filter((event) => event.topic === "ravi.approval.response").map((event) => event.data);

    it("owner unreachable in a group with no private chat, and a turn that is not the owner's: one response each, plan and spec", async () => {
      const owner = seedOwner();
      for (const type of ["plan", "spec"] as const) {
        emitted = [];
        await ask({ type, turnOwnerContactId: owner.id });
        await ask({ type });
        expect(responses()).toHaveLength(2);
        expect(responses()[0]).toMatchObject({
          type,
          sessionName: "dev-main",
          agentId: "dev",
          approved: false,
          reason: APPROVAL_REFUSAL_REASON.exitOwnerUnreachable,
        });
        expect(responses()[1]).toMatchObject({ type, approved: false, reason: APPROVAL_REFUSAL_REASON.exitNotOwner });
        // Each refusal is its own message: the bus drops a repeated emit id.
        expect(responses()[0]?._emitId).not.toBe(responses()[1]?._emitId);
        // One audit event per refusal, and nothing was delivered.
        expect(exitAudit().filter((event) => event.outcome === "refused")).toHaveLength(2);
        expect(delivered).toEqual([]);
      }
    });

    it("a Slack owner with no linked Slack user: the stream sees the request and then the refusal, never only the request", async () => {
      const owner = seedApprovalContact({
        phone: APPROVAL_TEST_SLACK_OWNER_PHONE,
        name: "Slack Owner",
        tags: ["permission.admin", "permission-owner"],
      });
      for (const type of ["plan", "spec"] as const) {
        emitted = [];
        await ask(
          { type, turnOwnerContactId: owner.id },
          { channel: "slack", accountId: "main", chatId: "C0TEAMCHAN" },
        );
        const sequence = emitted
          .filter((event) => event.topic.startsWith("ravi.approval."))
          .map((event) => event.topic);
        expect(sequence).toEqual(["ravi.approval.request", "ravi.approval.exit", "ravi.approval.response"]);
        expect(responses().at(-1)).toMatchObject({
          approved: false,
          reason: APPROVAL_REFUSAL_REASON.exitOwnerUnreachable,
        });
      }
    });

    it("a person's turn with no chat is refused with its response too", async () => {
      seedOwner();
      const contact = seedApprovalContact({ phone: APPROVAL_TEST_FAMILY_PHONE, name: "Family", tags: [] });
      await ask({ turnPersonContactId: contact.id }, null);
      expect(responses()).toHaveLength(1);
      expect(responses()[0]).toMatchObject({ approved: false, reason: APPROVAL_REFUSAL_REASON.exitNotOwner });
    });
  });

  it("a turn that ended before the ask is audited as failed/caller_ended, not as a wait that broke", async () => {
    const owner = seedOwner();
    seedDm({ contactId: owner.id, userId: OWNER_PHONE, platformChatId: OWNER_DM });

    const result = await ask({ turnOwnerContactId: owner.id, callerContextId: "ctx_that_does_not_exist" });

    expect(result.approved).toBe(false);
    expect(exitAudit().at(-1)).toMatchObject({ outcome: "failed", reason: "caller_ended" });
  });

  it("every refusal carries a stable code the agent can read", () => {
    expect(APPROVAL_REFUSAL_REASON.exitNotOwner).toStartWith("[EXIT_NOT_OWNER]");
    expect(APPROVAL_REFUSAL_REASON.exitOwnerUnreachable).toStartWith("[EXIT_OWNER_UNREACHABLE]");
  });

  describe("the decision gate", () => {
    function openRequest(type: "plan" | "spec") {
      const request = createApprovalRequest({
        id: `req_${type}`,
        type,
        channel: "whatsapp",
        accountId: "main",
        chatId: OWNER_DM,
        instanceId: "main",
        sessionName: "dev-main",
        agentId: "dev",
        createdAt: APPROVAL_TEST_NOW_MS,
        expiresAt: APPROVAL_TEST_NOW_MS + 60_000,
      });
      attachApprovalRequestMessageId(request.id, `msg_gate_${type}`);
      return request;
    }
    function reaction(type: "plan" | "spec", senderId: string) {
      return {
        topic: "ravi.inbound.reaction",
        data: { targetMessageId: `msg_gate_${type}`, senderId, emoji: "👍", accountId: "main" },
      };
    }

    it("takes a plan or spec answer from the owner and ignores any other admin holding the same capability", () => {
      seedOwner();
      seedApprovalContact({ phone: APPROVAL_TEST_FAMILY_PHONE, name: "Other admin", tags: ["permission.admin"] });
      for (const type of ["plan", "spec"] as const) {
        openRequest(type);
        expect(evaluateApprovalInboundEvent(reaction(type, OWNER_PHONE), APPROVAL_TEST_NOW_MS)).toMatchObject({
          kind: "decide",
          decision: "approved",
        });
        expect(evaluateApprovalInboundEvent(reaction(type, APPROVAL_TEST_FAMILY_PHONE), APPROVAL_TEST_NOW_MS)).toEqual({
          kind: "ignore",
          reason: "unauthorized_grantor",
        });
      }
    });

    it("ignores an admin whose owner tag was taken away since the request was asked", () => {
      const owner = seedOwner();
      openRequest("plan");
      updateContact(owner.id, { tags: ["permission.admin"] });
      expect(evaluateApprovalInboundEvent(reaction("plan", OWNER_PHONE), APPROVAL_TEST_NOW_MS)).toEqual({
        kind: "ignore",
        reason: "unauthorized_grantor",
      });
    });
  });

  describe("Slack", () => {
    it("sends the private card to the owner's linked Slack user only, not to another admin, in the owner's own DM", async () => {
      const owner = seedApprovalContact({
        phone: APPROVAL_TEST_SLACK_OWNER_PHONE,
        name: "Slack Owner",
        tags: ["permission.admin", "permission-owner"],
        slack: { userId: APPROVAL_TEST_SLACK_OWNER_USER, instanceId: "main" },
      });
      seedApprovalContact({
        phone: APPROVAL_TEST_STRANGER_PHONE,
        name: "Slack Admin",
        tags: ["permission.admin"],
        slack: { userId: APPROVAL_TEST_SLACK_STRANGER_USER, instanceId: "main" },
      });
      seedDm({
        contactId: owner.id,
        userId: APPROVAL_TEST_SLACK_OWNER_USER,
        platformChatId: "D0OWNERDM",
        channel: "slack",
      });

      await ask({ turnOwnerContactId: owner.id }, { channel: "slack", accountId: "main", chatId: "C0TEAMCHAN" });

      expect(delivered).toHaveLength(1);
      expect(delivered[0]?.data.to).toBe("D0OWNERDM");
      expect(delivered[0]?.data.privateTo).toEqual([APPROVAL_TEST_SLACK_OWNER_USER]);
    });

    function seedSlackOwner() {
      return seedApprovalContact({
        phone: APPROVAL_TEST_SLACK_OWNER_PHONE,
        name: "Slack Owner",
        tags: ["permission.admin", "permission-owner"],
        slack: { userId: APPROVAL_TEST_SLACK_OWNER_USER, instanceId: "main" },
      });
    }

    it("reaches the owner whose only known conversation is a thread of their DM (no direct chat in the catalog), plan and spec", async () => {
      const owner = seedSlackOwner();
      dbUpsertChat({
        channel: "slack",
        instanceId: "main",
        platformChatId: "D0OWNERDM#1700000000.000100",
        chatType: "dm",
      });
      for (const type of ["plan", "spec"] as const) {
        delivered = [];
        await ask(
          { type, turnOwnerContactId: owner.id },
          { channel: "slack", accountId: "main", chatId: "D0OWNERDM", threadId: "1700000000.000100" },
        );
        expect(delivered).toHaveLength(1);
        expect(delivered[0]?.data.privateTo).toEqual([APPROVAL_TEST_SLACK_OWNER_USER]);
      }
    });

    it("an owner's turn in a Slack channel is asked privately of the owner alone, with no catalogued DM", async () => {
      const owner = seedSlackOwner();
      seedApprovalContact({
        phone: APPROVAL_TEST_STRANGER_PHONE,
        name: "Slack Admin",
        tags: ["permission.admin"],
        slack: { userId: APPROVAL_TEST_SLACK_STRANGER_USER, instanceId: "main" },
      });

      await ask({ turnOwnerContactId: owner.id }, { channel: "slack", accountId: "main", chatId: "C0TEAMCHAN" });

      expect(delivered).toHaveLength(1);
      expect(delivered[0]?.data.privateTo).toEqual([APPROVAL_TEST_SLACK_OWNER_USER]);
    });

    it("the owner still receives it behind twenty-one admins whose Slack ids sort first", async () => {
      const owner = seedSlackOwner();
      for (let n = 1; n <= 21; n += 1) {
        seedApprovalContact({
          phone: `5511987100${String(n).padStart(3, "0")}`,
          name: `Admin ${n}`,
          tags: ["permission.admin"],
          slack: { userId: `UAAA${String(n).padStart(5, "0")}`, instanceId: "main" },
        });
      }
      for (const type of ["plan", "spec"] as const) {
        delivered = [];
        await ask(
          { type, turnOwnerContactId: owner.id },
          { channel: "slack", accountId: "main", chatId: "C0TEAMCHAN" },
        );
        expect(delivered).toHaveLength(1);
        expect(delivered[0]?.data.privateTo).toEqual([APPROVAL_TEST_SLACK_OWNER_USER]);
      }
    });

    it("an owner with no linked Slack user is unreachable: refused, nothing delivered", async () => {
      const owner = seedApprovalContact({
        phone: APPROVAL_TEST_SLACK_OWNER_PHONE,
        name: "Slack Owner",
        tags: ["permission.admin", "permission-owner"],
      });

      const result = await ask(
        { turnOwnerContactId: owner.id },
        { channel: "slack", accountId: "main", chatId: "C0TEAMCHAN" },
      );

      expect(result).toEqual({
        approved: false,
        reason: APPROVAL_REFUSAL_REASON.exitOwnerUnreachable,
        isDelegated: false,
      });
      expect(delivered).toEqual([]);
      expect(exitAudit().at(-1)).toMatchObject({ outcome: "refused", reason: "owner_unreachable" });
    });
  });
});
