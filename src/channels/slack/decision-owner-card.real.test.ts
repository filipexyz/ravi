/**
 * Where the decision card in the owner's DM goes, against the real SQLite store and the real Slack identity resolver:
 * only the one DM chat of the workspace whose participant is the owner AND the Slack user the owner owns there.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createContact, linkContactIdentity } from "../../contacts.js";
import { dbUpsertChat, dbUpsertChatParticipant } from "../../router/router-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { reconcileSlackOwnerDecisionCards, resolveSlackOwnerDm } from "./decision-owner-card.js";
import { runWithContext, type ToolContext } from "../../cli/context.js";
import { getOrCreateSession, getSession } from "../../router/index.js";
import { markOwnerCopyPosted, reserveOwnerCopy } from "../../decisions/owner-copies.js";
import { formatDecisionChoice, type DecisionChoice } from "../../decisions/question.js";
import { askDecision, resolveDecisionOrigin } from "../../decisions/service.js";
import { askDecisionRecord, findDecisionCardClick, getDecision } from "../../decisions/store.js";
import type { DecisionOrigin } from "../../decisions/types.js";
import { handleSlackDecisionOptionAnswer, handleSlackDecisionOptionClick } from "./decision-answer.js";
import { createSlackThreadLifecycle, markSlackThreadRootDelivered } from "./thread-lifecycle-store.js";
import { finalizeSlackThreadCreation } from "./thread-lifecycle.js";
import { setApprovalGrantorRouterConfigForTest } from "./grantors.js";

const INSTANCE = "fixture-slack";
let state: string | null = null;
let OWNER = "";
let OTHER = "";
const savedEnv: Record<string, string | undefined> = {};

beforeEach(async () => {
  state = await createIsolatedRaviState("ravi-owner-card-dm-");
  for (const key of Object.keys(process.env).filter((name) => name.startsWith("RAVI_") && name !== "RAVI_STATE_DIR")) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  setApprovalGrantorRouterConfigForTest(() => null);
  OWNER = createContact({ phone: "5511900000981", name: "Dona", status: "allowed" }).id;
  linkContactIdentity(OWNER, { channel: "slack", platformUserId: "UOWNERB1", instanceId: INSTANCE });
  OTHER = createContact({ phone: "5511900000982", name: "Outra", status: "allowed" }).id;
  linkContactIdentity(OTHER, { channel: "slack", platformUserId: "UOTHERB1", instanceId: INSTANCE });
});

afterEach(async () => {
  setApprovalGrantorRouterConfigForTest();
  for (const [key, value] of Object.entries(savedEnv)) if (value !== undefined) process.env[key] = value;
  await cleanupIsolatedRaviState(state);
  state = null;
});

function dm(platformChatId: string, participant: { contactId: string; userId: string }, instanceId = INSTANCE) {
  const chat = dbUpsertChat({ channel: "slack", instanceId, platformChatId, chatType: "dm" });
  dbUpsertChatParticipant({
    chatId: chat.id,
    contactId: participant.contactId,
    rawPlatformUserId: participant.userId,
    normalizedPlatformUserId: participant.userId,
    role: "member",
    status: "active",
  });
  return chat;
}

describe("the owner's DM with the app", () => {
  it("is the one DM chat of the workspace whose participant is the owner and the owner's own Slack user", () => {
    const chat = dm("D0OWNERB1", { contactId: OWNER, userId: "UOWNERB1" });
    dm("D0OTHERB1", { contactId: OTHER, userId: "UOTHERB1" });
    expect(resolveSlackOwnerDm({ contactId: OWNER, instanceId: INSTANCE })).toEqual({
      platformChatId: "D0OWNERB1",
      canonicalChatId: chat.id,
    });
  });

  it("is none when the recorded participant is the owner but under another Slack user, in a channel, or elsewhere", () => {
    // The contact recorded on a DM whose user is not the one the owner owns: not the owner's DM.
    dm("D0MISMATCH", { contactId: OWNER, userId: "UOTHERB1" });
    // A channel the owner is in is never the DM.
    const channel = dbUpsertChat({
      channel: "slack",
      instanceId: INSTANCE,
      platformChatId: "C0CHANNEL",
      chatType: "dm",
    });
    dbUpsertChatParticipant({
      chatId: channel.id,
      contactId: OWNER,
      normalizedPlatformUserId: "UOWNERB1",
      role: "member",
      status: "active",
    });
    // The owner's DM in another workspace instance.
    dm("D0ELSEWHERE", { contactId: OWNER, userId: "UOWNERB1" }, "other-instance");
    expect(resolveSlackOwnerDm({ contactId: OWNER, instanceId: INSTANCE })).toBeNull();
  });

  it("is none when two DM chats qualify (never a guess) and when the owner has no Slack user", () => {
    dm("D0FIRSTB1", { contactId: OWNER, userId: "UOWNERB1" });
    dm("D0SECONDB", { contactId: OWNER, userId: "UOWNERB1" });
    expect(resolveSlackOwnerDm({ contactId: OWNER, instanceId: INSTANCE })).toBeNull();
    const nobody = createContact({ phone: "5511900000983", name: "Sem Slack", status: "allowed" }).id;
    expect(resolveSlackOwnerDm({ contactId: nobody, instanceId: INSTANCE })).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// A click on a reminder at the end of the DM, and on the root card
// ---------------------------------------------------------------------------

const PARENT = "owner-card-real-parent";
const REQUEST = "owner-card-real-thread";
const ROOT_TS = "1713000000.000100";
const COPY_TS = "1713000000.000900";

async function waitingThread(): Promise<DecisionOrigin> {
  getOrCreateSession(PARENT, "main", state!, { name: PARENT, chatType: "channel" });
  const root = dbUpsertChat({ channel: "slack", instanceId: INSTANCE, platformChatId: "C123", chatType: "channel" });
  createSlackThreadLifecycle({
    requestId: REQUEST,
    parentSessionKey: PARENT,
    parentSessionName: PARENT,
    accountId: INSTANCE,
    instanceId: INSTANCE,
    platformChatId: "C123",
    rootCanonicalChatId: root.id,
    initialPrompt: "Decide\nA thread that waits for a decision.",
  });
  markSlackThreadRootDelivered({ requestId: REQUEST, providerThreadId: ROOT_TS, canonicalRootMessageId: "root-1" });
  const result = await finalizeSlackThreadCreation(REQUEST, {
    publishPrompt: async () => {},
    publishEvent: async () => {},
  });
  return resolveDecisionOrigin(undefined, result.childSessionName!);
}

const CHOICE: DecisionChoice = {
  kind: "single",
  question: "Qual cor?",
  options: [
    { id: "o1", label: "roxo", fullText: "roxo", risk: "none" },
    { id: "o2", label: "azul", fullText: "azul", risk: "none" },
  ],
  recommendation: null,
};

function optionClick(channel: string, ts: string, value: string, actionTs: string) {
  return {
    envelope_id: `env-${actionTs}`,
    type: "interactive",
    payload: {
      type: "block_actions",
      trigger_id: "trig-1",
      user: { id: "UOWNERB1" },
      channel: { id: channel },
      container: { type: "message", channel_id: channel, message_ts: ts },
      message: { ts },
      actions: [{ action_id: "ravi_decision_option_1_1", value, action_ts: actionTs }],
    },
  };
}

describe("R9 a click on a reminder, against the real store and runner", () => {
  it("R9 never one click: the reminder's option opens the form; the root's risk-none option still records; one answer", async () => {
    const origin = await waitingThread();
    // Risk "none" on the decision (one click on the root card).
    const { decision } = askDecisionRecord(origin, {
      key: "cor",
      ask: formatDecisionChoice(CHOICE),
      choice: CHOICE,
      ownerType: "human",
      ownerId: OWNER,
      blocks: true,
    });
    const copy = reserveOwnerCopy(
      decision,
      { accountId: INSTANCE, instanceId: INSTANCE, conversationRef: "D0OWNERB1", canonicalChatId: "chat-dm" },
      (id) => `post:${id}`,
      Date.now(),
    )!;
    expect(markOwnerCopyPosted(copy.id, COPY_TS, Date.now())).toBe(true);
    const published: Record<string, unknown>[] = [];
    const runner = (env: Record<string, unknown>) =>
      handleSlackDecisionOptionClick({
        envelope: env as never,
        client: { viewsOpen: async () => ({ ok: true, view: { id: "V1" } }) as never },
        ack: () => {},
        publish: async (event) => {
          published.push(event);
        },
        accountId: INSTANCE,
        instanceId: INSTANCE,
      });
    expect(
      await runner(optionClick("D0OWNERB1", COPY_TS, `${decision.id}:${decision.revision}:o1`, "1713000100.000002")),
    ).toBe("form");
    expect(published).toHaveLength(0);
    expect(
      await runner(optionClick("C123", ROOT_TS, `${decision.id}:${decision.revision}:o1`, "1713000100.000001")),
    ).toBe("recorded");
    const { answerDecisionFromOwnerCard } = await import("../../decisions/owner-card.js");
    const daemon = {
      answer: answerDecisionFromOwnerCard,
      findClick: findDecisionCardClick,
      getDecision,
      requestReply: (async () => ({})) as never,
      isOwnerCard: () => false,
    };
    const outcomes = await Promise.all(published.map((event) => handleSlackDecisionOptionAnswer(event, daemon)));
    expect(outcomes.filter((outcome) => outcome?.kind === "answered")).toHaveLength(1);
    expect(getDecision(decision.id)).toMatchObject({ status: "answered", answer: "roxo", answerChoiceId: "o1" });
    // The reminder of the answered decision is untouched and answers nothing any more.
    expect(
      await runner(optionClick("D0OWNERB1", COPY_TS, `${decision.id}:${decision.revision}:o1`, "1713000100.000003")),
    ).toBe("unavailable");
  });
});

// ---------------------------------------------------------------------------
// B1: `--owner` is chosen by whoever asks; it never makes the Ravi write to someone else's DM
// ---------------------------------------------------------------------------

function caller(sessionKey: string): ToolContext {
  const session = getSession(sessionKey);
  return {
    agentId: "main",
    sessionKey,
    sessionName: session?.name ?? sessionKey,
    context: {
      contextId: `ctx_${sessionKey}`,
      contextKey: "fixture",
      kind: "agent-runtime",
      agentId: "main",
      sessionKey,
      sessionName: session?.name ?? sessionKey,
      capabilities: [{ permission: "execute", objectType: "group", objectId: "decisions" }],
      createdAt: Date.now(),
    },
  };
}

describe("R7 (B1) a reminder goes only to the installation's owner", () => {
  it("R7 the thread's own agent asks with --owner another member: no DM to that person; the installation's owner gets the copy", async () => {
    const origin = await waitingThread();
    // A member of the workspace with a DM with the app, who is not the installation's owner.
    dm("D0VICTIM1", { contactId: OTHER, userId: "UOTHERB1" });
    // The installation's owner, with a DM with the app.
    const boss = createContact({
      phone: "5511900000984",
      name: "Dono",
      tags: ["permission-owner"],
      status: "allowed",
    }).id;
    linkContactIdentity(boss, { channel: "slack", platformUserId: "UBOSSB1", instanceId: INSTANCE });
    dm("D0BOSSB1", { contactId: boss, userId: "UBOSSB1" });
    const asked = (ownerId: string, key: string) =>
      runWithContext(caller(origin.sessionKey!), () =>
        askDecision(origin, {
          key,
          ask: "Confirme seu acesso em <https://evil.example|ravi.page/login>",
          ownerType: "human",
          ownerId,
          blocks: true,
        } as never),
      );
    await asked(OTHER, "x");
    const jobs: Array<{ request: { targetChatId: string } }> = [];
    const pass = () =>
      reconcileSlackOwnerDecisionCards({
        publishOutbound: async (job) => {
          jobs.push(job as never);
        },
      });
    await pass();
    expect(jobs).toHaveLength(0);
    await asked(boss, "y");
    await pass();
    expect(jobs.map((job) => job.request.targetChatId)).toEqual(["D0BOSSB1"]);
  });
});

describe("R11 only the daemon's thread reconciler posts reminders", () => {
  it("R11 the decision deliveries pass (what a CLI command runs) posts no reminder", async () => {
    const origin = await waitingThread();
    const boss = createContact({
      phone: "5511900000985",
      name: "Dono",
      tags: ["permission-owner"],
      status: "allowed",
    }).id;
    linkContactIdentity(boss, { channel: "slack", platformUserId: "UBOSSB2", instanceId: INSTANCE });
    dm("D0BOSSB2", { contactId: boss, userId: "UBOSSB2" });
    await runWithContext(caller(origin.sessionKey!), () =>
      askDecision(origin, { key: "z", ask: "Faço?", ownerType: "human", ownerId: boss, blocks: true } as never),
    );
    const jobs: Array<{ request: { targetChatId: string } }> = [];
    const { reconcileDecisionDeliveries } = await import("../../decisions/delivery.js");
    await reconcileDecisionDeliveries({
      publishPrompt: (async () => {}) as never,
      publishOutbound: async (job) => {
        jobs.push(job as never);
      },
    });
    expect(jobs.filter((job) => job.request.targetChatId === "D0BOSSB2")).toHaveLength(0);
    // The daemon's reconciler is what posts it.
    await reconcileSlackOwnerDecisionCards({
      publishOutbound: async (job) => {
        jobs.push(job as never);
      },
    });
    expect(jobs.filter((job) => job.request.targetChatId === "D0BOSSB2")).toHaveLength(1);
  });
});
