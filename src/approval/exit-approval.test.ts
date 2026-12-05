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

function install(): void {
  const dependencies: Partial<ApprovalServiceDependencies> = {
    now: () => APPROVAL_TEST_NOW_MS,
    requestReply: (async <T>(topic: string, data: Record<string, unknown>) => {
      delivered.push({ topic, data });
      return { messageId: "msg_1", deliveries: [] } as T;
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
    expect(exitAudit().at(-1)).toMatchObject({ outcome: "rejected" });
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
  });
});
