/**
 * Where the decision card in the owner's DM goes, against the real SQLite store and the real Slack identity resolver:
 * only the one DM chat of the workspace whose participant is the owner AND the Slack user the owner owns there.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createContact, linkContactIdentity } from "../../contacts.js";
import { dbUpsertChat, dbUpsertChatParticipant } from "../../router/router-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { resolveSlackOwnerDm } from "./decision-owner-card.js";
import { runWithContext, type ToolContext } from "../../cli/context.js";
import { getOrCreateSession, getSession } from "../../router/index.js";
import { markOwnerCardShown, ownerCardEmissionId } from "../../decisions/card-emissions.js";
import { formatDecisionChoice, type DecisionChoice } from "../../decisions/question.js";
import { askDecision, resolveDecisionOrigin } from "../../decisions/service.js";
import { findDecisionCardClick, getDecision } from "../../decisions/store.js";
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
// Two places answer at once: the root card and the copy in force at the end of the DM
// ---------------------------------------------------------------------------

const PARENT = "owner-card-real-parent";
const REQUEST = "owner-card-real-thread";
const ROOT_TS = "1713000000.000100";
const COPY_TS = "1713000000.000900";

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

describe("the root card and the copy in force answer at the same moment", () => {
  it("both clicks are admitted by the runner, and the core records exactly one answer", async () => {
    const origin = await waitingThread();
    const { decision } = await runWithContext(caller(PARENT), () =>
      askDecision(origin, {
        key: "cor",
        ask: formatDecisionChoice(CHOICE),
        choice: CHOICE,
        ownerType: "human",
        ownerId: OWNER,
        blocks: true,
      } as never),
    );
    const copyId = ownerCardEmissionId(decision.id, decision.revision, OWNER, 1);
    expect(
      markOwnerCardShown(copyId, { instanceId: INSTANCE, conversationRef: "D0OWNERB1", messageRef: COPY_TS }),
    ).toBe(true);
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
      await runner(optionClick("C123", ROOT_TS, `${decision.id}:${decision.revision}:o1`, "1713000100.000001")),
    ).toBe("recorded");
    expect(
      await runner(optionClick("D0OWNERB1", COPY_TS, `${decision.id}:${decision.revision}:o1`, "1713000100.000002")),
    ).toBe("recorded");
    expect(published).toHaveLength(2);
    const { answerDecisionFromOwnerCard } = await import("../../decisions/owner-card.js");
    const daemon = {
      answer: answerDecisionFromOwnerCard,
      findClick: findDecisionCardClick,
      getDecision,
      requestReply: (async () => ({})) as never,
      isOwnerCard: () => false,
    };
    const outcomes = await Promise.all(published.map((event) => handleSlackDecisionOptionAnswer(event, daemon)));
    const answered = outcomes.filter((outcome) => outcome?.kind === "answered");
    const refused = outcomes.filter((outcome) => outcome?.kind === "refused");
    expect(answered).toHaveLength(1);
    expect(refused).toEqual([{ kind: "refused", reason: "stale" }]);
    expect(getDecision(decision.id)).toMatchObject({ status: "answered", answer: "roxo", answerChoiceId: "o1" });
  });
});
