/**
 * Option buttons on the decision card, against the real SQLite store and the real Slack identity resolver: every
 * check of who may click (owner, stranger, homonym, agent identity, unknown sender, conversation, card origin, button
 * position) and the daemon's recorded-click match, each one with its own case.
 */
import { existsSync, mkdirSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  deferDecisionEdit,
  issuedDecisionEdit,
  releaseDecisionEdit,
  reserveDecisionEdit,
  retryDecisionEdits,
} from "./decision-edit-retry.js";
import { migrateDecisions } from "../../decisions/schema.js";
import { Database } from "bun:sqlite";
import { sleep } from "bun";
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { runWithContext, type ToolContext } from "../../cli/context.js";
import {
  dbSetSetting,
  dbUpsertChat,
  dbUpsertChatMessage,
  dbUpsertChatParticipant,
  getDb,
} from "../../router/router-db.js";
import { getOrCreateSession, getSession } from "../../router/index.js";
import { createSlackThreadLifecycle, markSlackThreadRootDelivered } from "./thread-lifecycle-store.js";
import { finalizeSlackThreadCreation } from "./thread-lifecycle.js";
import { createContact, linkContactIdentity, upsertAgentPlatformIdentity } from "../../contacts.js";
import { answerDecision, askDecision, decisionHistory, resolveDecisionOrigin } from "../../decisions/service.js";
import { findDecisionCardClick, getDecision, recordDecisionCardClick } from "../../decisions/store.js";
import { decisionWaitQuestion, formatDecisionChoice, type DecisionChoice } from "../../decisions/question.js";
import type { Decision, DecisionOrigin } from "../../decisions/types.js";
import { setApprovalGrantorRouterConfigForTest } from "./grantors.js";
import { runThreadMutation } from "../../threads/schema-fence.js";
import {
  handleSlackDecisionOptionAnswer,
  handleSlackDecisionOptionClick,
  openSlackDecisionAnswerForm,
} from "./decision-answer.js";
import { detachChatFromSession } from "../../router/sessions.js";
import { unlinkContactIdentity } from "../../contacts.js";
import * as grantors from "../../approval/grantor.js";
import { getKnowledgeDb } from "../../knowledge/store/db.js";
import { SlackApiError, SlackTransportError, SlackWebApiClient } from "./client.js";
import { SlackSocketModeService } from "./socket-mode.js";
import { SlackGatewayModeService } from "./gateway-mode.js";
import { privateDecisionClick, privateDecisionBlocks, reconcilePrivateDecisions } from "./decision-presentations.js";
import { answerDecisionRecord, askDecisionRecord, findDecisionCardForm } from "../../decisions/store.js";
import { acknowledgeHandoff, acknowledgeHandoffsForChild, openHandoff } from "../../handoffs/store.js";
import { handleSlackDecisionAnswerSubmission, openSlackDecisionAnswerFormFromHome } from "./decision-answer.js";
import { decisionDeliveries, reconcileDecisionDeliveries } from "../../decisions/delivery.js";
import { guardChannelOutboundJob } from "../outbound-consumer.js";
import type { ChannelOutboundJob } from "../outbound-stream.js";
import { buildSlackThreadCard, slackThreadCardDecisions } from "./thread-card.js";
import { listDecisions } from "../../decisions/store.js";

const INSTANCE = "fixture-slack";
const ROOT_TS = "1713000000.000100";
const PARENT = "card-real-parent";
const REQUEST = "card-real-thread";
const CHOICE: DecisionChoice = {
  kind: "single",
  question: "Qual modelo?",
  options: [
    { id: "sonnet", label: "Sonnet", fullText: "Sonnet", risk: "none" },
    { id: "opus", label: "Opus", fullText: "Opus", risk: "none" },
  ],
  recommendation: null,
};

let state: string | null = null;
let OWNER = "";
const savedEnv: Record<string, string | undefined> = {};

beforeEach(async () => {
  state = await createIsolatedRaviState("ravi-card-real-");
  for (const key of Object.keys(process.env).filter((name) => name.startsWith("RAVI_") && name !== "RAVI_STATE_DIR")) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  setApprovalGrantorRouterConfigForTest(() => null);
  OWNER = createContact({ phone: "5511900000971", name: "Dona", status: "allowed" }).id;
  linkContactIdentity(OWNER, { channel: "slack", platformUserId: "UOWNERA1", instanceId: INSTANCE });
  const stranger = createContact({ phone: "5511900000972", name: "Outra pessoa", status: "allowed" }).id;
  linkContactIdentity(stranger, { channel: "slack", platformUserId: "UOTHER01", instanceId: INSTANCE });
  // Same name as the owner, another person.
  const homonym = createContact({ phone: "5511900000973", name: "Dona", status: "allowed" }).id;
  linkContactIdentity(homonym, { channel: "slack", platformUserId: "UHOMON01", instanceId: INSTANCE });
  upsertAgentPlatformIdentity({ agentId: "main", channel: "slack", instanceId: INSTANCE, platformUserId: "UAGENT01" });
});

afterEach(async () => {
  setApprovalGrantorRouterConfigForTest();
  for (const [key, value] of Object.entries(savedEnv)) if (value !== undefined) process.env[key] = value;
  await cleanupIsolatedRaviState(state);
  state = null;
});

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

async function thread(channel = "C123"): Promise<DecisionOrigin> {
  getOrCreateSession(PARENT, "main", state!, { name: PARENT, chatType: "channel" });
  const root = dbUpsertChat({
    channel: "slack",
    instanceId: INSTANCE,
    platformChatId: channel,
    chatType: channel.startsWith("D") ? "dm" : "channel",
  });
  dbUpsertChatParticipant({
    chatId: root.id,
    contactId: OWNER,
    normalizedPlatformUserId: "UOWNERA1",
    rawPlatformUserId: "UOWNERA1",
    status: "active",
  });
  createSlackThreadLifecycle({
    requestId: REQUEST,
    parentSessionKey: PARENT,
    parentSessionName: PARENT,
    accountId: INSTANCE,
    instanceId: INSTANCE,
    platformChatId: channel,
    rootCanonicalChatId: root.id,
    initialPrompt: "Decide\nA thread that waits for a decision.",
  });
  markSlackThreadRootDelivered({ requestId: REQUEST, providerThreadId: ROOT_TS, canonicalRootMessageId: "root-1" });
  const result = await finalizeSlackThreadCreation(REQUEST, {
    publishPrompt: async () => {},
    publishEvent: async () => {},
  });
  expect(result.status).toBe("opened");
  expect(result.childSessionName).toBeTruthy();
  expect(result.childSessionKey).toBeTruthy();
  const origin = resolveDecisionOrigin(undefined, result.childSessionName);
  expect(origin).toMatchObject({ type: "thread", id: REQUEST, sessionKey: result.childSessionKey });
  return origin;
}

async function ask(
  origin: DecisionOrigin,
  key: string,
  choice = CHOICE,
  owner: { ownerType: "human" | "agent" | "unassigned"; ownerId?: string } = { ownerType: "human", ownerId: OWNER },
): Promise<Decision> {
  const { decision } = await runWithContext(caller(PARENT), () =>
    askDecision(origin, { key, ask: formatDecisionChoice(choice), choice, ...owner } as never),
  );
  return decision;
}

function envelope(input: { user: string; value: string; actionId?: string; channel?: string; actionTs?: string }) {
  const channel = input.channel ?? "C123";
  return {
    envelope_id: `env-${input.user}-${input.actionTs ?? "1"}`,
    type: "interactive",
    payload: {
      type: "block_actions",
      trigger_id: "trig-1",
      user: { id: input.user },
      channel: { id: channel },
      container: { type: "message", channel_id: channel, message_ts: ROOT_TS },
      message: { ts: ROOT_TS },
      actions: [
        {
          action_id: input.actionId ?? "ravi_decision_option_1_1",
          value: input.value,
          action_ts: input.actionTs ?? "1713000100.000001",
        },
      ],
    },
  };
}

async function runnerClick(env: Record<string, unknown>) {
  const published: Record<string, unknown>[] = [];
  const opened: Array<{ view: Record<string, unknown> }> = [];
  const result = await handleSlackDecisionOptionClick({
    envelope: env as never,
    client: {
      viewsOpen: async (input) => {
        opened.push(input as never);
        return { ok: true, view: { id: "V1" } } as never;
      },
    },
    ack: () => {},
    publish: async (event) => {
      published.push(event);
    },
    accountId: INSTANCE,
    instanceId: INSTANCE,
  });
  return { result, published, opened };
}

function clickRows(decisionId: string): number {
  return (
    getDb()
      .query("SELECT COUNT(*) AS n FROM decision_history WHERE decision_id=? AND type='card-click'")
      .get(decisionId) as { n: number }
  ).n;
}

const sent: Record<string, unknown>[] = [];
const daemonDeps = async () => {
  const { answerDecisionFromOwnerCard } = await import("../../decisions/owner-card.js");
  return {
    answer: answerDecisionFromOwnerCard,
    findClick: findDecisionCardClick,
    getDecision,
    requestReply: (async (_subject: string, payload: Record<string, unknown>) => {
      sent.push(payload);
      return {};
    }) as never,
  };
};

async function formOpens(user: string, decision: Decision): Promise<boolean> {
  const opened: Array<{ view: Record<string, unknown> }> = [];
  await openSlackDecisionAnswerForm({
    envelope: envelope({
      user,
      value: `${decision.id}:${decision.revision}`,
      actionId: "ravi_decision_answer",
    }) as never,
    client: {
      viewsOpen: async (input) => {
        opened.push(input as never);
        return { ok: true, view: { id: "V1" } } as never;
      },
    },
    ack: () => {},
    accountId: INSTANCE,
    instanceId: INSTANCE,
  });
  return opened[0]?.view.callback_id !== undefined;
}

/** A state the store holds but no command produces: set directly, under the thread schema's writer lease. */
function setDecision(id: string, assignments: string): Decision {
  runThreadMutation(getDb(), `UPDATE decisions SET ${assignments} WHERE id=?`, id);
  return getDecision(id)!;
}

describe("who may answer, each check on its own, with the real store and resolver", () => {
  const IDENTITIES = ["UOWNERA1", "UOTHER01", "UHOMON01", "UAGENT01", "UNOBODY1"];

  it("the owner opens the form on the real card (the control for the cases below)", async () => {
    const decision = await ask(await thread(), "model");
    expect(await formOpens("UOWNERA1", decision)).toBe(true);
  });

  it("a decision whose origin is not a thread: no form, no click, even for its owner and a matching thread record", async () => {
    const origin = await thread();
    const decision = setDecision((await ask(origin, "model")).id, "origin_type='task'");
    expect(decision.origin.type).toBe("task");
    expect(await formOpens("UOWNERA1", decision)).toBe(false);
  });

  it("a decision an agent owns, whose owner id is the person's contact: no form for that person", async () => {
    const decision = setDecision((await ask(await thread(), "model")).id, "owner_type='agent'");
    expect([decision.ownerType, decision.ownerId]).toEqual(["agent", OWNER]);
    expect(await formOpens("UOWNERA1", decision)).toBe(false);
  });

  it("an identity that resolves to an agent never answers, even when the agent's id is the owner id", async () => {
    const decision = setDecision((await ask(await thread(), "model")).id, "owner_id='main'");
    expect([decision.ownerType, decision.ownerId]).toEqual(["human", "main"]);
    expect(await formOpens("UAGENT01", decision)).toBe(false);
    const { result } = await runnerClick(
      envelope({ user: "UAGENT01", value: `${decision.id}:${decision.revision}:sonnet` }),
    );
    expect(result).toBe("unavailable");
    expect(clickRows(decision.id)).toBe(0);
  });

  it("a person's decision without an owner is answered by no one", async () => {
    const decision = setDecision((await ask(await thread(), "model")).id, "owner_id=NULL");
    expect([decision.ownerType, decision.ownerId]).toEqual(["human", null]);
    for (const user of IDENTITIES) {
      expect(await formOpens(user, decision)).toBe(false);
      const { result } = await runnerClick(envelope({ user, value: `${decision.id}:${decision.revision}:sonnet` }));
      expect(result).toBe("unavailable");
    }
    expect(clickRows(decision.id)).toBe(0);
  });
});

describe("an option click, end to end with the real store and resolver", () => {
  it("the owner's click on the card is recorded with its full destination and answered by the daemon", async () => {
    const decision = await ask(await thread(), "model");
    const { result, published } = await runnerClick(
      envelope({ user: "UOWNERA1", value: `${decision.id}:${decision.revision}:sonnet` }),
    );
    expect(result).toBe("recorded");
    expect(clickRows(decision.id)).toBe(1);
    const outcome = await handleSlackDecisionOptionAnswer(published[0], await daemonDeps());
    expect(outcome?.kind).toBe("answered");
    const stored = getDecision(decision.id)!;
    expect(stored.status).toBe("answered");
    expect(stored.answerChoiceId).toBe("sonnet");
    // The answer carries only the click's opaque local reference.
    expect(stored.sourceMessageId).toBe(findDecisionCardClick(decision.id, String(published[0]!.clickId))!.ref);
    expect(stored.sourceMessageId).toMatch(/^card-click:[0-9a-f-]{36}$/);
    // The click's binding is never shown in the decision's history.
    const row = decisionHistory(decision.id).find((entry) => entry.type === "card-click")!;
    expect(row.actor).toBeNull();
    expect(JSON.parse(row.snapshot)).toEqual({ revision: decision.revision, channel: "slack" });
  });

  it("what `decisions show --json` reads, before and after the answer, never carries the click's conversation, card, moment or person", async () => {
    const decision = await ask(await thread(), "model");
    const show = () =>
      JSON.stringify({
        decision: getDecision(decision.id),
        deliveries: decisionDeliveries(decision.id),
        history: decisionHistory(decision.id),
      });
    const { published } = await runnerClick(
      envelope({
        user: "UOWNERA1",
        value: `${decision.id}:${decision.revision}:sonnet`,
        actionTs: "1713000177.000042",
      }),
    );
    const before = show();
    await handleSlackDecisionOptionAnswer(published[0], await daemonDeps());
    const after = show();
    expect(getDecision(decision.id)!.status).toBe("answered");
    for (const text of [before, after]) {
      expect(text).not.toContain(String(published[0]!.clickId));
      expect(text).not.toContain("slack:click:");
      expect(text).not.toContain("1713000177.000042");
      expect(text).not.toContain("UOWNERA1");
    }
  });

  it("records nothing for another person, a homonym, an agent identity or an unknown sender", async () => {
    const decision = await ask(await thread(), "model");
    for (const user of ["UOTHER01", "UHOMON01", "UAGENT01", "UNOBODY1"]) {
      const { result, published } = await runnerClick(
        envelope({ user, value: `${decision.id}:${decision.revision}:sonnet` }),
      );
      expect(result).toBe("unavailable");
      expect(published).toEqual([]);
    }
    expect(clickRows(decision.id)).toBe(0);
    expect(getDecision(decision.id)!.status).toBe("open");
  });

  it("records nothing on a decision an agent owns or no one owns, whoever clicks", async () => {
    const origin = await thread();
    const byAgent = await ask(origin, "deploy", CHOICE, { ownerType: "agent", ownerId: "main" });
    // No one owns it only as a stored row (recorded before owner-resolution gave every thread decision an owner).
    const byNobody = askDecisionRecord(origin, {
      key: "orfa",
      ask: formatDecisionChoice(CHOICE),
      choice: CHOICE,
      ownerType: "unassigned",
    }).decision;
    expect([byAgent.ownerType, byNobody.ownerType, byNobody.ownerId]).toEqual(["agent", "unassigned", null]);
    for (const decision of [byAgent, byNobody]) {
      for (const user of ["UOWNERA1", "UAGENT01"]) {
        for (const position of ["1", "2"]) {
          const { result, published } = await runnerClick(
            envelope({
              user,
              value: `${decision.id}:${decision.revision}:sonnet`,
              actionId: `ravi_decision_option_${position}_1`,
            }),
          );
          expect(result).toBe("unavailable");
          expect(published).toEqual([]);
        }
      }
      expect(clickRows(decision.id)).toBe(0);
    }
  });

  it("records nothing from another conversation or from a thread the Ravi did not post as a card", async () => {
    const decision = await ask(await thread(), "model");
    const value = `${decision.id}:${decision.revision}:sonnet`;
    expect((await runnerClick(envelope({ user: "UOWNERA1", value, channel: "C999" }))).result).toBe("unavailable");
    runThreadMutation(getDb(), "UPDATE slack_thread_lifecycle SET source='inbound' WHERE request_id=?", REQUEST);
    expect((await runnerClick(envelope({ user: "UOWNERA1", value }))).result).toBe("unavailable");
    expect(clickRows(decision.id)).toBe(0);
  });

  it("a button's position must be the one the card shows: a second decision of the same root is not reached by the first's button", async () => {
    const origin = await thread();
    const first = await ask(origin, "model");
    const second = await ask(origin, "prazo", { ...CHOICE, question: "Qual prazo?" });
    // The second decision's value on the first decision's button position.
    const misplaced = await runnerClick(
      envelope({
        user: "UOWNERA1",
        value: `${second.id}:${second.revision}:sonnet`,
        actionId: "ravi_decision_option_1_1",
      }),
    );
    expect(misplaced.result).toBe("unavailable");
    // At its own position, it is recorded.
    const placed = await runnerClick(
      envelope({
        user: "UOWNERA1",
        value: `${second.id}:${second.revision}:sonnet`,
        actionId: "ravi_decision_option_2_1",
      }),
    );
    expect(placed.result).toBe("recorded");
    expect(clickRows(first.id)).toBe(0);
    expect(clickRows(second.id)).toBe(1);
  });

  it("the daemon answers nothing from a click event that does not match a recorded click", async () => {
    const decision = await ask(await thread(), "model");
    const { published } = await runnerClick(
      envelope({ user: "UOWNERA1", value: `${decision.id}:${decision.revision}:sonnet` }),
    );
    const deps = await daemonDeps();
    for (const forged of [
      { ...published[0], clickId: "slack:click:C123:x:y:UOWNERA1" },
      { ...published[0], optionId: "opus" },
      { ...published[0], instanceId: "other-instance" },
      { ...published[0], accountId: "other-account" },
      { ...published[0], userId: "UOTHER01" },
      { ...published[0], revision: decision.revision + 1 },
      { ...published[0], channelId: "C999" },
      { ...published[0], threadTs: "1713000999.000100" },
    ]) {
      expect(await handleSlackDecisionOptionAnswer(forged, deps)).toEqual({ kind: "refused", reason: "not_this_form" });
    }
    expect(getDecision(decision.id)!.status).toBe("open");
  });

  it("the daemon answers nothing from a recorded click of another channel, even with the same ids", async () => {
    const decision = await ask(await thread(), "model");
    const { published } = await runnerClick(
      envelope({ user: "UOWNERA1", value: `${decision.id}:${decision.revision}:sonnet` }),
    );
    const clickId = "slack:click:C123:9.9:9.9:UOWNERA1";
    recordDecisionCardClick(decision, {
      clickId,
      revision: decision.revision,
      optionId: "sonnet",
      senderId: "UOWNERA1",
      channel: "whatsapp",
      accountId: INSTANCE,
      instanceId: INSTANCE,
      chatId: "C123",
      threadId: ROOT_TS,
    });
    expect(await handleSlackDecisionOptionAnswer({ ...published[0], clickId }, await daemonDeps())).toEqual({
      kind: "refused",
      reason: "not_this_form",
    });
    expect(getDecision(decision.id)!.status).toBe("open");
  });

  it("records one row per click id however many clicks came before, and a redelivered click keeps its reference", async () => {
    const decision = await ask(await thread(), "model");
    const click = (n: number) => ({
      clickId: `slack:click:C123:${ROOT_TS}:1713000200.${String(n).padStart(6, "0")}:UOWNERA1`,
      revision: decision.revision,
      optionId: "sonnet",
      senderId: "UOWNERA1",
      channel: "slack",
      accountId: INSTANCE,
      instanceId: INSTANCE,
      chatId: "C123",
      threadId: ROOT_TS,
    });
    const first = recordDecisionCardClick(decision, click(0));
    for (let n = 1; n <= 55; n++) recordDecisionCardClick(decision, click(n));
    expect(clickRows(decision.id)).toBe(56);
    const again = recordDecisionCardClick(decision, click(0));
    expect(clickRows(decision.id)).toBe(56);
    expect(again.ref).toBe(first.ref);
    expect(findDecisionCardClick(decision.id, click(0).clickId)?.ref).toBe(first.ref);
  });

  it("a click whose publication failed is answered when the same click is delivered again, with one row", async () => {
    const decision = await ask(await thread(), "model");
    const env = envelope({ user: "UOWNERA1", value: `${decision.id}:${decision.revision}:sonnet` });
    const failed = await handleSlackDecisionOptionClick({
      envelope: env as never,
      client: { viewsOpen: async () => ({ ok: true, view: { id: "V1" } }) as never },
      ack: () => {},
      publish: async () => {
        throw new Error("nats down");
      },
      accountId: INSTANCE,
      instanceId: INSTANCE,
    });
    expect(failed).toBe("publish_failed");
    const { result, published } = await runnerClick(env);
    expect(result).toBe("recorded");
    expect(clickRows(decision.id)).toBe(1);
    expect((await handleSlackDecisionOptionAnswer(published[0], await daemonDeps()))?.kind).toBe("answered");
  });

  it("the same click published twice answers once, with one delivery and one receipt; the second is silent", async () => {
    sent.length = 0;
    const decision = await ask(await thread(), "model");
    const { published } = await runnerClick(
      envelope({ user: "UOWNERA1", value: `${decision.id}:${decision.revision}:sonnet` }),
    );
    const deps = await daemonDeps();
    expect((await handleSlackDecisionOptionAnswer(published[0], deps))?.kind).toBe("answered");
    // The same publication again, as a restarted consumer would see it.
    expect(await handleSlackDecisionOptionAnswer(published[0], deps)).toBeNull();
    expect(getDecision(decision.id)!.status).toBe("answered");
    expect(clickRows(decision.id)).toBe(1);
    expect(decisionDeliveries(decision.id).filter((delivery) => delivery.kind === "answer")).toHaveLength(1);
    expect(sent.map((message) => message.text)).toEqual(["Resposta registrada."]);
    // Another click, recorded on the card's older revision, still hears that the question changed.
    const older = recordDecisionCardClick(decision, {
      clickId: "slack:click:C123:1713000000.000100:1713000300.000001:UOWNERA1",
      revision: decision.revision,
      optionId: "opus",
      senderId: "UOWNERA1",
      channel: "slack",
      accountId: INSTANCE,
      instanceId: INSTANCE,
      chatId: "C123",
      threadId: ROOT_TS,
    });
    await handleSlackDecisionOptionAnswer({ ...published[0], clickId: older.clickId, optionId: "opus" }, deps);
    expect(sent.at(-1)?.text).toBe("Esta pergunta mudou ou já foi respondida. A resposta não foi registrada.");
    expect(getDecision(decision.id)!.answerChoiceId).toBe("sonnet");
  });

  it("an option whose text the outbound guard changes gets no button; the other options still record what they show", async () => {
    const origin = await thread();
    const choice: DecisionChoice = {
      kind: "single",
      question: "Qual relatório?",
      options: [
        { id: "consultar", label: "Consultar", fullText: "Consultar https://acme.ravi.page/relatorio", risk: "none" },
        { id: "ignorar", label: "Ignorar", fullText: "Ignorar por agora", risk: "none" },
      ],
      recommendation: null,
    };
    const decision = await ask(origin, "relatorio", choice);
    const job = {
      jobId: "card-1",
      request: {
        target: { channel: "slack", accountId: INSTANCE, chatId: "C123" },
        content: {
          type: "chat_action",
          actionId: "message.edit",
          providerMessageId: ROOT_TS,
          text: "Decide",
          threadCard: {
            status: "waiting",
            decisions: slackThreadCardDecisions(listDecisions({ type: "thread", id: REQUEST }, true)),
          },
        },
      },
    } as unknown as ChannelOutboundJob;
    // The destination is protected: links are removed from everything the card shows.
    const guarded = guardChannelOutboundJob(job, {
      knowledgeGuard: () =>
        ({
          sessionName: "s",
          agentId: "main",
          instanceId: INSTANCE,
          channel: "slack",
          chatId: "C123",
          normalizedChatId: "C123",
          contactId: OWNER,
          guardedUntil: Date.now() + 60_000,
        }) as never,
      guardKnowledgeText: (text) => text.replace(/https:\/\/\S+/g, "[link removido]"),
    });
    const content = guarded.request.content as { text: string; threadCard: Parameters<typeof buildSlackThreadCard>[1] };
    const card = buildSlackThreadCard(content.text, content.threadCard);
    const shown = JSON.stringify(card.blocks);
    expect(shown).toContain("Consultar [link removido]");
    expect(shown).not.toContain("acme.ravi.page");
    // What a click on "Consultar" would record is the canonical text, with the link the card hides.
    const recorded = getDecision(decision.id)!.choice!.options.find((option) => option.id === "consultar")!;
    expect(recorded.fullText).toContain("https://acme.ravi.page/relatorio");
    // So there is no button for it, and the card says how to answer it.
    expect(shown).not.toContain(`${decision.id}:${decision.revision}:consultar`);
    expect(shown).toContain("Consultar: conteúdo omitido neste canal; responda em “Outra resposta…”");
    expect(shown).toContain(`${decision.id}:${decision.revision}:ignorar`);
    expect(shown).toContain("Outra resposta…");
    // The option the card shows whole still records on its own button, at its own position.
    const { result } = await runnerClick(
      envelope({
        user: "UOWNERA1",
        value: `${decision.id}:${decision.revision}:ignorar`,
        actionId: "ravi_decision_option_1_2",
      }),
    );
    expect(result).toBe("recorded");
  });

  it("two consumers delivering the same click at once: one answer, one delivery, one receipt", async () => {
    sent.length = 0;
    const decision = await ask(await thread(), "model");
    const { published } = await runnerClick(
      envelope({ user: "UOWNERA1", value: `${decision.id}:${decision.revision}:sonnet` }),
    );
    const base = await daemonDeps();
    // Both consumers have read the open decision before either answers: the second loses the race to the first.
    let arrived = 0;
    let release: () => void = () => {};
    const bothRead = new Promise<void>((resolve) => {
      release = resolve;
    });
    const deps = {
      ...base,
      answer: (async (input) => {
        arrived += 1;
        if (arrived === 2) release();
        await bothRead;
        return base.answer(input);
      }) as typeof base.answer,
    };
    const outcomes = await Promise.all([
      handleSlackDecisionOptionAnswer(published[0], deps),
      handleSlackDecisionOptionAnswer({ ...published[0] }, deps),
    ]);
    expect(arrived).toBe(2);
    expect(outcomes.filter((outcome) => outcome?.kind === "answered")).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome === null)).toHaveLength(1);
    expect(getDecision(decision.id)!.status).toBe("answered");
    expect(decisionDeliveries(decision.id).filter((delivery) => delivery.kind === "answer")).toHaveLength(1);
    expect(sent.map((message) => message.text)).toEqual(["Resposta registrada."]);
  });

  it("a decision whose question the guard changes gets no option button: the card, its fallback and no direct record", async () => {
    const origin = await thread();
    const choice: DecisionChoice = {
      kind: "single",
      question: "Consultar o relatório https://example.invalid/relatorio-azul?",
      options: [
        { id: "sim", label: "Sim", fullText: "Sim", risk: "none" },
        { id: "depois", label: "Depois", fullText: "Depois", risk: "none" },
      ],
      recommendation: null,
    };
    const decision = await ask(origin, "relatorio", choice);
    const job = {
      jobId: "card-1",
      request: {
        target: { channel: "slack", accountId: INSTANCE, chatId: "C123" },
        content: {
          type: "chat_action",
          actionId: "message.edit",
          providerMessageId: ROOT_TS,
          text: "Decide",
          threadCard: {
            status: "waiting",
            decisions: slackThreadCardDecisions(listDecisions({ type: "thread", id: REQUEST }, true)),
          },
        },
      },
    } as unknown as ChannelOutboundJob;
    const guarded = guardChannelOutboundJob(job, {
      knowledgeGuard: () =>
        ({
          sessionName: "s",
          agentId: "main",
          instanceId: INSTANCE,
          channel: "slack",
          chatId: "C123",
          normalizedChatId: "C123",
          contactId: OWNER,
          guardedUntil: Date.now() + 60_000,
        }) as never,
      guardKnowledgeText: (text) => text.replace(/https:\/\/\S+/g, "[link removido]"),
    });
    const content = guarded.request.content as { text: string; threadCard: Parameters<typeof buildSlackThreadCard>[1] };
    const card = buildSlackThreadCard(content.text, content.threadCard);
    for (const blocks of [card.blocks, card.fallbackBlocks]) {
      const shown = JSON.stringify(blocks);
      expect(shown).toContain("Consultar o relatório [link removido]");
      expect(shown).not.toContain("example.invalid");
      // "Sim" alone would record an answer to a target the card hides: no direct button for any option.
      expect(shown).not.toContain(`${decision.id}:${decision.revision}:sim`);
      expect(shown).not.toContain(`${decision.id}:${decision.revision}:depois`);
      expect(shown).not.toContain("ravi_decision_option_");
      expect(shown).toContain("Escolher…");
      expect(shown).toContain("Parte da pergunta foi omitida nesta conversa.");
    }
    expect(getDecision(decision.id)!.ask).toContain("https://example.invalid/relatorio-azul");
    expect(clickRows(decision.id)).toBe(0);
    expect(getDecision(decision.id)!.status).toBe("open");
  });

  it("options that read the same once Slack abbreviates the buttons get no button, only the form; distinct ones keep theirs", async () => {
    const origin = await thread();
    const card = (decisionKey: string) => {
      const pending = listDecisions({ type: "thread", id: REQUEST }, true).filter((entry) => entry.key === decisionKey);
      return buildSlackThreadCard("Decide", { status: "waiting", decisions: slackThreadCardDecisions(pending) });
    };
    const option = (id: string, label: string) => ({ id, label, fullText: label, risk: "none" as const });
    // The case of the review: the target only at the end of two long labels (56 and 57 characters).
    const lookAlike = await ask(origin, "relatorio", {
      kind: "single",
      question: "Qual relatório consultar?",
      options: [
        option("azul", "Consultar o relatório mensal consolidado da unidade Azul"),
        option("verde", "Consultar o relatório mensal consolidado da unidade Verde"),
      ],
      recommendation: null,
    });
    expect(lookAlike.choice!.options.map((entry) => entry.label.length)).toEqual([56, 57]);
    const ambiguous = card("relatorio");
    for (const blocks of [ambiguous.blocks, ambiguous.fallbackBlocks]) {
      const shown = JSON.stringify(blocks);
      expect(shown).not.toContain("ravi_decision_option_");
      expect(shown).not.toContain(`${lookAlike.id}:${lookAlike.revision}:verde`);
      expect(shown).toContain("Escolher…");
      expect(shown).not.toContain("Outra resposta…");
    }
    expect(clickRows(lookAlike.id)).toBe(0);
    // The control: long labels that differ within what the client shows keep their buttons.
    const distinct = await ask(origin, "unidade", {
      kind: "single",
      question: "Qual unidade?",
      options: [
        option("azul", "Unidade Azul: consultar o relatório mensal consolidado"),
        option("verde", "Unidade Verde: consultar o relatório mensal consolidado"),
      ],
      recommendation: null,
    });
    const clear = card("unidade");
    for (const blocks of [clear.blocks, clear.fallbackBlocks]) {
      const shown = JSON.stringify(blocks);
      expect(shown).toContain(`${distinct.id}:${distinct.revision}:azul`);
      expect(shown).toContain(`${distinct.id}:${distinct.revision}:verde`);
      expect(shown).not.toContain("Alguns botões ficariam iguais");
    }
  });

  it("an option labeled like the form's button, or two that are the same in Unicode, get no button; the form stays unambiguous", async () => {
    const origin = await thread();
    const option = (id: string, label: string) => ({ id, label, fullText: label, risk: "none" as const });
    const cardOf = (decisionKey: string) => {
      const pending = listDecisions({ type: "thread", id: REQUEST }, true).filter((entry) => entry.key === decisionKey);
      return buildSlackThreadCard("Decide", { status: "waiting", decisions: slackThreadCardDecisions(pending) });
    };
    const buttonsOf = (blocks: readonly Record<string, unknown>[]) =>
      blocks
        .flatMap((block) => (Array.isArray(block.elements) ? (block.elements as Record<string, any>[]) : []))
        .filter((element) => element.type === "button")
        .map((element) => ({ action: element.action_id, text: element.text.text }));
    const cases: Array<[string, DecisionChoice]> = [
      // An option that reads like the form's button, without and with the recommendation.
      [
        "imita",
        {
          kind: "single",
          question: "Como seguir?",
          options: [option("outra", "Outra resposta…"), option("seguir", "Seguir")],
          recommendation: null,
        },
      ],
      [
        "imita-recomendada",
        {
          kind: "single",
          question: "Como seguir, de novo?",
          options: [option("outra", "Outra resposta…"), option("seguir", "Seguir")],
          recommendation: { text: "Outra resposta…", optionId: "outra" },
        },
      ],
      // "Café" precomposed and decomposed: the same on screen, two effects.
      [
        "cafe",
        {
          kind: "single",
          question: "Qual café?",
          options: [option("um", "Caf\u00e9"), option("dois", "Cafe\u0301")],
          recommendation: null,
        },
      ],
    ];
    for (const [key, choice] of cases) {
      const decision = await ask(origin, key, choice);
      const card = cardOf(key);
      for (const blocks of [card.blocks, card.fallbackBlocks]) {
        expect(buttonsOf(blocks)).toEqual([{ action: "ravi_decision_answer", text: "Escolher…" }]);
      }
      expect(clickRows(decision.id)).toBe(0);
    }
    // The control: distinct labels keep their buttons next to the form's.
    await ask(origin, "controle", {
      kind: "single",
      question: "Qual?",
      options: [option("cha", "Chá"), option("cafe", "Caf\u00e9")],
      recommendation: null,
    });
    const control = cardOf("controle");
    for (const blocks of [control.blocks, control.fallbackBlocks])
      expect(buttonsOf(blocks).map((button) => button.text)).toEqual(["Chá", "Caf\u00e9", "Outra resposta…"]);
  });

  it("a long label is written out whole before the click, and its button stays", async () => {
    const origin = await thread();
    const long = "Consultar o relatório mensal consolidado da unidade Azul";
    const decision = await ask(origin, "longo", {
      kind: "single",
      question: "O que fazer?",
      options: [
        { id: "consultar", label: long, fullText: long, risk: "none" },
        { id: "adiar", label: "Adiar", fullText: "Adiar", risk: "none" },
      ],
      recommendation: null,
    });
    const card = buildSlackThreadCard("Decide", {
      status: "waiting",
      decisions: slackThreadCardDecisions(listDecisions({ type: "thread", id: REQUEST }, true)),
    });
    for (const blocks of [card.blocks, card.fallbackBlocks]) {
      const details = blocks.filter((block) => String(block.block_id).startsWith("ravi_decision_details_1")) as Array<
        Record<string, any>
      >;
      expect(details.map((block) => block.text.text).join("\n")).toContain(long);
      const shown = JSON.stringify(blocks);
      expect(shown).toContain(`${decision.id}:${decision.revision}:consultar`);
      expect(shown).toContain(`${decision.id}:${decision.revision}:adiar`);
    }
  });

  it("a repeated label is measured as its button shows it, with its number: past the limit, number and full text are written out", async () => {
    const origin = await thread();
    const option = (id: string, label: string) => ({ id, label, fullText: label, risk: "none" as const });
    const detailsOf = (blocks: Array<Record<string, any>>, index: number) =>
      blocks
        .filter((block) => String(block.block_id).startsWith(`ravi_decision_details_${index}`))
        .map((block) => block.text.text)
        .join("\n");
    // The case of the review: 30-character labels, each twice, become 33-character buttons whose target is past 30.
    const alaA = "Consultar o relatório da ala A";
    const alaB = "Consultar o relatório da ala B";
    expect([alaA.length, alaB.length]).toEqual([30, 30]);
    const wards = await ask(origin, "alas", {
      kind: "single",
      question: "Qual relatório consultar?",
      options: [option("op0", alaA), option("op1", alaB), option("op2", alaA), option("op3", alaB)],
      recommendation: null,
    });
    // The boundary: a repeated 27-character label shows 30 on its button and needs no detail; 28 shows 31 and does.
    const short = "Consultar o relatório ala C";
    const edge = "Consultar o relatório alas D";
    expect([short.length, edge.length]).toEqual([27, 28]);
    await ask(origin, "fronteira", {
      kind: "single",
      question: "Qual?",
      options: [option("c0", short), option("c1", short), option("d0", edge), option("d1", edge)],
      recommendation: null,
    });
    const card = buildSlackThreadCard("Decide", {
      status: "waiting",
      decisions: slackThreadCardDecisions(listDecisions({ type: "thread", id: REQUEST }, true)),
    });
    for (const blocks of [card.blocks, card.fallbackBlocks] as Array<Array<Record<string, any>>>) {
      const shown = JSON.stringify(blocks);
      // Each number is bound to its whole text before the click, and the buttons stay.
      expect(detailsOf(blocks, 1).split("\n")).toEqual([`1. ${alaA}`, `2. ${alaB}`, `3. ${alaA}`, `4. ${alaB}`]);
      for (const id of ["op0", "op1", "op2", "op3"]) expect(shown).toContain(`${wards.id}:${wards.revision}:${id}`);
      expect(detailsOf(blocks, 2).split("\n")).toEqual([`3. ${edge}`, `4. ${edge}`]);
    }
  });

  it("finds a recorded click only by its decision and its own id", async () => {
    const origin = await thread();
    const decision = await ask(origin, "model");
    const other = await ask(origin, "outra");
    recordDecisionCardClick(decision, {
      clickId: "slack:click:C123:1.1:2.2:UOWNERA1",
      revision: decision.revision,
      optionId: "sonnet",
      senderId: "UOWNERA1",
      channel: "slack",
      accountId: INSTANCE,
      instanceId: INSTANCE,
      chatId: "C123",
      threadId: ROOT_TS,
    });
    expect(findDecisionCardClick(decision.id, "slack:click:C123:1.1:2.2:UOWNERA1")?.optionId).toBe("sonnet");
    expect(findDecisionCardClick(decision.id, "slack:click:C123:1.1:2.3:UOWNERA1")).toBeNull();
    expect(findDecisionCardClick(other.id, "slack:click:C123:1.1:2.2:UOWNERA1")).toBeNull();
  });
});

describe("one private decision in the thread, conversation and Home", () => {
  const scope = { accountId: INSTANCE, instanceAliases: [INSTANCE] };
  async function fixture(channel: string, existing?: Decision) {
    const decision = existing ?? (await ask(await thread(channel), "model"));
    const publicJobs: unknown[] = [];
    await reconcileDecisionDeliveries(
      {
        publishPrompt: async () => {},
        publishOutbound: async (job) => {
          publicJobs.push(job);
        },
      },
      decision.id,
    );
    expect(JSON.stringify(publicJobs)).not.toContain(CHOICE.question);
    const posts: Array<{
      ts: string;
      threadTs?: string;
      user?: string;
      channel: string;
      blocks?: readonly Record<string, unknown>[];
    }> = [];
    const edits: unknown[] = [];
    const post = async (input: Omit<(typeof posts)[number], "ts">) => {
      const ts = "1713000100.00000" + (posts.length + 1);
      posts.push({ ...input, ts });
      return { channel: input.channel, ts, messageId: ts, raw: {} };
    };
    const client = {
      postMessage: post,
      postEphemeral: post,
      updateMessage: async (input: Parameters<SlackWebApiClient["updateMessage"]>[0]) => {
        edits.push(input);
        return { channel: input.channel, ts: input.ts, messageId: input.ts, raw: {} };
      },
    };
    return { decision, posts, edits, client };
  }
  const originText = `<slack://channel?team=T123&id=D123&thread_ts=${ROOT_TS}|Abrir thread de origem>`;
  function team(channel = "D123", teamId = "T123", metadata: Record<string, unknown> = {}) {
    dbUpsertChat({
      channel: "slack",
      instanceId: INSTANCE,
      platformChatId: channel,
      chatType: channel.includes("#") ? "thread" : channel.startsWith("D") ? "dm" : "channel",
      rawProvenance: { source: "slack.socket_mode", teamId, ...metadata },
    });
  }

  for (const kind of ["simple", "choice"] as const)
    it("links the verified thread below the private " + kind + " question, including the answered DM", async () => {
      const origin = await thread("D123");
      const decision =
        kind === "choice"
          ? await ask(origin, "choice")
          : (
              await runWithContext(caller(PARENT), () =>
                askDecision(origin, { key: "simple", ask: "Abrir?", ownerType: "human", ownerId: OWNER }),
              )
            ).decision;
      const { client, posts, edits } = await fixture("D123", decision);
      team();
      await reconcilePrivateDecisions(scope, client);
      expect(posts).toHaveLength(2);
      for (const post of posts) {
        expect(post.blocks![0]).toMatchObject({
          type: "section",
          text: { type: "plain_text", text: kind === "choice" ? CHOICE.question : "Abrir?" },
        });
        expect(post.blocks![1]).toEqual({
          type: "section",
          text: { type: "mrkdwn", text: originText, verbatim: true },
        });
        expect(post.blocks!.findIndex((b) => b.type === "actions")).toBeGreaterThan(1);
        expect(JSON.stringify(post)).not.toContain("thread_ts=" + post.ts);
      }
      expect(getDecision(decision.id)?.status).toBe("open");
      answerDecisionRecord(decision.id, "fixture");
      await reconcilePrivateDecisions(scope, client);
      expect(edits).toHaveLength(1);
      expect(JSON.stringify(edits)).toContain(originText);
      expect(JSON.stringify(edits)).not.toContain("actions");
    });

  it("uses thread provenance alone in private channel ephemerals", async () => {
    const { client, posts } = await fixture("C123");
    team("C123#" + ROOT_TS);
    await reconcilePrivateDecisions(scope, client);
    expect(posts).toHaveLength(2);
    for (const post of posts) {
      expect(post.user).toBe("UOWNERA1");
      expect(JSON.stringify(post)).toContain(originText.replace("D123", "C123"));
    }
  });

  for (const kind of ["missing", "malformed", "conflict", "account fallback", "other workspace", "withheld"] as const)
    it("omits navigation for a " + kind + " origin or question", async () => {
      const choice =
        kind === "withheld" ? { ...CHOICE, question: "Consultar https://acme.ravi.page/restrito?" } : CHOICE;
      const { client, posts } = await fixture("D123", await ask(await thread("D123"), "link", choice));
      if (kind !== "missing") team("D123", kind === "malformed" ? "T123&id=C99" : "T123");
      if (kind === "conflict") team("D123#" + ROOT_TS, "T456");
      if (kind === "account fallback") team("D123", "T123", { eventTeamId: null, payloadTeamId: null });
      if (kind === "other workspace") team("D123", "T123", { eventTeamId: "T123", payloadTeamId: "T456" });
      if (kind === "withheld") guardOrigin();
      await reconcilePrivateDecisions(scope, client);
      expect(posts).toHaveLength(2);
      expect(JSON.stringify(posts)).not.toContain("slack://");
      if (kind === "withheld") expect(JSON.stringify(posts)).not.toContain("actions");
      else expect(JSON.stringify(posts)).toContain("actions");
    });

  it("upgrades the original open DM once across competing workers and repeated migrations", async () => {
    const { client, posts, edits, decision } = await fixture("D123");
    await reconcilePrivateDecisions(scope, client);
    const dm = posts.find((post) => !post.threadTs)!;
    expect(JSON.stringify(dm)).not.toContain("slack://");
    team();
    const db = getDb();
    db.exec("ALTER TABLE decision_presentations DROP COLUMN refresh_pending");
    db.exec("ALTER TABLE decision_presentations DROP COLUMN edit_not_before");
    migrateDecisions(db);
    await Promise.all([reconcilePrivateDecisions(scope, client), reconcilePrivateDecisions(scope, client)]);
    migrateDecisions(db);
    await reconcilePrivateDecisions(scope, client);
    expect(edits).toHaveLength(1);
    expect(edits[0]).toMatchObject({ channel: "D123", ts: dm.ts });
    expect(JSON.stringify(edits)).toContain(originText);
    expect(JSON.stringify(edits)).toContain("ravi_private_decision");
    expect(posts).toHaveLength(2);
    expect(getDecision(decision.id)?.status).toBe("open");
  });

  function markForUpgrade() {
    runThreadMutation(getDb(), "UPDATE decision_presentations SET refresh_pending=1 WHERE editable=1");
  }

  for (const restricted of [true, false])
    it(
      "keeps the visible question and actions with a guarded " + (restricted ? "filtered" : "allowed") + " link",
      async () => {
        const { client, posts, edits } = await fixture("D123");
        team();
        guardOrigin();
        if (restricted) dbSetSetting("knowledge.egress.allow", JSON.stringify({ [INSTANCE]: [] }));
        await reconcilePrivateDecisions(scope, client);
        expect(posts).toHaveLength(2);
        for (const post of posts) {
          const text = JSON.stringify(post.blocks);
          expect(text).toContain(CHOICE.question);
          expect(text).toContain("actions");
          expect(text.includes(originText)).toBe(!restricted);
        }
        markForUpgrade();
        await reconcilePrivateDecisions(scope, client);
        expect(edits).toHaveLength(restricted ? 0 : 1);
        expect(posts).toHaveLength(2);
      },
    );

  type Edit = Parameters<SlackWebApiClient["updateMessage"]>[0];

  function refusedEdit(error: string) {
    return new SlackWebApiClient({
      appToken: "app",
      botToken: "bot",
      fetchImpl: (async () => Response.json({ ok: false, error })) as unknown as typeof fetch,
    });
  }

  it("forwards an edit deadline to fetch without serializing it into Slack fields", async () => {
    let seen: AbortSignal | null | undefined;
    let body = "";
    const client = new SlackWebApiClient({
      appToken: "app",
      botToken: "bot",
      fetchImpl: (async (_: unknown, init: RequestInit) => {
        seen = init.signal;
        body = String(init.body);
        return Response.json({ ok: true, channel: "D123", ts: ROOT_TS });
      }) as unknown as typeof fetch,
    });
    const signal = AbortSignal.timeout(30000);
    await client.updateMessage({ channel: "D123", ts: ROOT_TS, text: "test", signal });
    expect(seen).toBe(signal);
    expect(body).not.toContain("signal");
  });

  function editObserver(accountId = INSTANCE, instanceId = INSTANCE, failConfig = false) {
    const processor = new SlackSocketModeService({
      accountId,
      instanceId,
      appToken: "app",
      botToken: "bot",
      getRouterConfig: () => {
        if (failConfig) throw new Error("configuration temporarily unavailable");
        return {} as never;
      },
      opsHomeRefreshIntervalMs: 0,
      webClient: {} as never,
    });
    return (envelope_id: string, event: object, ack?: (id: string) => void) =>
      processor.handleEnvelope({ type: "events_api", envelope_id, payload: { event } }, ack);
  }

  for (const outcome of ["answered", "replaced"] as const)
    for (const result of ["ack", "lost", "late close ack", "after timeout", "no event"] as const)
      it("converges after a late refresh applied over a " + outcome + " receipt, " + result, async () => {
        const { client, posts, edits, decision } = await fixture("D123");
        await reconcilePrivateDecisions(scope, client);
        const dm = posts.find((p) => !p.threadTs)!;
        team();
        markForUpgrade();
        let release!: () => void;
        const hold = new Promise<void>((resolve) => {
          release = resolve;
        });
        let pending!: Edit;
        const timeout = result === "after timeout" || result === "no event";
        const slow = reconcilePrivateDecisions(scope, {
          ...client,
          updateMessage: async (input) => {
            pending = input;
            if (timeout) throw new Error("transfer outcome unknown");
            await hold;
            const ack = await client.updateMessage(input);
            if (result === "lost") throw new Error("lost acknowledgement");
            return ack;
          },
        });
        expect(pending.ts).toBe(dm.ts);
        if (timeout) await slow;
        if (outcome === "answered") answerDecisionRecord(decision.id, "private answer");
        else askDecisionRecord(decision.origin, { key: decision.key, ask: "New?", ownerType: "human", ownerId: OWNER });
        const saved = getDecision(decision.id);
        expect(saved?.status).toBe(outcome === "answered" ? "answered" : "open");
        // Advance the lease deterministically, without using a sleep or a real network.
        due();
        let confirm!: () => void;
        const holdClose = new Promise<void>((resolve) => {
          confirm = resolve;
        });
        let applied!: () => void;
        const closeApplied = new Promise<void>((resolve) => {
          applied = resolve;
        });
        const firstClose = reconcilePrivateDecisions(scope, {
          ...client,
          updateMessage: async (input) => {
            const ack = await client.updateMessage(input);
            applied();
            if (result === "late close ack") await holdClose;
            return ack;
          },
        });
        if (result !== "late close ack") await firstClose;
        else await closeApplied;
        expect(edits).toHaveLength(1);
        expect(JSON.stringify(edits[0])).not.toContain("actions");
        if (result !== "late close ack") expect(states()[0]!.state).toBe("closed");
        release();
        await slow;
        if (timeout) await client.updateMessage(pending);
        if (result === "no event") due();
        if (result === "after timeout") {
          const deliver = editObserver();
          const event = {
            type: "message",
            subtype: "message_changed",
            channel: dm.channel,
            message: { ts: dm.ts, blocks: pending.blocks },
          };
          await editObserver("other-account", INSTANCE)("wrong-account", event);
          expect(states()[0]!.state).toBe("closed");
          await editObserver(INSTANCE, "other-instance")("wrong-instance", event);
          expect(states()[0]!.state).toBe("closed");
          await deliver("wrong-address", { ...event, channel: "D999" });
          await deliver("wrong-time", { ...event, message: { ...event.message, ts: ROOT_TS } });
          expect(states()[0]!.state).toBe("closed");
          await deliver("refresh", event);
          await deliver("duplicate", event);
        }
        expect(edits).toHaveLength(2);
        expect(JSON.stringify(edits.at(-1))).toContain("actions");
        confirm();
        await firstClose;
        await reconcilePrivateDecisions(scope, client);
        expect(states()[0]!.state).toBe("closed");
        expect(edits).toHaveLength(3);
        const final = edits.at(-1);
        expect(final).toMatchObject({
          channel: dm.channel,
          ts: dm.ts,
          text: outcome === "answered" ? "Decisão respondida" : "Pergunta encerrada",
        });
        const text = JSON.stringify(final);
        expect(text).not.toContain("actions");
        expect(text).not.toContain("private answer");
        expect(text.includes(originText)).toBe(outcome === "answered");
        expect(text.includes(CHOICE.question)).toBe(outcome === "answered");
        expect(getDecision(decision.id)).toEqual(saved);
        due();
        await reconcilePrivateDecisions(scope, client);
        const expectedEdits = result === "lost" ? 4 : 3;
        expect(edits).toHaveLength(expectedEdits);
        expect(edits.at(-1)).toEqual(final);
        expect(pending.signal).toBeInstanceOf(AbortSignal);
        due();
        await reconcilePrivateDecisions(scope, client);
        expect(edits).toHaveLength(expectedEdits);
        expect(posts).toHaveLength(2);
      });

  it("retains one scoped retry in memory if the state directory cannot accept a marker", () => {
    const path = join(state!, "slack-decision-edits");
    const evidence = { id: "11111111-2222-4333-8444-555555555555", channel: "D123", ts: ROOT_TS };
    const { reservation } = reserveDecisionEdit(INSTANCE, INSTANCE, evidence)!;
    renameSync(path, path + ".offline");
    writeFileSync(path, "");
    try {
      deferDecisionEdit(reservation);
      deferDecisionEdit(reservation);
    } finally {
      unlinkSync(path);
      renameSync(path + ".offline", path);
    }
    const seen: unknown[] = [];
    const observe = (item: unknown) => {
      seen.push(item);
    };
    retryDecisionEdits(scope, () => false, observe);
    retryDecisionEdits({ ...scope, accountId: "another" }, () => true, observe);
    expect(seen).toEqual([]);
    retryDecisionEdits(scope, () => true, observe);
    retryDecisionEdits(scope, () => true, observe);
    expect(seen).toEqual([evidence]);
  });

  function pendingEdits() {
    const root = join(state!, "slack-decision-edits");
    return existsSync(root)
      ? readdirSync(root, { recursive: true }).filter((name) => String(name).endsWith("/pending"))
      : [];
  }

  it("drains a bounded batch of edit markers across aliases without dropping the rest", () => {
    const aliases = [INSTANCE, "another"];
    for (let i = 0; i < 25; i++)
      deferDecisionEdit(
        reserveDecisionEdit(INSTANCE, aliases[i % 2]!, {
          id: "11111111-2222-4333-8444-555555555555",
          channel: "D123",
          ts: "1713000105." + String(100 + i),
        })!.reservation,
      );
    const seen = new Set<string>();
    const tick = () =>
      retryDecisionEdits(
        { ...scope, instanceAliases: aliases },
        () => true,
        ({ ts }) => {
          seen.add(ts);
        },
      );
    tick();
    expect(seen.size).toBe(20);
    expect(pendingEdits()).toHaveLength(5);
    tick();
    expect(seen.size).toBe(25);
    expect(pendingEdits()).toHaveLength(0);
  });

  async function interruptedUpgrade() {
    const f = await fixture("D123");
    await reconcilePrivateDecisions(scope, f.client);
    const dm = f.posts.find((post) => !post.threadTs)!;
    team();
    markForUpgrade();
    let upgrade!: Edit;
    await reconcilePrivateDecisions(scope, {
      ...f.client,
      updateMessage: async (input) => {
        upgrade = input;
        throw new Error("unknown outcome");
      },
    });
    expect(upgrade).toMatchObject({ channel: dm.channel, ts: dm.ts });
    answerDecisionRecord(f.decision.id, "private answer");
    const event = {
      type: "message",
      subtype: "message_changed",
      channel: dm.channel,
      message: { ts: dm.ts, blocks: upgrade.blocks },
    };
    return { ...f, dm, event };
  }

  for (const source of ["T123", "T456"] as const)
    it("compares declared source to the verified root despite an account fallback, " + source, async () => {
      const { client, posts } = await fixture("D123");
      team();
      team("D123#" + ROOT_TS, INSTANCE, {
        eventTeamId: null,
        payloadTeamId: null,
        sourceTeamId: source,
        originTeamId: source,
      });
      await reconcilePrivateDecisions(scope, client);
      expect(posts).toHaveLength(2);
      for (const post of posts) expect(JSON.stringify(post).includes(originText)).toBe(source === "T123");
    });

  it("releases the reserved slot after a definite upgrade refusal", async () => {
    const { client, decision, edits } = await fixture("D123");
    await reconcilePrivateDecisions(scope, client);
    team();
    markForUpgrade();
    let calls = 0;
    await reconcilePrivateDecisions(scope, {
      ...client,
      updateMessage: async () => {
        calls++;
        throw new SlackApiError("chat.update", "invalid_blocks");
      },
    });
    expect(calls).toBe(1);
    const root = join(state!, "slack-decision-edits");
    expect(readdirSync(root).flatMap((d) => readdirSync(join(root, d)))).toEqual([]);
    answerDecisionRecord(decision.id, "private answer");
    await reconcilePrivateDecisions(scope, client);
    expect(edits).toHaveLength(1);
    expect(JSON.stringify(edits)).not.toContain("actions");
  });

  for (const result of ["internal_error", "fatal_error", "settlement failure"] as const)
    for (const exhaust of [false, true])
      it("applies the upgrade before the reply, " + result + ", exhausted=" + exhaust, async () => {
        const { client, decision, edits, posts } = await fixture("D123");
        await reconcilePrivateDecisions(scope, client);
        const dm = posts.find((post) => !post.threadTs)!;
        team();
        markForUpgrade();
        let signalStarted!: () => void;
        const started = new Promise<void>((resolve) => {
          signalStarted = resolve;
        });
        let release!: () => void;
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        const order: string[] = [];
        const api = new SlackWebApiClient({
          appToken: "app",
          botToken: "bot",
          fetchImpl: (async (_url: unknown, init: RequestInit) => {
            const form = new URLSearchParams(String(init.body));
            signalStarted();
            await held;
            await client.updateMessage({
              channel: form.get("channel")!,
              ts: form.get("ts")!,
              text: form.get("text")!,
              blocks: JSON.parse(form.get("blocks")!),
            });
            order.push("applied");
            const reply =
              result === "settlement failure"
                ? { ok: true, channel: dm.channel, ts: dm.ts }
                : { ok: false, error: result };
            order.push("reply");
            return Response.json(reply);
          }) as unknown as typeof fetch,
        });
        const request = reconcilePrivateDecisions(scope, {
          ...client,
          updateMessage: (input) => api.updateMessage(input),
        });
        const tick = async (target = client) => {
          due();
          await reconcilePrivateDecisions(scope, target);
        };
        const ledger = () =>
          getDb()
            .query("SELECT state,refresh_pending,edit_attempts FROM decision_presentations WHERE editable=1")
            .get();
        const exhaustClosures = async (phase: number) => {
          let attempts = 0;
          const failing = {
            ...client,
            updateMessage: async () => {
              attempts++;
              throw new Error("temporary");
            },
          };
          for (let i = 0; i < 6; i++) await tick(failing);
          expect(attempts).toBe(5);
          expect(ledger()).toMatchObject({ state: "failed", refresh_pending: phase, edit_attempts: 5 });
        };
        try {
          await Promise.race([started, request]);
          answerDecisionRecord(decision.id, "private answer");
          const saved = getDecision(decision.id);
          const deliveries = decisionDeliveries(decision.id);
          await tick();
          const priorCloses = exhaust && result === "settlement failure" ? 1 : 2;
          if (priorCloses === 1) await exhaustClosures(4);
          else {
            await tick();
            expect(ledger()).toMatchObject({ state: "closed", refresh_pending: 4 });
          }
          expect(edits).toHaveLength(priorCloses);
          if (result === "settlement failure")
            getDb().exec(`CREATE TEMP TRIGGER fail_late_settlement BEFORE UPDATE OF refresh_pending ON decision_presentations
              WHEN OLD.refresh_pending=4 AND NEW.refresh_pending=0 BEGIN SELECT RAISE(ABORT,'failed settlement'); END`);
          release();
          await request;
          expect(order).toEqual(["applied", "reply"]);
          expect(edits).toHaveLength(priorCloses + 1);
          const applied = edits[priorCloses] as Edit;
          expect(applied).toMatchObject({ channel: dm.channel, ts: dm.ts });
          expect(JSON.stringify(applied)).toContain("actions");
          expect(JSON.stringify(applied)).toContain(originText);
          const event = {
            type: "message",
            subtype: "message_changed",
            channel: dm.channel,
            message: { ts: dm.ts, blocks: applied.blocks },
          };
          const deliver = editObserver();
          const acks: string[] = [];
          guardOrigin();
          dbSetSetting("knowledge.egress.allow", JSON.stringify({ [INSTANCE]: [] }));
          if (result === "settlement failure") {
            expect(pendingEdits()).toHaveLength(1);
            await tick();
            expect(pendingEdits()).toHaveLength(1);
            getDb().exec("DROP TRIGGER fail_late_settlement");
          }
          if (exhaust && result !== "settlement failure") await exhaustClosures(3);
          if (result !== "settlement failure" || exhaust)
            await deliver("confirmed", event, (id) => {
              acks.push(id);
            });
          await tick();
          expect(edits).toHaveLength(priorCloses + 2);
          expect(acks).toEqual(result === "settlement failure" && !exhaust ? [] : ["confirmed"]);
          await deliver("duplicate", event);
          await tick();
          await tick();
          expect(pendingEdits()).toHaveLength(0);
          expect(edits).toHaveLength(priorCloses + 2);
          expect(edits[priorCloses + 1]).toMatchObject({ channel: dm.channel, ts: dm.ts, text: "Decisão respondida" });
          expect(JSON.stringify(edits[priorCloses + 1])).not.toContain("actions");
          expect(JSON.stringify(edits[priorCloses + 1])).not.toContain("slack://");
          expect(ledger()).toMatchObject({ state: "closed", refresh_pending: 0 });
          expect(getDecision(decision.id)).toEqual(saved);
          expect(decisionDeliveries(decision.id)).toEqual(deliveries);
          expect(posts).toHaveLength(2);
        } finally {
          release();
          await request;
          getDb().exec("DROP TRIGGER IF EXISTS fail_late_settlement");
        }
      });

  it("recovers a confirmed upgrade after five close errors while the settlement write keeps failing", async () => {
    const { client, decision, edits, posts } = await fixture("D123");
    await reconcilePrivateDecisions(scope, client);
    team();
    markForUpgrade();
    getDb().exec(`CREATE TEMP TRIGGER fail_confirmed BEFORE UPDATE OF refresh_pending ON decision_presentations
      WHEN OLD.refresh_pending=2 AND NEW.refresh_pending=0 BEGIN SELECT RAISE(ABORT,'confirmation write'); END`);
    let attempts = 0;
    try {
      await reconcilePrivateDecisions(scope, client);
      expect(edits).toHaveLength(1);
      answerDecisionRecord(decision.id, "private answer");
      const down = {
        ...client,
        updateMessage: async () => {
          attempts++;
          throw new Error("temporary");
        },
      };
      for (let i = 0; i < 6; i++) {
        due();
        await reconcilePrivateDecisions(scope, down);
      }
      expect(attempts).toBe(5);
      expect(
        getDb().query("SELECT state,refresh_pending,edit_attempts FROM decision_presentations WHERE editable=1").get(),
      ).toMatchObject({ state: "failed", refresh_pending: 2, edit_attempts: 5 });
      expect(pendingEdits()).toHaveLength(1);
    } finally {
      getDb().exec("DROP TRIGGER IF EXISTS fail_confirmed");
    }
    await reconcilePrivateDecisions(scope, client);
    const applied = edits[0] as Edit;
    await editObserver()("late", {
      type: "message",
      subtype: "message_changed",
      channel: applied.channel,
      message: { ts: applied.ts, blocks: applied.blocks },
    });
    due();
    await reconcilePrivateDecisions(scope, client);
    expect(edits).toHaveLength(2);
    expect(edits[1]).toMatchObject({ channel: applied.channel, ts: applied.ts, text: "Decisão respondida" });
    expect(JSON.stringify(edits[1])).not.toContain("actions");
    expect(posts).toHaveLength(2);
    expect(pendingEdits()).toHaveLength(0);
  });

  for (const fault of [false, true])
    it("recovers the last slot on proven pre-send failure, failed settlement=" + fault, async () => {
      const { client, decision, edits, posts } = await fixture("D123");
      await reconcilePrivateDecisions(scope, client);
      team();
      markForUpgrade();
      const e = { id: "11111111-2222-4333-8444-555555555555", channel: "D123", ts: ROOT_TS };
      const slots = Array.from(
        { length: 199 },
        (_, i) => reserveDecisionEdit(INSTANCE, INSTANCE, { ...e, ts: "1713000105." + String(100 + i) })!,
      );
      let calls = 0;
      const api = new SlackWebApiClient({
        appToken: "app",
        botToken: "bot",
        fetchImpl: (async () => {
          calls++;
          throw Object.assign(new Error("fixture offline"), { code: "ECONNREFUSED" });
        }) as unknown as typeof fetch,
      });
      if (fault)
        getDb().exec(`CREATE TEMP TRIGGER fail_unsent_settlement BEFORE UPDATE OF refresh_pending ON decision_presentations
          WHEN OLD.refresh_pending=2 BEGIN SELECT RAISE(ABORT,'failed settlement'); END`);
      try {
        await reconcilePrivateDecisions(scope, { ...client, updateMessage: (input) => api.updateMessage(input) });
      } finally {
        getDb().exec("DROP TRIGGER IF EXISTS fail_unsent_settlement");
      }
      expect(calls).toBe(1);
      expect(reserveDecisionEdit(INSTANCE, INSTANCE, e)?.reservation.slot).toBe("199");
      expect(reserveDecisionEdit(INSTANCE, INSTANCE, e)).toBeUndefined();
      expect(issuedDecisionEdit(INSTANCE, INSTANCE, slots[0]!.blockId, "D123", "1713000105.100")).toBeDefined();
      await reconcilePrivateDecisions(scope, client);
      expect(edits).toHaveLength(0);
      answerDecisionRecord(decision.id, "private answer");
      due();
      await reconcilePrivateDecisions(scope, client);
      expect(edits).toHaveLength(1);
      expect(JSON.stringify(edits)).not.toContain("actions");
      expect(posts).toHaveLength(2);
    }, 15000);

  for (const reason of [
    "edit_window_closed",
    "cant_update_message",
    "channel_not_found",
    "is_archived",
    "message_not_found",
    "invalid_blocks",
    "success",
  ] as const)
    it("B4 counts every update across upgrade, retry and closure, " + reason, async () => {
      const sample = await fixture("D123");
      const { client, decision, posts, edits } = sample;
      await reconcilePrivateDecisions(scope, client);
      const dm = posts.find((p) => !p.threadTs)!;
      team();
      markForUpgrade();
      const calls: Edit[] = [];
      const transport = {
        ...client,
        updateMessage: async (input: Edit) => {
          calls.push(input);
          if (calls.length === 1 && reason !== "success") return refusedEdit(reason).updateMessage(input);
          return client.updateMessage(input);
        },
      };
      const retry = async () => {
        due();
        await reconcilePrivateDecisions(scope, transport);
      };
      await retry();
      expect(calls).toHaveLength(1);
      expect(JSON.stringify(calls[0])).toContain(originText);
      const event = {
        type: "message",
        subtype: "message_changed",
        channel: dm.channel,
        message: { ts: dm.ts, blocks: calls[0]!.blocks },
      };
      const deliver = editObserver();
      await deliver("replay-open", event);
      await retry();
      expect(calls).toHaveLength(1);
      expect(getDecision(decision.id)?.status).toBe("open");
      const open = openPresentation(sample);
      if (reason === "message_not_found") {
        expect(await open("origin")).toBeUndefined();
        answerDecisionRecord(decision.id, "private answer");
      } else {
        expect(await open("origin", "UOTHER01")).toBeUndefined();
        await submitChoice(sample, "origin");
        expect(getDecision(decision.id)?.answer).toBe("Sonnet");
      }
      const saved = getDecision(decision.id);
      const deliveries = decisionDeliveries(decision.id);
      const normal = reason === "success" || reason === "invalid_blocks";
      await retry();
      expect(calls).toHaveLength(normal ? 2 : 1);
      for (let i = 0; i < 3; i++) {
        await deliver("replay-closed-" + i, event);
        await retry();
      }
      expect(calls).toHaveLength(normal ? 2 : 1);
      for (const input of calls) expect(input).toMatchObject({ channel: dm.channel, ts: dm.ts });
      if (normal) {
        expect(calls[1]).toMatchObject({ text: "Decisão respondida" });
        expect(JSON.stringify(calls[1])).not.toContain("actions");
        expect(JSON.stringify(calls[1])).toContain(originText);
      } else expect(edits).toHaveLength(0);
      expect(states()[0]!.state).toBe(normal || reason === "message_not_found" ? "closed" : "failed");
      expect((await open("origin"))?.callback_id).toBeUndefined();
      expect(posts).toHaveLength(2);
      expect(getDecision(decision.id)).toEqual(saved);
      expect(decisionDeliveries(decision.id)).toEqual(deliveries);
    });

  it("B4 keeps an earlier close when the open upgrade returns a late edit_window_closed", async () => {
    const { client, decision, edits, posts } = await fixture("D123");
    await reconcilePrivateDecisions(scope, client);
    team();
    markForUpgrade();
    const calls: Edit[] = [];
    const transport = {
      ...client,
      updateMessage: async (input: Edit) => {
        calls.push(input);
        if (calls.length > 1) return client.updateMessage(input);
        answerDecisionRecord(decision.id, "private answer");
        due();
        await reconcilePrivateDecisions(scope, transport);
        return refusedEdit("edit_window_closed").updateMessage(input);
      },
    };
    await reconcilePrivateDecisions(scope, transport);
    expect(states()[0]!.state).toBe("closed");
    for (let i = 0; i < 3; i++) {
      due();
      await reconcilePrivateDecisions(scope, transport);
    }
    expect(calls).toHaveLength(2);
    expect(edits).toHaveLength(1);
    expect(JSON.stringify(edits)).not.toContain("actions");
    expect(states()[0]!.state).toBe("closed");
    expect(posts).toHaveLength(2);
  });

  it("N8 retires the verified disk generation despite a different process cache", () => {
    const evidence = { id: "11111111-2222-4333-8444-555555555555", channel: "D123", ts: ROOT_TS };
    const disk = reserveDecisionEdit(INSTANCE, INSTANCE, evidence)!;
    const { dir, slot } = disk.reservation;
    const parent = join(dir, slot);
    renameSync(parent, parent + ".saved");
    const cached = reserveDecisionEdit(INSTANCE, INSTANCE, { ...evidence, ts: "1713000105.123" })!;
    expect(cached.reservation.slot).toBe(slot);
    renameSync(parent, parent + ".cached");
    renameSync(parent + ".saved", parent);
    const verified = issuedDecisionEdit(INSTANCE, INSTANCE, disk.blockId, evidence.channel, evidence.ts)!;
    expect(verified.name).toBe(disk.reservation.name);
    deferDecisionEdit(verified);
    const seen: string[] = [];
    const tick = () =>
      retryDecisionEdits(
        scope,
        () => true,
        ({ ts }) => {
          seen.push(ts);
        },
      );
    tick();
    tick();
    expect(seen).toEqual([ROOT_TS]);
    expect(existsSync(parent)).toBe(false);
    renameSync(parent + ".cached", parent);
    releaseDecisionEdit(verified);
    expect(issuedDecisionEdit(INSTANCE, INSTANCE, cached.blockId, evidence.channel, "1713000105.123")).toBeDefined();
    deferDecisionEdit(cached.reservation);
    tick();
    tick();
    expect(seen).toEqual([ROOT_TS, "1713000105.123"]);
    expect(existsSync(parent)).toBe(false);
  });

  it("reclaims an empty slot without touching a live verifier", () => {
    const e = { id: "11111111-2222-4333-8444-555555555555", channel: "D123", ts: ROOT_TS };
    const { reservation, blockId } = reserveDecisionEdit(INSTANCE, INSTANCE, e)!;
    const empty = join(reservation.dir, "199");
    mkdirSync(empty);
    let observations = 0;
    retryDecisionEdits(
      scope,
      () => true,
      () => {
        observations++;
      },
    );
    expect(observations).toBe(0);
    expect(existsSync(empty)).toBe(false);
    expect(issuedDecisionEdit(INSTANCE, INSTANCE, blockId, e.channel, e.ts)).toBeDefined();
  });

  it("releases a definite rejection even if local settlement throws", async () => {
    const { client } = await fixture("D123");
    await reconcilePrivateDecisions(scope, client);
    team();
    markForUpgrade();
    let calls = 0;
    getDb().exec(`CREATE TEMP TRIGGER fail_settlement BEFORE UPDATE OF refresh_pending ON decision_presentations
      WHEN OLD.refresh_pending=2 AND NEW.refresh_pending=0 BEGIN SELECT RAISE(ABORT,'failed settlement'); END`);
    try {
      await reconcilePrivateDecisions(scope, {
        ...client,
        updateMessage: async (input) => {
          calls++;
          return refusedEdit("invalid_blocks").updateMessage(input);
        },
      });
      expect(calls).toBe(1);
      const root = join(state!, "slack-decision-edits");
      expect(readdirSync(root).flatMap((d) => readdirSync(join(root, d)))).toEqual([]);
    } finally {
      getDb().exec("DROP TRIGGER fail_settlement");
    }
  });

  it("retries only slot cleanup after the pending marker is removed", () => {
    const e = { id: "11111111-2222-4333-8444-555555555555", channel: "D123", ts: ROOT_TS };
    const { reservation: r, blockId: previous } = reserveDecisionEdit(INSTANCE, INSTANCE, e)!;
    deferDecisionEdit(r);
    const blocked = join(r.dir, r.slot, r.name, "fixture");
    writeFileSync(blocked, "");
    const seen: string[] = [];
    const tick = () =>
      retryDecisionEdits(
        scope,
        () => true,
        ({ ts }) => {
          seen.push(ts);
        },
      );
    tick();
    expect(pendingEdits()).toHaveLength(0);
    expect(existsSync(blocked)).toBe(true);
    unlinkSync(blocked);
    tick();
    expect(seen).toEqual([ROOT_TS]);
    expect(existsSync(join(r.dir, r.slot))).toBe(false);
    const next = reserveDecisionEdit(INSTANCE, INSTANCE, e)!;
    expect(next.reservation.slot).toBe(r.slot);
    expect(issuedDecisionEdit(INSTANCE, INSTANCE, previous, e.channel, e.ts)).toBeUndefined();
    tick();
    expect(issuedDecisionEdit(INSTANCE, INSTANCE, next.blockId, e.channel, e.ts)).toBeDefined();
  });

  it("N8 authenticates issuance before storage on a cold connection even when lookup fails", async () => {
    const { event, client, edits, dm } = await interruptedUpgrade();
    await reconcilePrivateDecisions(scope, client);
    due();
    await reconcilePrivateDecisions(scope, client);
    const deliver = editObserver(INSTANCE, INSTANCE, true);
    const acks: string[] = [];
    const ack = (id: string) => {
      acks.push(id);
    };
    const marker = String((event.message.blocks![1] as { block_id: string }).block_id);
    const id = marker.slice("ravi_decision_refresh_".length).split("_")[0]!;
    const root = join(state!, "slack-decision-edits");
    const before = readdirSync(root, { recursive: true }).sort();
    const signature = marker.split("_").at(-1)!;
    expect(signature).toMatch(/^[a-f0-9]{128}$/);
    expect(marker.length).toBeLessThanOrEqual(255);
    expect(before.join("/")).not.toContain(signature);
    for (const [key, block_id] of [
      ["unsigned", "ravi_decision_refresh_" + id],
      ["unknown", marker.slice(0, -1) + (marker.endsWith("0") ? "1" : "0")],
    ] as const)
      await deliver(key, { ...event, message: { ts: dm.ts, blocks: [{}, { block_id }] } }, ack);
    await deliver("time", { ...event, message: { ...event.message, ts: ROOT_TS } }, ack);
    await deliver("channel", { ...event, channel: "D999" }, ack);
    await editObserver("different", INSTANCE, true)("account", event, ack);
    await editObserver(INSTANCE, "different", true)("instance", event, ack);
    expect(acks).toEqual(["unsigned", "unknown", "time", "channel", "account", "instance"]);
    expect(readdirSync(root, { recursive: true }).sort()).toEqual(before);
    expect(pendingEdits()).toHaveLength(0);
    await deliver("genuine", event, ack);
    await deliver("duplicate", event, ack);
    expect(acks.slice(6)).toEqual(["genuine", "duplicate"]);
    expect(pendingEdits()).toHaveLength(1);
    await reconcilePrivateDecisions(scope, client);
    await deliver("replay", event, ack);
    await reconcilePrivateDecisions(scope, client);
    expect(pendingEdits()).toHaveLength(0);
    expect(edits).toHaveLength(3);
    expect(edits.at(-1)).toMatchObject({ channel: dm.channel, ts: dm.ts });
  });

  it("N8 keeps the single issued edit in memory across simultaneous configuration and disk failure", async () => {
    const { event, client, edits, dm } = await interruptedUpgrade();
    await reconcilePrivateDecisions(scope, client);
    due();
    await reconcilePrivateDecisions(scope, client);
    const path = join(state!, "slack-decision-edits");
    const deliver = editObserver(INSTANCE, INSTANCE, true);
    const acks: string[] = [];
    const ack = (id: string) => {
      acks.push(id);
    };
    renameSync(path, path + ".offline");
    writeFileSync(path, "");
    try {
      await deliver("wrong", { ...event, message: { ...event.message, ts: ROOT_TS } }, ack);
      await deliver("issued", event, ack);
      expect(acks).toEqual(["wrong", "issued"]);
    } finally {
      unlinkSync(path);
      renameSync(path + ".offline", path);
    }
    expect(pendingEdits()).toHaveLength(0);
    await reconcilePrivateDecisions(scope, client);
    await reconcilePrivateDecisions(scope, client);
    expect(edits).toHaveLength(3);
    expect(edits.at(-1)).toMatchObject({ channel: dm.channel, ts: dm.ts });
    expect(JSON.stringify(edits)).not.toContain("actions");
  });

  it("N8 reserves capacity before updating and preserves the last genuine confirmation at saturation", async () => {
    const { event, client, edits, dm, posts, decision } = await interruptedUpgrade();
    await reconcilePrivateDecisions(scope, client);
    due();
    await reconcilePrivateDecisions(scope, client);
    const saved = getDecision(decision.id);
    const other = { id: "11111111-2222-4333-8444-555555555555", channel: "D123", ts: ROOT_TS };
    for (let i = 1; i < 200; i++) {
      const reserved = reserveDecisionEdit(INSTANCE, INSTANCE, { ...other, ts: "1713000105." + String(100 + i) })!;
      deferDecisionEdit(reserved.reservation);
    }
    expect(pendingEdits()).toHaveLength(199);
    expect(reserveDecisionEdit(INSTANCE, INSTANCE, other)).toBeUndefined();
    expect(reserveDecisionEdit("other", INSTANCE, other)).toBeDefined();
    const acks: string[] = [];
    await editObserver(INSTANCE, INSTANCE, true)("last", event, (id) => {
      acks.push(id);
    });
    expect(acks).toEqual(["last"]);
    expect(pendingEdits()).toHaveLength(200);
    expect(reserveDecisionEdit(INSTANCE, INSTANCE, other)).toBeUndefined();
    for (let i = 0; i < 11; i++) await reconcilePrivateDecisions(scope, client);
    expect(edits).toHaveLength(3);
    expect(edits.at(-1)).toMatchObject({ channel: dm.channel, ts: dm.ts });
    expect(getDecision(decision.id)).toEqual(saved);
    expect(posts).toHaveLength(2);
    expect(pendingEdits()).toHaveLength(0);
    const reused = reserveDecisionEdit(INSTANCE, INSTANCE, other)!;
    expect(reused).toBeDefined();
    const old = String((event.message.blocks![1] as { block_id: string }).block_id);
    expect(issuedDecisionEdit(INSTANCE, INSTANCE, old, dm.channel, dm.ts)).toBeUndefined();
    expect(issuedDecisionEdit(INSTANCE, INSTANCE, reused.blockId, other.channel, other.ts)).toBeDefined();
  }, 15000);

  it("N8 limits memory retention and skips only the optional upgrade when full", async () => {
    const { client, posts, edits, decision } = await fixture("D123");
    await reconcilePrivateDecisions(scope, client);
    team();
    markForUpgrade();
    const slots = Array.from(
      { length: 200 },
      (_, i) =>
        reserveDecisionEdit(INSTANCE, INSTANCE, {
          id: "11111111-2222-4333-8444-555555555555",
          channel: "D123",
          ts: "1713000105." + String(100 + i),
        })!.reservation,
    );
    await reconcilePrivateDecisions(scope, client);
    expect(edits).toHaveLength(0);
    const path = join(state!, "slack-decision-edits");
    renameSync(path, path + ".offline");
    writeFileSync(path, "");
    try {
      for (const slot of slots) {
        deferDecisionEdit(slot);
        deferDecisionEdit(slot);
      }
    } finally {
      unlinkSync(path);
      renameSync(path + ".offline", path);
    }
    expect(pendingEdits()).toHaveLength(0);
    const seen: string[] = [];
    for (let i = 0; i < 11; i++)
      retryDecisionEdits(
        scope,
        () => true,
        ({ ts }) => {
          seen.push(ts);
        },
      );
    expect(seen).toHaveLength(200);
    expect(new Set(seen).size).toBe(200);
    answerDecisionRecord(decision.id, "private answer");
    await reconcilePrivateDecisions(scope, client);
    expect(edits).toHaveLength(1);
    expect(JSON.stringify(edits)).not.toContain("actions");
    expect(posts).toHaveLength(2);
  }, 15000);

  for (const variant of ["matching", "source", "origin", "both"] as const)
    it("B2 validates inbound origin on the repaired receipt, " + variant, async () => {
      const { client, edits, event, dm } = await interruptedUpgrade();
      await reconcilePrivateDecisions(scope, client);
      const socket = new SlackSocketModeService({
        accountId: INSTANCE,
        instanceId: INSTANCE,
        appToken: "app",
        botToken: "bot",
        getRouterConfig: () => ({}) as never,
        opsHomeRefreshIntervalMs: 0,
        webClient: { authTest: async () => ({ ok: false }) } as never,
      });
      const message = await socket["normalizeEnvelope"]({
        type: "events_api",
        envelope_id: "source",
        payload: {
          team_id: "T123",
          event: {
            type: "message",
            channel: "D123",
            channel_type: "im",
            user: "UOWNERA1",
            user_team: "TUSER",
            team: "T123",
            source_team: variant === "matching" ? "T123" : "T456",
            ts: ROOT_TS,
            text: "source",
          },
        },
      });
      expect(message).toMatchObject({
        teamId: "T123",
        eventTeamId: "T123",
        payloadTeamId: "T123",
        userTeamId: "TUSER",
        sourceTeamId: variant === "matching" ? "T123" : "T456",
        originTeamId: variant === "matching" ? "T123" : "T456",
      });
      team("D123", "T123", {
        eventTeamId: message!.eventTeamId,
        payloadTeamId: message!.payloadTeamId,
        userTeamId: message!.userTeamId,
        sourceTeamId: variant === "origin" ? null : message!.sourceTeamId,
        originTeamId: variant === "source" ? null : message!.originTeamId,
      });
      await editObserver()("evidence", event);
      await reconcilePrivateDecisions(scope, client);
      expect(edits).toHaveLength(2);
      expect(edits[1]).toMatchObject({ channel: dm.channel, ts: dm.ts });
      const text = JSON.stringify(edits[1]);
      expect(text).toContain(CHOICE.question);
      expect(text).not.toContain("actions");
      expect(text).not.toContain("private answer");
      expect(text.includes("slack://")).toBe(variant === "matching");
      if (variant === "matching") expect(text).toContain(originText);
    });

  for (const path of ["direct", "deferred", "upgrade", "in-flight close"] as const)
    it("B3 holds the entire Retry-After across " + path, async () => {
      const f = path === "upgrade" ? { ...(await fixture("D123")), event: null } : await interruptedUpgrade();
      const { client, decision, posts, edits } = f;
      if (path === "upgrade") {
        await reconcilePrivateDecisions(scope, client);
        team();
        markForUpgrade();
      }
      const dm = posts.find((p) => !p.threadTs)!;
      const start = Date.now();
      const clock = spyOn(Date, "now").mockReturnValue(start);
      const calls: Edit[] = [];
      try {
        await reconcilePrivateDecisions(scope, {
          ...client,
          updateMessage: async (input) => {
            calls.push(input);
            if (path === "in-flight close" && f.event) await editObserver()("during", f.event);
            if (path === "upgrade") answerDecisionRecord(decision.id, "private answer");
            throw new SlackApiError("chat.update", "ratelimited", "HTTP 429", 180000);
          },
        });
        expect(calls).toHaveLength(1);
        expect(calls[0]).toMatchObject({ channel: dm.channel, ts: dm.ts });
        expect(getDecision(decision.id)?.status).toBe("answered");
        if (f.event && path !== "in-flight close") {
          await editObserver(INSTANCE, INSTANCE, path === "deferred")("one", f.event);
          expect(pendingEdits()).toHaveLength(path === "deferred" ? 1 : 0);
        }
        clock.mockReturnValue(start + 179999);
        await reconcilePrivateDecisions(scope, client);
        expect(pendingEdits()).toHaveLength(0);
        expect(edits).toHaveLength(0);
        clock.mockReturnValue(start + 180000);
        await reconcilePrivateDecisions(scope, client);
        expect(edits).toHaveLength(1);
        expect(edits[0]).toMatchObject({ channel: dm.channel, ts: dm.ts, text: "Decisão respondida" });
        expect(JSON.stringify(edits)).not.toContain("actions");
        expect(posts).toHaveLength(2);
      } finally {
        clock.mockRestore();
      }
    });

  for (const result of ["recover", "exhaust again", "permanent", "edit_window_closed"] as const)
    it("B4 limits a confirmed repair after the fifth error, " + result, async () => {
      const { client, dm, event, posts, edits, decision } = await interruptedUpgrade();
      const saved = getDecision(decision.id);
      const destinations: string[] = [];
      const deliveries = decisionDeliveries(decision.id);
      const failing = {
        ...client,
        updateMessage: async (input: Edit) => {
          destinations.push(input.channel + "#" + input.ts);
          if (result === "edit_window_closed" && destinations.length === 5)
            return refusedEdit(result).updateMessage(input);
          if (result === "permanent" && destinations.length === 5)
            throw new SlackApiError("chat.update", "cant_update_message");
          throw new Error("temporary");
        },
      };
      for (let i = 0; i < 4; i++) {
        due();
        await reconcilePrivateDecisions(scope, failing);
      }
      due();
      await reconcilePrivateDecisions(scope, client);
      expect(edits).toHaveLength(1);
      due();
      await reconcilePrivateDecisions(scope, failing);
      expect(states()[0]!.state).toBe("failed");
      expect(destinations).toHaveLength(5);
      const deliver = editObserver(INSTANCE, INSTANCE, true);
      await deliver("late", event);
      expect(pendingEdits()).toHaveLength(1);
      for (let i = 0; i < 7; i++) {
        due();
        await reconcilePrivateDecisions(scope, result === "exhaust again" ? failing : client);
        await editObserver()("repeat-" + i, event);
      }
      expect(pendingEdits()).toHaveLength(0);
      expect(destinations).toEqual(Array(result === "exhaust again" ? 10 : 5).fill(dm.channel + "#" + dm.ts));
      expect(decisionDeliveries(decision.id)).toEqual(deliveries);
      expect(edits).toHaveLength(result === "recover" ? 2 : 1);
      expect(states()[0]!.state).toBe(result === "recover" ? "closed" : "failed");
      expect(edits.at(-1)).toMatchObject({ channel: dm.channel, ts: dm.ts });
      expect(JSON.stringify(edits)).not.toContain("actions");
      expect(posts).toHaveLength(2);
      expect(getDecision(decision.id)).toEqual(saved);
    });

  for (const outcome of [
    "ratelimited",
    "message_not_found",
    "cant_update_message",
    "edit_window_closed",
    "invalid_blocks",
  ] as const)
    it("preserves late close result across a newer claim, " + outcome, async () => {
      const { event, client, edits, dm, decision, posts } = await interruptedUpgrade();
      const start = Date.now();
      const clock = spyOn(Date, "now").mockReturnValue(start);
      const saved = getDecision(decision.id);
      const previous = decisionDeliveries(decision.id);
      const attempts: Edit[] = [];
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let signalStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        signalStarted = resolve;
      });
      const first = reconcilePrivateDecisions(scope, {
        ...client,
        updateMessage: async (input) => {
          attempts.push(input);
          signalStarted();
          await held;
          if (outcome === "edit_window_closed") return refusedEdit(outcome).updateMessage(input);
          throw new SlackApiError("chat.update", outcome, "late close", outcome === "ratelimited" ? 180000 : undefined);
        },
      });
      try {
        await Promise.race([started, first]);
        expect(attempts).toHaveLength(1);
        const deliver = editObserver();
        await deliver("cross", event);
        const ledger = () =>
          getDb()
            .query("SELECT state,refresh_pending,edit_attempts FROM decision_presentations WHERE editable=1")
            .get();
        expect(ledger()).toMatchObject({ state: "sent", refresh_pending: 0, edit_attempts: 0 });
        if (outcome !== "message_not_found") {
          await reconcilePrivateDecisions(scope, {
            ...client,
            updateMessage: async (input) => {
              attempts.push(input);
              throw new Error("temporary");
            },
          });
          expect(ledger()).toMatchObject({ state: "sent", edit_attempts: 1 });
        }
        release();
        await first;
        await deliver("repeat", event);
        const retry = outcome === "invalid_blocks" || outcome === "ratelimited";
        const deadline = outcome === "invalid_blocks" ? 60000 : 180000;
        clock.mockReturnValue(start + deadline - 1);
        await reconcilePrivateDecisions(scope, client);
        expect(edits).toHaveLength(0);
        if (retry) expect(ledger()).toMatchObject({ state: "sent", edit_attempts: 1 });
        clock.mockReturnValue(start + deadline);
        await reconcilePrivateDecisions(scope, client);
        expect(edits).toHaveLength(retry ? 1 : 0);
        clock.mockReturnValue(start + 3600000);
        await reconcilePrivateDecisions(scope, client);
        expect(edits).toHaveLength(retry ? 1 : 0);
        expect(ledger()).toMatchObject({
          state: outcome === "cant_update_message" || outcome === "edit_window_closed" ? "failed" : "closed",
          refresh_pending: 0,
        });
        for (const edit of [...edits, ...attempts]) expect(edit).toMatchObject({ channel: dm.channel, ts: dm.ts });
        expect(posts).toHaveLength(2);
        expect(getDecision(decision.id)).toEqual(saved);
        expect(decisionDeliveries(decision.id)).toEqual(previous);
      } finally {
        release();
        await first;
        clock.mockRestore();
      }
    });

  for (const outcome of ["ratelimited", "cant_update_message", "edit_window_closed"] as const)
    it("N1 consumes evidence during the fifth safety edit, " + outcome, async () => {
      const { client, dm, event, posts, edits, decision } = await interruptedUpgrade();
      const saved = getDecision(decision.id);
      const deliveries = decisionDeliveries(decision.id);
      const ledger = () =>
        getDb()
          .query(
            "SELECT state,refresh_pending,edit_attempts,edit_not_before FROM decision_presentations WHERE editable=1",
          )
          .get();
      await reconcilePrivateDecisions(scope, client);
      expect(ledger()).toMatchObject({ state: "closed", refresh_pending: 3, edit_attempts: 0 });
      expect(edits).toHaveLength(1);
      const attempts: Edit[] = [];
      const acks: string[] = [];
      const deliver = editObserver();
      const failing = {
        ...client,
        updateMessage: async (input: Edit) => {
          attempts.push(input);
          if (attempts.length < 5) throw new Error("temporary");
          await deliver("during-fifth", event, (id) => {
            acks.push(id);
          });
          if (outcome === "edit_window_closed") return refusedEdit(outcome).updateMessage(input);
          throw new SlackApiError("chat.update", outcome, "fifth", outcome === "ratelimited" ? 180000 : undefined);
        },
      };
      for (let i = 0; i < 4; i++) {
        due();
        await reconcilePrivateDecisions(scope, failing);
      }
      expect(ledger()).toMatchObject({ state: "sent", refresh_pending: 4, edit_attempts: 4 });
      const start = Date.now();
      const clock = spyOn(Date, "now").mockReturnValue(start);
      try {
        due();
        await reconcilePrivateDecisions(scope, failing);
        expect(acks).toEqual(["during-fifth"]);
        expect(attempts).toHaveLength(5);
        const limited = outcome === "ratelimited";
        expect(ledger()).toMatchObject({
          state: limited ? "sent" : "failed",
          refresh_pending: 0,
          edit_attempts: 4,
          edit_not_before: limited ? start + 180000 : 0,
        });
        clock.mockReturnValue(start + 179999);
        await reconcilePrivateDecisions(scope, client);
        expect(edits).toHaveLength(1);
        clock.mockReturnValue(start + 180000);
        await reconcilePrivateDecisions(scope, client);
        expect(edits).toHaveLength(limited ? 2 : 1);
        await deliver("replay", event);
        clock.mockReturnValue(start + 3600000);
        await reconcilePrivateDecisions(scope, client);
        expect(edits).toHaveLength(limited ? 2 : 1);
        expect(ledger()).toMatchObject({ state: limited ? "closed" : "failed", refresh_pending: 0 });
        for (const edit of [...attempts, ...edits]) expect(edit).toMatchObject({ channel: dm.channel, ts: dm.ts });
        expect(JSON.stringify(edits)).not.toContain("actions");
        expect(posts).toHaveLength(2);
        expect(getDecision(decision.id)).toEqual(saved);
        expect(decisionDeliveries(decision.id)).toEqual(deliveries);
      } finally {
        clock.mockRestore();
      }
    });

  it("N3 reaches every pending receipt at capacity despite a full batch of persistent failures", () => {
    const aliases = [INSTANCE, "another"];
    for (let i = 0; i <= 200; i++)
      deferDecisionEdit(
        reserveDecisionEdit(INSTANCE, i === 200 ? aliases[1]! : INSTANCE, {
          id: "11111111-2222-4333-8444-555555555555",
          channel: "D123",
          ts: "1713000105." + String(100 + i),
        })!.reservation,
      );
    const blocked = new Set<string>();
    const repaired = new Set<string>();
    const tick = () => {
      let calls = 0;
      retryDecisionEdits(
        { ...scope, instanceAliases: aliases },
        () => true,
        ({ ts }) => {
          calls++;
          if (blocked.size < 20) blocked.add(ts);
          if (blocked.has(ts)) throw new Error("persistent receipt failure");
          repaired.add(ts);
        },
      );
      expect(calls).toBeLessThanOrEqual(20);
    };
    tick();
    expect(blocked.size).toBe(20);
    expect(pendingEdits()).toHaveLength(201);
    for (let i = 0; i < 10; i++) tick();
    expect(repaired.size).toBe(181);
    expect(repaired.has("1713000105.300")).toBe(true);
    expect(pendingEdits()).toHaveLength(20);
    retryDecisionEdits(
      { ...scope, instanceAliases: aliases },
      () => true,
      ({ ts }) => repaired.add(ts),
    );
    expect(repaired.size).toBe(201);
    expect(pendingEdits()).toHaveLength(0);
  }, 15000);

  it("B5 acknowledges once and processes another envelope while a second writer holds the router", async () => {
    const { client, dm, event, edits } = await interruptedUpgrade();
    await reconcilePrivateDecisions(scope, client);
    due();
    await reconcilePrivateDecisions(scope, client);
    expect(edits).toHaveLength(2);
    const deliver = editObserver();
    const db = getDb();
    const before = db.query("PRAGMA busy_timeout").get();
    const writer = new Database(db.filename, { create: false, readwrite: true });
    const acks: string[] = [];
    const elapsed: number[] = [];
    try {
      writer.exec("BEGIN IMMEDIATE");
      const start = performance.now();
      const ack = (id: string) => {
        elapsed.push(performance.now() - start);
        acks.push(id);
      };
      await deliver("held", event, ack);
      expect(acks).toEqual(["held"]);
      expect(pendingEdits()).toHaveLength(1);
      expect(elapsed[0]).toBeLessThan(3000);
      const recovery = reconcilePrivateDecisions(scope, client);
      await deliver("other", { ...event, message: { ts: dm.ts, blocks: [] } }, ack);
      await recovery;
      expect(elapsed[1]).toBeLessThan(3000);
      expect(pendingEdits()).toHaveLength(1);
      expect(db.query("PRAGMA busy_timeout").get()).toEqual(before);
      expect(edits).toHaveLength(2);
    } finally {
      writer.close();
    }
    await reconcilePrivateDecisions(scope, client);
    await reconcilePrivateDecisions(scope, client);
    expect(acks).toEqual(["held", "other"]);
    expect(edits).toHaveLength(3);
    expect(edits.at(-1)).toMatchObject({ channel: dm.channel, ts: dm.ts });
    expect(pendingEdits()).toHaveLength(0);
  }, 15000);

  // An already submitted update can be applied after every bounded repair.
  // The fake transport records application separately from completion of the request.
  for (const outcome of ["answered", "replaced"] as const)
    for (const result of [
      "timeout",
      "interrupted",
      "write failure",
      "config failure",
      "internal_error",
      "fatal_error",
    ] as const)
      it("keeps obsolete actions inert after the last repair, " + outcome + ", " + result, async () => {
        const { client, decision, posts, edits } = await fixture("D123");
        await reconcilePrivateDecisions(scope, client);
        const dm = posts.find((post) => !post.threadTs)!;
        team();
        markForUpgrade();
        let pending!: Edit;
        let release!: () => void;
        const hold = new Promise<void>((resolve) => {
          release = resolve;
        });
        const request = reconcilePrivateDecisions(scope, {
          ...client,
          updateMessage: async (input) => {
            pending = input;
            if (result === "interrupted") await hold;
            if (result === "internal_error" || result === "fatal_error")
              return refusedEdit(result).updateMessage(input);
            throw new Error("no application acknowledgement");
          },
        });
        try {
          if (result !== "interrupted") await request;
          expect(pending).toMatchObject({ channel: dm.channel, ts: dm.ts });
          expect(edits).toHaveLength(0);
          if (outcome === "answered") answerDecisionRecord(decision.id, "private answer");
          else {
            const choice = { ...CHOICE, question: "Replacement question?" };
            askDecisionRecord(decision.origin, {
              key: decision.key,
              ask: formatDecisionChoice(choice),
              choice,
              ownerType: "human",
              ownerId: OWNER,
            });
          }
          const saved = getDecision(decision.id);
          expect(saved?.revision).toBe(decision.revision + 1);
          expect(saved?.status).toBe(outcome === "answered" ? "answered" : "open");
          const deliveries = decisionDeliveries(decision.id);
          const tick = async () => {
            due();
            await reconcilePrivateDecisions(scope, client);
          };
          await tick();
          await tick();
          expect(edits).toHaveLength(2);
          expect(JSON.stringify(edits)).not.toContain("actions");
          expect(JSON.stringify(edits).includes(originText)).toBe(outcome === "answered");
          const ledger = () =>
            getDb().query("SELECT state,refresh_pending FROM decision_presentations WHERE message_id=?").get(dm.ts);
          expect(ledger()).toMatchObject({ state: "closed", refresh_pending: 4 });

          // Apply the original payload now, with neither ACK nor event.
          await client.updateMessage(pending);
          await tick();
          expect(edits).toHaveLength(3);
          const visible = edits.at(-1) as Edit;
          expect(visible).toMatchObject({ channel: dm.channel, ts: dm.ts, text: "Decisão para você" });
          const blocks = visible.blocks!;
          expect(blocks[1]).toMatchObject({ type: "section", text: { text: originText } });
          expect([blocks[0], ...blocks.slice(2)]).toEqual([...dm.blocks!]);
          const buttons = blocks.find((block) => block.type === "actions")!.elements as unknown[];
          expect(buttons.length).toBeGreaterThan(1);
          const tap = openPresentation({ decision, posts: [{ ...dm, blocks }] });
          for (const index of buttons.keys()) {
            const notice = await tap("origin", "UOWNERA1", dm.ts, index);
            expect(notice?.type).toBe("modal");
            expect(notice?.submit).toBeUndefined();
            expect(notice?.callback_id).toBeUndefined();
            expect(JSON.stringify(notice)).toContain(
              outcome === "answered" ? "Esta decisão já foi respondida" : "Este cartão não está disponível",
            );
            expect(JSON.stringify(notice)).not.toContain(CHOICE.question);
            expect(JSON.stringify(notice)).not.toContain("private answer");
            expect(JSON.stringify(notice)).not.toContain("Replacement question?");
            expect(JSON.stringify(notice)).not.toContain("slack://");
          }
          expect(findDecisionCardForm(decision.id, "V-origin")).toBeNull();
          expect(decisionDeliveries(decision.id)).toEqual(deliveries);
          expect(getDecision(decision.id)).toEqual(saved);
          expect(ledger()).toMatchObject({ state: "closed", refresh_pending: 4 });

          // Only one inbound event, even if the local observer cannot commit before ACK.
          const acks: string[] = [];
          const deferred = result === "config failure" || result === "write failure";
          let pendingAtAck = -1;
          const deliver = editObserver(INSTANCE, INSTANCE, result === "config failure");
          if (result === "write failure")
            getDb().exec(`CREATE TEMP TRIGGER fail_evidence BEFORE UPDATE OF refresh_pending ON decision_presentations
              WHEN OLD.refresh_pending=4 AND NEW.refresh_pending=0 BEGIN SELECT RAISE(ABORT,'temporary write failure'); END`);
          try {
            await deliver(
              "very-late",
              {
                type: "message",
                subtype: "message_changed",
                channel: dm.channel,
                message: { ts: dm.ts, blocks },
              },
              (id) => {
                pendingAtAck = pendingEdits().length;
                acks.push(id);
              },
            );
            expect(acks).toEqual(["very-late"]);
            expect(pendingAtAck).toBe(deferred ? 1 : 0);
            if (deferred) {
              expect(ledger()).toMatchObject({ state: "closed", refresh_pending: 4 });
              await reconcilePrivateDecisions({ ...scope, accountId: "other-account" }, client);
              await reconcilePrivateDecisions({ ...scope, instanceAliases: ["other-instance"] }, client);
              if (result === "write failure") await tick();
              expect(pendingEdits()).toHaveLength(1);
              expect(ledger()).toMatchObject({ state: "closed", refresh_pending: 4 });
              expect(edits).toHaveLength(3);
            }
          } finally {
            if (result === "write failure") getDb().exec("DROP TRIGGER fail_evidence");
          }
          // Policy changes after ACK. Recover solely through the regular reconciler.
          guardOrigin();
          dbSetSetting("knowledge.egress.allow", JSON.stringify({ [INSTANCE]: [] }));
          await tick();
          await tick();
          expect(acks).toEqual(["very-late"]);
          expect(pendingEdits()).toHaveLength(0);
          expect(edits).toHaveLength(4);
          expect(edits.at(-1)).toMatchObject({ channel: dm.channel, ts: dm.ts });
          expect(decisionDeliveries(decision.id)).toEqual(deliveries);
          const final = JSON.stringify(edits.at(-1));
          expect(final).not.toContain("actions");
          expect(final).not.toContain("slack://");
          expect(final.includes(CHOICE.question)).toBe(outcome === "answered");
          expect(JSON.stringify([edits, posts])).not.toContain("private answer");
          expect(JSON.stringify([edits, posts])).not.toContain("Replacement question?");
          expect(ledger()).toMatchObject({ state: "closed", refresh_pending: 0 });
          expect(getDecision(decision.id)).toEqual(saved);
          expect(posts).toHaveLength(2);
        } finally {
          release();
          await request;
        }
      });

  for (const reason of ["account_id", "instance_id", "missing team", "mismatching receipt"] as const)
    it("bounds the upgrade to the saved DM under " + reason, async () => {
      const { client, edits, posts } = await fixture("D123");
      await reconcilePrivateDecisions(scope, client);
      markForUpgrade();
      if (reason !== "missing team") team();
      if (reason === "account_id" || reason === "instance_id")
        runThreadMutation(getDb(), "UPDATE decision_presentations SET " + reason + "='other' WHERE editable=1");
      const failures: string[] = [];
      await reconcilePrivateDecisions(
        scope,
        { ...client, updateMessage: async (input) => ({ ...(await client.updateMessage(input)), channel: "D999" }) },
        () => true,
        (kind) => failures.push(kind),
      );
      expect(edits).toHaveLength(reason === "mismatching receipt" ? 1 : 0);
      expect(failures).toEqual(reason === "mismatching receipt" ? ["decision-reconciliation"] : []);
      expect(posts).toHaveLength(2);
    });

  it("does not send the open upgrade after the question changes during recipient lookup", async () => {
    const { client, decision, edits } = await fixture("D123");
    await reconcilePrivateDecisions(scope, client);
    team();
    markForUpgrade();
    const original = grantors.resolveVerifiedSenderOwner;
    const resolver = spyOn(grantors, "resolveVerifiedSenderOwner").mockImplementationOnce((input) => {
      const actor = original(input);
      askDecisionRecord(decision.origin, { key: decision.key, ask: "New?", ownerType: "human", ownerId: OWNER });
      return actor;
    });
    try {
      await reconcilePrivateDecisions(scope, client);
      expect(getDecision(decision.id)?.revision).toBe(2);
      expect(edits).toHaveLength(0);
      await reconcilePrivateDecisions(scope, client);
      expect(edits).toHaveLength(1);
      expect(JSON.stringify(edits)).not.toContain("actions");
    } finally {
      resolver.mockRestore();
    }
  });

  it("keeps the closure edit available after a failed navigation refresh without reposting", async () => {
    const { client, posts, edits, decision } = await fixture("D123");
    await reconcilePrivateDecisions(scope, client);
    team();
    runThreadMutation(getDb(), "UPDATE decision_presentations SET refresh_pending=1 WHERE editable=1");
    let attempts = 0;
    const failing = {
      ...client,
      updateMessage: async () => {
        attempts++;
        throw new Error("refresh outcome unknown");
      },
    };
    await reconcilePrivateDecisions(scope, failing);
    runThreadMutation(getDb(), "UPDATE decision_presentations SET next_attempt_at=0 WHERE editable=1");
    await reconcilePrivateDecisions(scope, failing);
    expect(attempts).toBe(1);
    answerDecisionRecord(decision.id, "fixture");
    await reconcilePrivateDecisions(scope, client);
    expect(edits).toHaveLength(1);
    expect(JSON.stringify(edits)).not.toContain("actions");
    expect(posts).toHaveLength(2);
  });

  for (const reason of ["detached", "lost participant", "visibility changed", "policy unavailable"] as const)
    it("does not refresh a stale DM when " + reason, async () => {
      const { client, posts, edits, decision } = await fixture("D123");
      await reconcilePrivateDecisions(scope, client);
      team();
      runThreadMutation(getDb(), "UPDATE decision_presentations SET refresh_pending=1 WHERE editable=1");
      if (reason === "detached") detachChatFromSession(decision.origin.sessionKey!, decision.origin.chatId!);
      if (reason === "lost participant")
        runThreadMutation(getDb(), "DELETE FROM chat_participants WHERE contact_id=?", OWNER);
      if (reason === "visibility changed")
        runThreadMutation(getDb(), "UPDATE decision_presentations SET visible_option_ids='[]'");
      const restore = reason === "policy unavailable" ? hidePolicyTable() : null;
      try {
        await reconcilePrivateDecisions(scope, client);
      } finally {
        restore?.();
      }
      expect(posts).toHaveLength(2);
      expect(edits).toHaveLength(0);
    });
  function openPresentation({ decision, posts }: Pick<Awaited<ReturnType<typeof fixture>>, "decision" | "posts">) {
    const channel = "D123";
    const reply = posts.find((p) => p.threadTs)!;
    const dm = posts.find((p) => !p.threadTs)!;
    return async (where: string, who = "UOWNERA1", overrideTs?: string, buttonIndex = 0) => {
      const msg = where === "thread" ? reply : dm;
      const action =
        where === "home"
          ? null
          : (msg.blocks!.find((b) => b.type === "actions")!.elements as { value: string; action_id: string }[])[
              buttonIndex
            ]!;
      const ts = overrideTs ?? msg.ts;
      const views: Record<string, unknown>[] = [];
      await openSlackDecisionAnswerFormFromHome({
        ...scope,
        instanceId: INSTANCE,
        ack: () => {},
        envelope: {
          type: "interactive",
          payload: {
            type: "block_actions",
            user: { id: who },
            trigger_id: "TRIG",
            ...(where === "home"
              ? {
                  view: { type: "home" },
                  actions: [{ action_id: "ravi_home_decision_0", value: decision.id + ":1:sonnet" }],
                }
              : {
                  channel: { id: channel },
                  container: { type: "message", channel_id: channel, message_ts: ts },
                  message: { ts },
                  actions: [action],
                }),
          },
        },
        client: {
          viewsOpen: async (input) => {
            views.push(input.view);
            return { ok: true, view: { id: "V-" + where } } as never;
          },
        },
      });
      expect(views.length).toBeLessThanOrEqual(1);
      return views[0];
    };
  }
  async function submitChoice({ decision, posts }: Awaited<ReturnType<typeof fixture>>, source: string) {
    const channel = "D123";
    expect(posts).toHaveLength(2);
    const reply = posts.find((p) => p.threadTs)!;
    const dm = posts.find((p) => !p.threadTs)!;
    expect(reply).toMatchObject({ channel, user: "UOWNERA1", threadTs: ROOT_TS });
    expect(dm.user).toBeUndefined();
    expect(dm.channel).toBe(channel);
    const open = openPresentation({ decision, posts });
    expect(await open("thread", "UOTHER01")).toBeUndefined();
    expect(await open("origin", "UOWNERA1", ROOT_TS)).toBeUndefined();
    const modal = await open(source);
    expect(modal?.callback_id).toBe("ravi_decision_answer_submit");
    const event = {
      provider: "slack",
      source: "slack.socket_mode",
      interactionType: "view_submission",
      accountId: INSTANCE,
      instanceId: INSTANCE,
      userId: "UOWNERA1",
      viewId: "V-" + source,
      viewCallbackId: modal!.callback_id,
      viewPrivateMetadata: modal!.private_metadata,
      stateValues: { ravi_decision_answer_choice: { choice: { selected_option: { value: "n:sonnet" } } } },
    };
    const deps = { ...(await daemonDeps()), findForm: findDecisionCardForm };
    expect((await handleSlackDecisionAnswerSubmission(event, deps))?.kind).toBe("answered");
    expect((await handleSlackDecisionAnswerSubmission(event, deps))?.kind).toBe("refused");
    return { open, dm };
  }
  for (const source of ["thread", "origin", "home"])
    it("answers from " + source + " once and invalidates every other surface", async () => {
      const channel = "D123";
      const sample = await fixture(channel);
      const { decision, posts, client, edits } = sample;
      if (source === "home")
        runThreadMutation(
          getDb(),
          "UPDATE slack_thread_lifecycle SET source='inbound',initial_prompt=NULL WHERE request_id=?",
          REQUEST,
        );
      await Promise.all([reconcilePrivateDecisions(scope, client), reconcilePrivateDecisions(scope, client)]);
      await reconcilePrivateDecisions(scope, client);
      const { open, dm } = await submitChoice(sample, source);
      await reconcilePrivateDecisions(scope, client);
      await reconcilePrivateDecisions(scope, client);
      expect(getDecision(decision.id)?.answer).toBe("Sonnet");
      expect(decisionDeliveries(decision.id).filter((d) => d.kind === "answer")).toHaveLength(1);
      expect(posts).toHaveLength(2);
      expect(edits).toHaveLength(1);
      expect(edits[0]).toMatchObject({ channel, ts: dm.ts, text: "Decisão respondida" });
      expect(JSON.stringify(edits)).not.toContain("actions");
      expect(JSON.stringify(edits)).toContain(CHOICE.question);
      expect(JSON.stringify(edits)).toContain("Decisão respondida · Sonnet");
      expect(JSON.stringify(edits)).not.toContain("Opus");
      expect(JSON.stringify(edits)).toContain("Você respondeu pelo cartão");
      expect(JSON.stringify(edits)).toContain(" UTC");
      const receipt = JSON.stringify(await open("thread"));
      expect(receipt).toContain("Esta decisão já foi respondida.");
      expect(receipt).toContain("Você respondeu pelo cartão");
      expect(JSON.stringify(await open("origin"))).toContain("Você respondeu pelo cartão");
      expect(await open("thread", "UOTHER01")).toBeUndefined();
      expect(await open("thread", "UOWNERA1", ROOT_TS)).toBeUndefined();
      for (const surface of ["thread", "origin", "home"]) expect((await open(surface))?.callback_id).toBeUndefined();
      runThreadMutation(getDb(), "DELETE FROM chat_participants WHERE contact_id=?", OWNER);
      const unavailable = JSON.stringify(await open("thread"));
      expect(unavailable).toContain("Este cartão não está disponível");
      expect(unavailable).not.toContain("respondida");
    });
  for (const root of ["action", "inbound"]) {
    it("refuses a stale Home tap after detach for " + root, async () => {
      const { decision, client } = await fixture("D123");
      runThreadMutation(getDb(), "UPDATE slack_thread_lifecycle SET source=? WHERE request_id=?", root, REQUEST);
      await reconcilePrivateDecisions(scope, client);
      expect(detachChatFromSession(decision.origin.sessionKey!, decision.origin.chatId!).detached).toBe(true);
      const views: Record<string, unknown>[] = [];
      const runner = new SlackSocketModeService({
        accountId: INSTANCE,
        instanceId: INSTANCE,
        appToken: "app",
        botToken: "bot",
        getRouterConfig: () => ({}) as never,
        opsHomeRefreshIntervalMs: 0,
        webClient: {
          ...client,
          viewsOpen: async ({ view }: { view: Record<string, unknown> }) => {
            views.push(view);
            return { ok: true, view: { id: "V-home" } };
          },
        } as never,
      });
      await runner.handleEnvelope(
        {
          envelope_id: "Ev-detach",
          type: "interactive",
          payload: {
            type: "block_actions",
            user: { id: "UOWNERA1" },
            trigger_id: "TRIG",
            view: { id: "V123", type: "home" },
            actions: [{ action_id: "ravi_home_decision_0", value: decision.id + ":1:sonnet" }],
          },
        } as never,
        async () => {},
      );
      expect(views).toHaveLength(1);
      expect(views[0]!.callback_id).toBeUndefined();
      expect(JSON.stringify(views)).not.toContain(CHOICE.question);
      expect(getDecision(decision.id)?.status).toBe("open");
    });
  }
  for (const loss of ["detach", "identity change"]) {
    it("removes actions once on the same DM after Home submission and " + loss, async () => {
      const sample = await fixture("D123");
      const { decision, client, edits, posts } = sample;
      await reconcilePrivateDecisions(scope, client);
      const { dm } = await submitChoice(sample, "home");
      if (loss === "detach") {
        expect(detachChatFromSession(decision.origin.sessionKey!, decision.origin.chatId!).detached).toBe(true);
      } else {
        unlinkContactIdentity("UOWNERA1", "fixture", { channel: "slack", instanceId: INSTANCE });
        linkContactIdentity(OWNER, { channel: "slack", instanceId: INSTANCE, platformUserId: "UOWNERA2" });
        const chat = dbUpsertChat({ channel: "slack", instanceId: INSTANCE, platformChatId: "D123", chatType: "dm" });
        dbUpsertChatParticipant({
          chatId: chat.id,
          contactId: OWNER,
          normalizedPlatformUserId: "UOWNERA2",
          rawPlatformUserId: "UOWNERA2",
          status: "active",
        });
        expect(
          grantors.resolveVerifiedSenderOwner({
            channel: "slack",
            senderId: "UOWNERA2",
            accountId: INSTANCE,
            instanceId: INSTANCE,
          })?.ownerId,
        ).toBe(OWNER);
      }
      for (let i = 0; i < 3; i++) {
        due();
        await reconcilePrivateDecisions(scope, client);
      }
      expect(edits).toEqual([
        {
          channel: "D123",
          ts: dm.ts,
          text: "Decisão respondida",
          blocks: [{ type: "section", text: { type: "plain_text", text: "Decisão respondida", emoji: false } }],
        },
      ]);
      expect(posts).toHaveLength(2);
      expect(states().map((row) => row.state)).toEqual(["closed", "closed"]);
    });
  }
  for (const reason of ["cant_update_message", "edit_window_closed", "invalid_blocks"] as const)
    it("bounds permanent DM edit refusals without another post, " + reason, async () => {
      const { client, decision, posts } = await fixture("D123");
      await reconcilePrivateDecisions(scope, client);
      answerDecisionRecord(decision.id, "fixture");
      let attempts = 0;
      for (let pass = 0; pass < 7; pass++) {
        due();
        await reconcilePrivateDecisions(scope, {
          ...client,
          updateMessage: async () => {
            attempts++;
            throw new SlackApiError("chat.update", reason);
          },
        });
      }
      expect(attempts).toBe(1);
      expect(states()[0]!.state).toBe("failed");
      expect(posts).toHaveLength(2);
    });
  it("shows full private effects once and opens a single chooser for similar labels", async () => {
    const { decision } = await fixture("D123");
    const first = "Reunião de acompanhamento da equipe pela manhã";
    const blocks = (second: string) =>
      privateDecisionBlocks(
        {
          ...decision,
          choice: {
            ...CHOICE,
            options: [first, second].map((label, i) => ({
              id: "o" + i,
              label,
              fullText: label + " com convidados",
              risk: "none" as const,
            })),
          },
        },
        "opaque",
        "D123",
      )!.blocks;
    const afternoon = "Reunião de acompanhamento da equipe à tarde";
    const similar = blocks(afternoon);
    expect(JSON.stringify(similar).split(first)).toHaveLength(2);
    for (const label of [first, afternoon])
      expect(JSON.stringify(similar).split(label + " com convidados")).toHaveLength(2);
    expect(similar.filter((block) => block.type === "actions")).toMatchObject([
      { elements: [{ action_id: "ravi_private_decision", value: "opaque" }] },
    ]);
    expect(JSON.stringify(similar)).not.toContain("ravi_private_decision_");
    expect(JSON.stringify(similar)).toContain("Escolher…");
    expect(JSON.stringify(similar)).not.toContain("Outra resposta…");
    const distinct = blocks("Demonstração em outro horário");
    expect(JSON.stringify(distinct)).not.toContain("Opção 1");
    expect(JSON.stringify(distinct)).toContain("1. Reunião de acompanhamento…");
    expect(JSON.stringify(distinct)).toContain("2. Demonstração em outro…");
    expect(JSON.stringify(distinct)).toContain("1. " + first + " com convidados");
    expect(JSON.stringify(distinct).split(first)).toHaveLength(2);
  });
  it("keeps the question but never echoes a free answer, even when it matches a choice", async () => {
    const { decision, client, edits } = await fixture("D123");
    await reconcilePrivateDecisions(scope, client);
    answerDecisionRecord(decision.id, "Sonnet");
    await reconcilePrivateDecisions(scope, client);
    expect(edits).toHaveLength(1);
    expect(JSON.stringify(edits)).toContain(CHOICE.question);
    expect(JSON.stringify(edits)).not.toContain("Sonnet");
  });
  function retireWait(decision: Decision, mode: "closed" | "acknowledged" | "replaced") {
    const keys = { childSessionKey: decision.origin.sessionKey!, parentSessionKey: PARENT };
    const now = Date.now();
    const { handoff } = openHandoff({ ...keys, kind: "decision", decisionId: decision.id, now });
    if (mode === "replaced") openHandoff({ ...keys, kind: "instruction", now });
    else if (mode === "acknowledged") acknowledgeHandoff(handoff.id, "private reason", now);
    else acknowledgeHandoffsForChild(keys.childSessionKey, "private reason", now);
    expect(getDecision(decision.id)).toMatchObject({
      status: "superseded",
      answeredAt: null,
      revision: decision.revision,
      updatedAt: now,
    });
  }

  for (const [mode, message] of [
    ["closed", "Encerrada sem resposta"],
    ["acknowledged", "Reconhecida sem resposta"],
    ["replaced", "Substituída sem resposta"],
  ] as const) {
    it("replaces a retired private question with a dated notice, never an answer: " + mode, async () => {
      const sample = await fixture("D123");
      await reconcilePrivateDecisions(scope, sample.client);
      const open = openPresentation(sample);
      retireWait(sample.decision, mode);
      await reconcilePrivateDecisions(scope, sample.client);
      for (const result of [sample.edits, await open("thread"), await open("origin")]) {
        const shown = JSON.stringify(result);
        expect(shown).toContain(message);
        expect(shown).toContain(" UTC");
        expect(shown).not.toContain("actions");
        expect(shown).not.toContain("respondeu");
        expect(shown).not.toContain("private reason");
        expect(shown).not.toContain(CHOICE.question);
      }
    });
  }

  for (const [kind, label] of [
    ["operator", "Resposta do operador local"],
    ["legacy", "Autoria não registrada"],
  ] as const) {
    it("shows the verified receipt label for " + kind + " on edit and tap", async () => {
      const sample = await fixture("D123");
      await reconcilePrivateDecisions(scope, sample.client);
      const open = openPresentation(sample);
      if (kind === "operator") await answerDecision(sample.decision.id, "private answer");
      else answerDecisionRecord(sample.decision.id, "private answer", "operator [answerer:operator]");
      await reconcilePrivateDecisions(scope, sample.client);
      for (const receipt of [sample.edits, await open("thread"), await open("origin")]) {
        const rendered = JSON.stringify(receipt);
        expect(rendered).toContain(label);
        expect(rendered).toContain(" UTC");
        expect(rendered).not.toContain("private answer");
        expect(rendered).not.toContain("Ravi");
      }
    });
  }

  it("keeps previously withheld options out of a receipt even after a guard expires", async () => {
    const { decision, client, edits } = await fixture("D123");
    await reconcilePrivateDecisions(scope, client);
    runThreadMutation(
      getDb(),
      "UPDATE decision_presentations SET visible_option_ids='[]' WHERE decision_id=?",
      decision.id,
    );
    answerDecisionRecord(decision.id, "Sonnet", undefined, undefined, "sonnet");
    await reconcilePrivateDecisions(scope, client);
    expect(JSON.stringify(edits)).toContain(CHOICE.question);
    expect(JSON.stringify(edits)).not.toContain("Sonnet");
  });
  it("rechecks the original DM participant before restoring any content", async () => {
    const { decision, client, edits } = await fixture("D123");
    await reconcilePrivateDecisions(scope, client);
    runThreadMutation(getDb(), "DELETE FROM chat_participants WHERE contact_id=?", OWNER);
    answerDecisionRecord(decision.id, "Sonnet", undefined, undefined, "sonnet");
    await reconcilePrivateDecisions(scope, client);
    expect(edits).toHaveLength(1);
    expect(JSON.stringify(edits)).toContain("Decisão respondida");
    expect(JSON.stringify(edits)).not.toContain(CHOICE.question);
    expect(JSON.stringify(edits)).not.toContain("Sonnet");
  });
  it("never posts a group question publicly or repeats a post after a lost receipt", async () => {
    const { client, posts } = await fixture("C123");
    await reconcilePrivateDecisions({ ...scope, accountId: "elsewhere" }, client);
    expect(posts).toHaveLength(0);
    const transport = {
      ...client,
      postEphemeral: async (input: Parameters<typeof client.postEphemeral>[0]) => {
        const result = await client.postEphemeral(input);
        if (input.threadTs) throw new Error("lost receipt");
        return result;
      },
    };
    await reconcilePrivateDecisions(scope, transport);
    due();
    await reconcilePrivateDecisions(scope, transport);
    expect(states().map((r) => r.state)).toEqual(["sent", "unknown"]);
    expect(posts.map((p) => p.user)).toEqual(["UOWNERA1", "UOWNERA1"]);
    expect(posts.map((p) => p.threadTs)).toEqual([ROOT_TS, undefined]);
  });
  function states() {
    return getDb()
      .query("SELECT surface,state,attempts,next_attempt_at FROM decision_presentations ORDER BY surface")
      .all() as { surface: string; state: string; attempts: number; next_attempt_at: number }[];
  }
  function due() {
    runThreadMutation(getDb(), "UPDATE decision_presentations SET next_attempt_at=0,edit_not_before=0");
  }
  for (const cause of ["absent", "ambiguous", "different sender"] as const)
    it("withholds both presentations when the owner is " + cause, async () => {
      const { client, posts } = await fixture("D123");
      if (cause === "absent") runThreadMutation(getDb(), "DELETE FROM chat_participants WHERE contact_id=?", OWNER);
      if (cause === "ambiguous")
        linkContactIdentity(OWNER, { channel: "slack", instanceId: INSTANCE, platformUserId: "UOWNERA2" });
      const resolver =
        cause === "different sender"
          ? spyOn(grantors, "resolveVerifiedSenderOwner").mockReturnValue({ ownerType: "contact", ownerId: "other" })
          : null;
      try {
        await reconcilePrivateDecisions(scope, client);
        expect(posts).toHaveLength(0);
        expect(states().map((r) => r.state)).toEqual(["pending", "pending"]);
        if (cause === "absent") {
          for (let n = 0; n < 6; n++) {
            due();
            await reconcilePrivateDecisions(scope, client);
          }
          expect(states().map((r) => [r.state, r.attempts])).toEqual([
            ["failed", 5],
            ["failed", 5],
          ]);
        }
      } finally {
        resolver?.mockRestore();
      }
    });
  it("rechecks the open revision when the owner answers between selection and claim", async () => {
    const { decision, client, posts } = await fixture("D123");
    const original = grantors.resolveVerifiedSenderOwner;
    const resolver = spyOn(grantors, "resolveVerifiedSenderOwner").mockImplementationOnce((input) => {
      const actor = original(input);
      answerDecisionRecord(decision.id, "already resolved");
      return actor;
    });
    try {
      await reconcilePrivateDecisions(scope, client);
      expect(getDecision(decision.id)?.status).toBe("answered");
      expect(posts).toHaveLength(0);
    } finally {
      resolver.mockRestore();
    }
  });
  it("rechecks just the owner at claim time even with the same open revision", async () => {
    const { decision, client, posts } = await fixture("D123");
    const original = grantors.resolveVerifiedSenderOwner;
    const resolver = spyOn(grantors, "resolveVerifiedSenderOwner").mockImplementationOnce((input) => {
      const actor = original(input);
      runThreadMutation(getDb(), "UPDATE decisions SET owner_id=? WHERE id=?", "changed", decision.id);
      return actor;
    });
    try {
      await reconcilePrivateDecisions(scope, client);
      expect(getDecision(decision.id)).toMatchObject({
        status: "open",
        revision: decision.revision,
        ownerId: "changed",
      });
      expect(posts).toHaveLength(0);
    } finally {
      resolver.mockRestore();
    }
  });
  it("limits transient edits and never changes their destination", async () => {
    const { decision, posts, client } = await fixture("D123");
    await reconcilePrivateDecisions(scope, client);
    answerDecisionRecord(decision.id, "fixture");
    const dm = posts.find((p) => !p.threadTs)!;
    const attempts: string[] = [];
    for (let pass = 0; pass < 7; pass++) {
      due();
      await reconcilePrivateDecisions(scope, {
        ...client,
        updateMessage: async (input) => {
          attempts.push(input.channel + "#" + input.ts);
          throw new SlackApiError("chat.update", "ratelimited", "HTTP 429", 180000);
        },
      });
      if (pass === 0) expect(states()[0]!.next_attempt_at).toBeGreaterThan(Date.now() + 170000);
    }
    expect(attempts).toEqual(Array(5).fill("D123#" + dm.ts));
    expect(states()[0]!.state).toBe("failed");
    expect(posts).toHaveLength(2);
  });
  for (const field of ["accountId", "instanceId"] as const) {
    it("stops before recipient lookup when " + field + " changes after selecting the batch", async () => {
      const { client, posts } = await fixture("D123");
      const origins = await import("../../decisions/service.js");
      const load = origins.resolveDecisionThread;
      const binding = spyOn(origins, "resolveDecisionThread").mockImplementation((origin) => {
        const actual = load(origin)!;
        return { ...actual, record: { ...actual.record, [field]: "other" } };
      });
      const sender = spyOn(grantors, "resolveVerifiedSenderOwner");
      try {
        await reconcilePrivateDecisions(scope, client);
        expect(binding).toHaveBeenCalledTimes(2);
        expect(sender).not.toHaveBeenCalled();
        expect(posts).toHaveLength(0);
      } finally {
        sender.mockRestore();
        binding.mockRestore();
      }
    });
  }
  it("edits only the receipt owned by this account and instance", async () => {
    const { decision, client, edits } = await fixture("D123");
    await reconcilePrivateDecisions(scope, client);
    answerDecisionRecord(decision.id, "fixture");
    for (const [account, instance] of [
      ["other", INSTANCE],
      [INSTANCE, "other"],
    ] as const) {
      runThreadMutation(
        getDb(),
        "UPDATE decision_presentations SET account_id=?, instance_id=? WHERE surface='origin'",
        account,
        instance,
      );
      await reconcilePrivateDecisions(scope, client);
      expect(edits).toHaveLength(0);
    }
    runThreadMutation(
      getDb(),
      "UPDATE decision_presentations SET account_id=?, instance_id=? WHERE surface='origin'",
      INSTANCE,
      INSTANCE,
    );
    await reconcilePrivateDecisions(scope, client);
    expect(edits).toHaveLength(1);
  });
  it("defers an unreadable binding and retries only the original receipt", async () => {
    const { decision, client, edits, posts } = await fixture("D123");
    await reconcilePrivateDecisions(scope, client);
    answerDecisionRecord(decision.id, "fixture");
    const origins = await import("../../decisions/service.js");
    const resolver = spyOn(origins, "resolveDecisionThread").mockImplementationOnce(() => {
      throw new Error("temporary read error");
    });
    try {
      await reconcilePrivateDecisions(scope, client);
      expect(edits).toHaveLength(0);
      expect(states()[0]!.state).toBe("sent");
    } finally {
      resolver.mockRestore();
    }
    due();
    await reconcilePrivateDecisions(scope, client);
    expect(edits).toHaveLength(1);
    expect(edits[0]).toMatchObject({ channel: "D123", ts: posts.find((p) => !p.threadTs)!.ts });
    expect(JSON.stringify(edits)).toContain(CHOICE.question);
  });
  function guardOrigin() {
    getKnowledgeDb()
      .query(
        "INSERT INTO knowledge_guarded_sessions(session_name,agent_id,instance_id,channel,chat_id,normalized_chat_id,contact_id,guarded_until) VALUES(?,?,?,?,?,?,?,?)",
      )
      .run(PARENT, "main", INSTANCE, "slack", "D123", "D123", OWNER, Date.now() + 60000);
  }
  function hidePolicyTable() {
    const db = getKnowledgeDb();
    db.exec("ALTER TABLE knowledge_guarded_sessions RENAME TO unavailable_guards");
    return () => db.exec("ALTER TABLE unavailable_guards RENAME TO knowledge_guarded_sessions");
  }

  it("defers both private surfaces on policy read failure and recovers under the active policy", async () => {
    const choice = {
      ...CHOICE,
      options: [
        { ...CHOICE.options[0]!, label: "Consultar", fullText: "Consultar https://acme.ravi.page/restrito" },
        CHOICE.options[1]!,
      ],
    };
    const decision = await ask(await thread("D123"), "policy-post", choice);
    const sample = await fixture("D123", decision);
    guardOrigin();
    const restore = hidePolicyTable();
    try {
      await reconcilePrivateDecisions(scope, sample.client);
      expect(sample.posts).toHaveLength(0);
      expect(states().map((r) => [r.state, r.attempts])).toEqual([
        ["pending", 1],
        ["pending", 1],
      ]);
    } finally {
      restore();
    }
    due();
    await reconcilePrivateDecisions(scope, sample.client);
    await reconcilePrivateDecisions(scope, sample.client);
    expect(sample.posts).toHaveLength(2);
    for (const post of sample.posts) {
      expect(JSON.stringify(post)).not.toContain("acme.ravi.page");
      expect(JSON.stringify(post)).toContain("Opus");
    }
    const modal = await openPresentation(sample)("origin");
    expect(modal?.callback_id).toBe("ravi_decision_answer_submit");
    expect(JSON.stringify(modal)).not.toContain("acme.ravi.page");
    expect(findDecisionCardForm(decision.id, "V-origin")?.visibleOptionIds).toEqual(["opus"]);
  });

  it("bounds persistent policy read failures without reserving a post", async () => {
    const { client, posts } = await fixture("D123");
    guardOrigin();
    const restore = hidePolicyTable();
    try {
      for (let attempt = 0; attempt < 7; attempt++) {
        due();
        await reconcilePrivateDecisions(scope, client);
      }
    } finally {
      restore();
    }
    expect(states().map((row) => [row.state, row.attempts])).toEqual([
      ["failed", 5],
      ["failed", 5],
    ]);
    due();
    await reconcilePrivateDecisions(scope, client);
    expect(posts).toHaveLength(0);
  });

  it("opens no form and stores no IDs on policy read failure after a healthy unguarded post", async () => {
    const choice = { ...CHOICE, question: "Revisar https://acme.ravi.page/protegida?" };
    const decision = await ask(await thread("D123"), "policy-open", choice);
    const sample = await fixture("D123", decision);
    getKnowledgeDb();
    await reconcilePrivateDecisions(scope, sample.client);
    expect(sample.posts).toHaveLength(2);
    expect(JSON.stringify(sample.posts)).toContain(choice.question);
    const open = openPresentation(sample);
    guardOrigin();
    const restore = hidePolicyTable();
    try {
      for (const source of ["thread", "origin", "home"]) {
        const notice = await open(source);
        expect(JSON.stringify(notice)).toContain("Pergunta indisponível");
        expect(JSON.stringify(notice)).not.toContain("acme.ravi.page");
        expect(JSON.stringify(notice)).not.toContain("Opus");
        expect(notice?.submit).toBeUndefined();
        expect(findDecisionCardForm(decision.id, "V-" + source)).toBeNull();
      }
    } finally {
      restore();
    }
    expect((await open("home"))?.submit).toBeUndefined();
    getKnowledgeDb().query("DELETE FROM knowledge_guarded_sessions WHERE session_name=?").run(PARENT);
    const recovered = await open("origin");
    expect(recovered?.callback_id).toBe("ravi_decision_answer_submit");
    expect(JSON.stringify(recovered)).toContain(choice.question);
    expect(findDecisionCardForm(decision.id, "V-origin")?.visibleOptionIds).toEqual(["sonnet", "opus"]);
  });

  for (const partial of [true, false]) {
    it("distinguishes an excerpt from a whole owner message on receipts, partial=" + partial, async () => {
      const sample = await fixture("D123");
      await reconcilePrivateDecisions(scope, sample.client);
      const answer = "Enviar hoje";
      const source = dbUpsertChatMessage({
        chatId: dbUpsertChat({ channel: "slack", instanceId: INSTANCE, platformChatId: "D123", chatType: "dm" }).id,
        channel: "slack",
        instanceId: INSTANCE,
        providerMessageId: "message-1",
        rawChatId: "D123",
        actorType: "contact",
        contactId: OWNER,
        content: { text: partial ? answer + " somente depois da revisão" : answer },
      }).message;
      await runWithContext(caller(PARENT), () =>
        answerDecision(sample.decision.id, answer, undefined, source.id, { sourceQuote: answer }),
      );
      await reconcilePrivateDecisions(scope, sample.client);
      const open = openPresentation(sample);
      for (const receipt of [sample.edits, await open("thread"), await open("origin")]) {
        const rendered = JSON.stringify(receipt);
        expect(rendered).toContain(
          partial ? "Ravi registrou um trecho da sua mensagem" : "Ravi registrou sua mensagem completa",
        );
        expect(rendered).not.toContain(answer);
        expect(rendered).not.toContain("somente depois");
      }
    });
  }

  for (const state of ["answered", "retired"]) {
    it("rechecks policy on each verified tap of the " + state + " receipt", async () => {
      const choice = { ...CHOICE, question: "Revisar https://acme.ravi.page/protegida?" };
      const decision = await ask(await thread("D123"), "policy-receipt", choice);
      const sample = await fixture("D123", decision);
      getKnowledgeDb();
      await reconcilePrivateDecisions(scope, sample.client);
      const open = openPresentation(sample);
      if (state === "answered") {
        answerDecisionRecord(decision.id, "private answer", undefined, undefined, null, {
          kind: "ravi",
          model: "fixture-model",
        });
      } else {
        retireWait(decision, "replaced");
      }
      await reconcilePrivateDecisions(scope, sample.client);
      const detail =
        state === "answered" ? "Ravi (fixture-model) respondeu por conta própria" : "Substituída sem resposta";
      expect(JSON.stringify(sample.edits)).toContain(detail);
      for (const surface of ["thread", "origin"]) {
        const shown = JSON.stringify(await open(surface));
        expect(shown).toContain(detail);
        expect(shown).toContain(" UTC");
        expect(shown).not.toContain("private answer");
      }
      async function expectNeutral() {
        for (const surface of ["thread", "origin"]) {
          const notice = await open(surface);
          const shown = JSON.stringify(notice);
          expect(shown).toContain("indisponível");
          expect(shown).not.toMatch(
            /fixture-model|respondeu|respondida|sem resposta|UTC|private answer|ravi[.]page|Opus/,
          );
          expect(notice?.submit).toBeUndefined();
          expect(findDecisionCardForm(decision.id, "V-" + surface)).toBeNull();
        }
      }
      guardOrigin();
      await expectNeutral();
      const restore = hidePolicyTable();
      try {
        await expectNeutral();
      } finally {
        restore();
      }
      getKnowledgeDb().query("DELETE FROM knowledge_guarded_sessions WHERE session_name=?").run(PARENT);
      expect(JSON.stringify(await open("thread"))).toContain(detail);
    });
  }

  it("keeps the recommended action consistent in the wait, private card and confirmation form", async () => {
    const wait = decisionWaitQuestion({
      report: "context",
      choiceJson: JSON.stringify({
        question: "Quando enviar?",
        options: [
          { id: "hoje", label: "Enviar hoje" },
          { id: "amanha", label: "Manter amanhã" },
        ],
        recommendation: { text: "Enviar hoje", optionId: "hoje" },
      }),
    });
    expect(wait.text).toBe("Quando enviar?\nOpções:\n- Enviar hoje\n- Manter amanhã\nRecomendação: Enviar hoje");
    const decision = await ask(await thread("D123"), "consistent", wait.choice!);
    const sample = await fixture("D123", decision);
    await reconcilePrivateDecisions(scope, sample.client);
    expect(JSON.stringify(sample.posts)).toContain("Recomendada: Enviar hoje");
    const modal = await openPresentation(sample)("thread");
    expect(JSON.stringify(modal)).toContain("Recomendação: Enviar hoje");
    const blocks = modal!.blocks as Array<Record<string, any>>;
    const radio = blocks.find((block) => block.block_id === "ravi_decision_answer_choice")!.element;
    expect(radio.initial_option.value).toBe("c:hoje");
    expect(radio.options[0].description.text).toContain("Recomendada");
    expect(radio.options[1].description.text).not.toContain("Recomendada");
  });

  it("removes DM controls without repeating the question or effect on policy read failure", async () => {
    const { decision, client, edits, posts } = await fixture("D123");
    await reconcilePrivateDecisions(scope, client);
    answerDecisionRecord(decision.id, "Opus", undefined, undefined, "opus");
    guardOrigin();
    const restore = hidePolicyTable();
    try {
      await reconcilePrivateDecisions(scope, client);
    } finally {
      restore();
    }
    expect(edits).toHaveLength(1);
    expect(edits[0]).toMatchObject({
      channel: "D123",
      ts: posts.find((p) => !p.threadTs)!.ts,
      text: "Decisão respondida",
    });
    expect(JSON.stringify(edits)).not.toContain(CHOICE.question);
    expect(JSON.stringify(edits)).not.toContain("Opus");
    expect(JSON.stringify(edits)).not.toContain("actions");
    expect(states().map((r) => r.state)).toEqual(["closed", "closed"]);
  });

  for (const confirmed of [false, true]) {
    it("only closes a missing DM on explicit refusal, confirmed=" + confirmed, async () => {
      const { decision, client, posts } = await fixture("D123");
      await reconcilePrivateDecisions(scope, client);
      answerDecisionRecord(decision.id, "fixture");
      const dm = posts.find((p) => !p.threadTs)!;
      const addresses: string[] = [];
      const api = new SlackWebApiClient({
        appToken: "test",
        botToken: "test",
        fetchImpl: (async () =>
          Response.json(
            confirmed ? { ok: false, error: "message_not_found" } : { error: "message_not_found" },
          )) as unknown as typeof fetch,
      });
      for (let i = 0; i < 7; i++) {
        due();
        await reconcilePrivateDecisions(scope, {
          ...client,
          updateMessage: async (input) => {
            addresses.push(input.channel + "#" + input.ts);
            return api.updateMessage(input);
          },
        });
        if (!i) expect(states()[0]!.state).toBe(confirmed ? "closed" : "sent");
      }
      expect(addresses).toEqual(Array(confirmed ? 1 : 5).fill("D123#" + dm.ts));
      expect(states()[0]!.state).toBe(confirmed ? "closed" : "failed");
      expect(posts).toHaveLength(2);
    });
  }
  it("keeps filtered numbering when the label and its associated recommendation are withheld", async () => {
    const label = "Publicar na primeira janela de manutenção da próxima semana";
    const fullText = label + ", após confirmar a disponibilidade da equipe de suporte.";
    const choice: DecisionChoice = {
      ...CHOICE,
      question: "Quando devemos publicar a atualização?",
      recommendation: { text: "Recomendação da opção retida", optionId: "sonnet" },
      options: [
        {
          ...CHOICE.options[0]!,
          label: "https://acme.ravi.page/restrito",
          fullText: "https://acme.ravi.page/restrito Efeito com rótulo restrito",
        },
        { ...CHOICE.options[1]!, label, fullText },
      ],
    };
    const decision = await ask(await thread("D123"), "guard-number", choice);
    guardOrigin();
    const sample = await fixture("D123", decision);
    await reconcilePrivateDecisions(scope, sample.client);
    const modal = await openPresentation(sample)("thread");
    expect(modal?.callback_id).toBe("ravi_decision_answer_submit");
    for (const value of [...sample.posts, modal]) {
      const rendered = JSON.stringify(value);
      expect(rendered).not.toContain("ravi.page");
      expect(rendered).not.toContain("Efeito com rótulo restrito");
      expect(rendered).not.toContain("Recomendação da opção retida");
      expect(rendered).toContain("2. " + fullText);
      expect(rendered).toContain("2. Publicar na primeira");
      expect(rendered).not.toContain("Opção 2");
      expect(rendered).not.toContain("Opção 1");
    }
    expect(JSON.stringify(modal)).toContain('"initial_option"');
    expect(findDecisionCardForm(decision.id, "V-thread")?.visibleOptionIds).toEqual(["opus"]);
  });

  it("offers free text only and records an empty list when all structured effects are withheld", async () => {
    const decision = await ask(await thread("D123"), "guard-free", {
      ...CHOICE,
      options: CHOICE.options.map((o) => ({ ...o, fullText: o.label + " https://acme.ravi.page/" + o.id })),
      recommendation: { optionId: "opus", text: "Preferência oculta" },
    });
    const sample = await fixture("D123", decision);
    guardOrigin();
    await reconcilePrivateDecisions(scope, sample.client);
    const modal = await openPresentation(sample)("origin");
    expect(modal?.callback_id).toBe("ravi_decision_answer_submit");
    const body = JSON.stringify(modal);
    expect(body).toContain(CHOICE.question);
    expect(body).toContain("plain_text_input");
    expect(body).not.toContain("ravi_decision_answer_choice");
    expect(body).not.toContain("acme.ravi.page");
    expect(body).not.toContain("Preferência oculta");
    expect(findDecisionCardForm(decision.id, "V-origin")?.visibleOptionIds).toEqual([]);
  });

  it("refuses an unrecorded option before the core and accepts the offered ID on the same form", async () => {
    const decision = await ask(await thread("D123"), "guard-proof", {
      ...CHOICE,
      options: [
        { ...CHOICE.options[0]!, label: "Consultar", fullText: "Consultar https://acme.ravi.page/restrito" },
        CHOICE.options[1]!,
      ],
    });
    guardOrigin();
    const sample = await fixture("D123", decision);
    await reconcilePrivateDecisions(scope, sample.client);
    const modal = await openPresentation(sample)("thread");
    expect(findDecisionCardForm(decision.id, "V-thread")?.visibleOptionIds).toEqual(["opus"]);
    getKnowledgeDb().query("DELETE FROM knowledge_guarded_sessions WHERE session_name=?").run(PARENT);
    const base = await daemonDeps();
    let calls = 0;
    const deps = {
      ...base,
      findForm: findDecisionCardForm,
      answer: (input: Parameters<typeof base.answer>[0]) => {
        calls++;
        return base.answer(input);
      },
    };
    const submit = (id: string) =>
      handleSlackDecisionAnswerSubmission(
        {
          provider: "slack",
          source: "slack.socket_mode",
          interactionType: "view_submission",
          accountId: INSTANCE,
          instanceId: INSTANCE,
          userId: "UOWNERA1",
          viewId: "V-thread",
          viewCallbackId: modal!.callback_id,
          viewPrivateMetadata: modal!.private_metadata,
          stateValues: { ravi_decision_answer_choice: { choice: { selected_option: { value: "n:" + id } } } },
        },
        deps,
      );
    expect(await submit("sonnet")).toEqual({ kind: "refused", reason: "invalid_choice" });
    expect(calls).toBe(0);
    expect(getDecision(decision.id)?.status).toBe("open");
    expect((await submit("opus"))?.kind).toBe("answered");
    expect(calls).toBe(1);
    expect(getDecision(decision.id)?.answerChoiceId).toBe("opus");
  });

  it("guards a private choice on both posts, even if the guard later expires", async () => {
    const origin = await thread("D123");
    const choice: DecisionChoice = {
      ...CHOICE,
      recommendation: { text: "Veja https://acme.ravi.page/recomendacao", optionId: "opus" },
      options: [
        { ...CHOICE.options[0]!, label: "Consultar", fullText: "Consultar https://acme.ravi.page/relatorio" },
        CHOICE.options[1]!,
      ],
    };
    const decision = await ask(origin, "guard", choice);
    guardOrigin();
    const { posts, edits, client } = await fixture("D123", decision);
    await reconcilePrivateDecisions(scope, client);
    expect(posts).toHaveLength(2);
    for (const post of posts) {
      expect(JSON.stringify(post)).not.toContain("acme.ravi.page");
      expect(JSON.stringify(post)).not.toContain("ravi_private_decision_1");
      expect(JSON.stringify(post)).toContain("ravi_private_decision_2");
    }
    const modal = await openPresentation({ decision, posts })("thread");
    expect(modal?.callback_id).toBe("ravi_decision_answer_submit");
    expect(JSON.stringify(modal)).not.toContain("acme.ravi.page");
    expect(JSON.stringify(modal)).not.toContain("Consultar");
    expect(JSON.stringify(modal)).toContain('"initial_option"');
    expect(JSON.stringify(modal)).toContain("n:opus");
    getKnowledgeDb().query("DELETE FROM knowledge_guarded_sessions WHERE session_name=?").run(PARENT);
    const deps = { ...(await daemonDeps()), findForm: findDecisionCardForm };
    const event = {
      provider: "slack",
      source: "slack.socket_mode",
      interactionType: "view_submission",
      accountId: INSTANCE,
      instanceId: INSTANCE,
      userId: "UOWNERA1",
      viewId: "V-thread",
      viewCallbackId: modal!.callback_id,
      viewPrivateMetadata: modal!.private_metadata,
      stateValues: { ravi_decision_answer_choice: { choice: { selected_option: { value: "n:sonnet" } } } },
    };
    expect((await handleSlackDecisionAnswerSubmission(event, deps))?.kind).toBe("refused");
    expect(getDecision(decision.id)?.status).toBe("open");
    answerDecisionRecord(decision.id, choice.options[0]!.fullText, undefined, undefined, "sonnet");
    await reconcilePrivateDecisions(scope, client);
    expect(edits).toHaveLength(1);
    expect(JSON.stringify(edits)).not.toContain("acme.ravi.page");
  });
  it("bounds missing bindings before send and refuses a detached private tap with a notice", async () => {
    const sample = await fixture("D123");
    const { decision, client, posts } = sample;
    const post: typeof client.postEphemeral = async (input) => {
      const result = await client.postEphemeral(input);
      expect(detachChatFromSession(decision.origin.sessionKey!, decision.origin.chatId!).detached).toBe(true);
      return result;
    };
    await reconcilePrivateDecisions(scope, { ...client, postEphemeral: post, postMessage: post });
    for (let i = 0; i < 6; i++) {
      due();
      await reconcilePrivateDecisions(scope, client);
    }
    expect(posts).toHaveLength(1);
    expect(states().find((r) => r.state === "failed")?.attempts).toBe(5);
    const notice = await openPresentation(sample)(posts[0]!.threadTs ? "thread" : "origin");
    expect(notice?.type).toBe("modal");
    expect(notice?.submit).toBeUndefined();
    expect(JSON.stringify(notice)).not.toContain(CHOICE.question);
  });
  it("never posts a re-asked revision selected before the claim", async () => {
    const { decision, client, posts } = await fixture("D123");
    const original = grantors.resolveVerifiedSenderOwner;
    const resolver = spyOn(grantors, "resolveVerifiedSenderOwner").mockImplementationOnce((input) => {
      const actor = original(input);
      askDecisionRecord(decision.origin, { key: decision.key, ask: "New?", ownerType: "human", ownerId: OWNER });
      return actor;
    });
    try {
      await reconcilePrivateDecisions(scope, client);
      expect(getDecision(decision.id)).toMatchObject({ revision: 2, status: "open", ownerId: OWNER });
      expect(posts).toHaveLength(0);
    } finally {
      resolver.mockRestore();
    }
  });
  for (const field of ["account_id", "instance_id"] as const)
    it("refuses a saved receipt with divergent " + field, async () => {
      const sample = await fixture("D123");
      await reconcilePrivateDecisions(scope, sample.client);
      runThreadMutation(getDb(), "UPDATE decision_presentations SET " + field + "='other' WHERE surface='origin'");
      expect(await openPresentation(sample)("origin")).toBeUndefined();
      answerDecisionRecord(sample.decision.id, "Sonnet", undefined, undefined, "sonnet");
      await reconcilePrivateDecisions(scope, sample.client);
      expect(sample.edits).toHaveLength(0);
      expect(states().find((r) => r.surface === "origin")?.state).toBe("sent");
    });
  it("checks the guard again after posting and still accepts the allowed preselection", async () => {
    const origin = await thread("D123");
    const choice: DecisionChoice = {
      ...CHOICE,
      options: [CHOICE.options[0]!, { ...CHOICE.options[1]!, fullText: "Opus https://acme.ravi.page/relatorio" }],
      recommendation: { text: "Opus", optionId: "opus" },
    };
    const decision = await ask(origin, "changed-guard", choice);
    const sample = await fixture("D123", decision);
    await reconcilePrivateDecisions(scope, sample.client);
    expect(JSON.stringify(sample.posts)).toContain("acme.ravi.page");
    guardOrigin();
    const { open } = await submitChoice(sample, "thread");
    expect(getDecision(decision.id)?.answerChoiceId).toBe("sonnet");
    expect(findDecisionCardForm(decision.id, "V-thread")?.visibleOptionIds).toEqual(["sonnet"]);
    expect((await open("origin"))?.submit).toBeUndefined();
  });
  it("withholds a protected question through guard expiry and DM closure", async () => {
    const origin = await thread("D123");
    const choice = { ...CHOICE, question: "Check https://acme.ravi.page/relatorio ?" };
    const decision = await ask(origin, "protected", choice);
    const sample = await fixture("D123", decision);
    guardOrigin();
    await reconcilePrivateDecisions(scope, sample.client);
    expect(sample.posts).toHaveLength(2);
    for (const post of sample.posts) {
      expect(JSON.stringify(post)).not.toContain("acme.ravi.page");
      expect(JSON.stringify(post)).not.toContain("actions");
    }
    const notice = await openPresentation(sample)("home");
    expect(notice?.type).toBe("modal");
    expect(notice?.submit).toBeUndefined();
    expect(JSON.stringify(notice)).not.toContain("acme.ravi.page");
    getKnowledgeDb().query("DELETE FROM knowledge_guarded_sessions WHERE session_name=?").run(PARENT);
    answerDecisionRecord(decision.id, "Sonnet", undefined, undefined, "sonnet");
    await reconcilePrivateDecisions(scope, sample.client);
    expect(sample.edits).toHaveLength(1);
    expect(JSON.stringify(sample.edits)).not.toContain("acme.ravi.page");
    expect(JSON.stringify(sample.edits)).not.toContain("Sonnet");
  });
  it("checks the sole container receipt, button position and current recipient", async () => {
    const { client, posts } = await fixture("D123");
    await reconcilePrivateDecisions(scope, client);
    const reply = posts.find((p) => p.threadTs)!;
    const button = (reply.blocks!.find((b) => b.type === "actions")!.elements as Record<string, string>[])[0]!;
    const payload = {
      type: "block_actions",
      user: { id: "UOWNERA1" },
      trigger_id: "trigger",
      actions: [button],
      container: { type: "message", channel_id: "D123", message_ts: reply.ts },
    };
    const click = (change = {}, account = scope) =>
      privateDecisionClick({ type: "interactive", payload: { ...payload, ...change } } as never, account);
    expect(click({})?.optionId).toBe("sonnet");
    const origins = await import("../../decisions/service.js");
    const load = origins.resolveDecisionThread;
    const binding = spyOn(origins, "resolveDecisionThread").mockImplementationOnce((origin) => {
      const actual = load(origin)!;
      return { ...actual, record: { ...actual.record, platformChatId: "D999" } };
    });
    const sender = spyOn(grantors, "resolveVerifiedSenderOwner");
    try {
      expect(click()).toBeNull();
      expect(sender).not.toHaveBeenCalled();
    } finally {
      sender.mockRestore();
      binding.mockRestore();
    }
    expect(click({ channel: { id: "D999" } })).toBeNull();
    expect(click({ message: { ts: ROOT_TS } })).toBeNull();
    for (const change of [{ type: "view" }, { channel_id: "D999" }, { message_ts: ROOT_TS }])
      expect(click({ container: { ...payload.container, ...change } })).toBeNull();
    expect(click({ actions: [{ ...button, action_id: "ravi_private_decision_2" }] })).toBeNull();
    expect(click({}, { ...scope, accountId: "other" })).toBeNull();
    expect(click({}, { ...scope, instanceAliases: ["other"] })).toBeNull();
    runThreadMutation(getDb(), "UPDATE decision_presentations SET state='unknown' WHERE surface='thread'");
    expect(click()).toBeNull();
    runThreadMutation(getDb(), "UPDATE decision_presentations SET state='sent' WHERE surface='thread'");
    runThreadMutation(getDb(), "DELETE FROM chat_participants WHERE contact_id=?", OWNER);
    expect(click()).toBeNull();
  });
  it("recovers only after definitive non-delivery and preserves Retry-After", async () => {
    const { client, posts } = await fixture("D123");
    const limited = new SlackWebApiClient({
      appToken: "test",
      botToken: "test",
      fetchImpl: (async () =>
        new Response(null, { status: 429, headers: { "Retry-After": "173" } })) as unknown as typeof fetch,
    });
    const start = Date.now();
    await reconcilePrivateDecisions(scope, {
      ...client,
      postEphemeral: (input) => limited.postEphemeral(input),
      postMessage: async () => {
        throw new SlackTransportError("chat.postMessage", "test", "ECONNREFUSED", new Error("offline"));
      },
    });
    expect(states().map((r) => r.state)).toEqual(["pending", "pending"]);
    expect(states()[1]!.next_attempt_at).toBeGreaterThanOrEqual(start + 173000);
    await reconcilePrivateDecisions(scope, client);
    expect(posts).toHaveLength(0);
    due();
    await Promise.all([reconcilePrivateDecisions(scope, client), reconcilePrivateDecisions(scope, client)]);
    expect(posts).toHaveLength(2);
    expect(states().map((r) => r.state)).toEqual(["sent", "sent"]);
  });
  it("does not spend a sixth post when a stale batch resumes after the fourth refusal", async () => {
    const { client, posts } = await fixture("D123");
    runThreadMutation(getDb(), "UPDATE decision_presentations SET attempts=3,next_attempt_at=1 WHERE surface='origin'");
    let attempts = 0;
    const limited = {
      ...client,
      postMessage: async () => {
        attempts++;
        throw new SlackApiError("chat.postMessage", "ratelimited");
      },
    };
    const expireDM = () =>
      runThreadMutation(getDb(), "UPDATE decision_presentations SET next_attempt_at=0 WHERE surface='origin'");
    await reconcilePrivateDecisions(scope, {
      ...limited,
      postEphemeral: async (input) => {
        await reconcilePrivateDecisions(scope, limited);
        expect(states()[0]!.attempts).toBe(4);
        expireDM();
        return client.postEphemeral(input);
      },
    });
    expect(attempts).toBe(1);
    await reconcilePrivateDecisions(scope, limited);
    expireDM();
    await reconcilePrivateDecisions(scope, limited);
    expect(states()[0]).toMatchObject({ attempts: 5, state: "failed" });
    expect(attempts).toBe(2);
    expect(posts).toHaveLength(1);
  });

  it("keeps HTTP posts without an explicit ok inconclusive through decisions show", async () => {
    const { decision } = await fixture("D123");
    let calls = 0;
    const client = new SlackWebApiClient({
      appToken: "test",
      botToken: "test",
      fetchImpl: (async () => Response.json(++calls === 1 ? {} : { error: "ratelimited" })) as unknown as typeof fetch,
    });
    await reconcilePrivateDecisions(scope, client);
    due();
    await reconcilePrivateDecisions(scope, client);
    expect(calls).toBe(2);
    expect(states().map((r) => r.state)).toEqual(["unknown", "unknown"]);
    const { DecisionsCommands } = await import("../../cli/commands/decisions.js");
    const shown = await runWithContext(caller(PARENT), () => new DecisionsCommands().show(decision.id, true));
    expect(shown.presentationSummary?.counts.unknown).toBe(2);
    expect(shown.presentationSummary?.guidance).toContain("Do not repost");
  });
  it("caps safe retries and never repeats an uncertain transport effect", async () => {
    const { client } = await fixture("D123");
    const calls = { dm: 0, thread: 0 };
    for (let i = 0; i < 7; i++) {
      due();
      await reconcilePrivateDecisions(scope, {
        ...client,
        postMessage: async () => {
          calls.dm++;
          throw new SlackTransportError(
            "chat.postMessage",
            "test",
            "ECONNREFUSED",
            new Error("offline"),
            "earlier effect",
          );
        },
        postEphemeral: async () => {
          calls.thread++;
          throw new SlackApiError("chat.postEphemeral", "ratelimited");
        },
      });
    }
    expect(calls).toEqual({ dm: 1, thread: 5 });
    expect(states().map((r) => r.state)).toEqual(["unknown", "failed"]);
  });
  it("never reclaims an expired post whose process stopped before storing its receipt", async () => {
    const { client, posts } = await fixture("D123");
    runThreadMutation(getDb(), "UPDATE decision_presentations SET state='sending', attempts=1, next_attempt_at=0");
    for (let i = 0; i < 3; i++) {
      due();
      await reconcilePrivateDecisions(scope, client);
      expect(states().map((row) => row.state)).toEqual(["unknown", "unknown"]);
    }
    expect(posts).toHaveLength(0);
  });
  for (const transport of ["socket", "gateway"] as const) {
    function start(client: object) {
      const processor = new SlackSocketModeService({
        accountId: INSTANCE,
        instanceId: INSTANCE,
        appToken: "app",
        botToken: "bot",
        getRouterConfig: () => ({}) as never,
        opsHomeRefreshIntervalMs: 0,
        webClient: {
          ...client,
          authTest: async () => ({ ok: true, user_id: "UBOT0001" }),
          openSocketConnection: async () => {
            throw new Error("fixture offline");
          },
        } as never,
      });
      const service =
        transport === "socket"
          ? processor
          : new SlackGatewayModeService({
              processor,
              claimUrl: "https://fixture.invalid",
              completionBaseUrl: "https://fixture.invalid",
              requestHeaders: {},
              fetchImpl: (async (_url: unknown, init: RequestInit) =>
                new Promise<Response>((_resolve, reject) =>
                  init.signal!.addEventListener("abort", () => reject(new Error("stopped"))),
                )) as unknown as typeof fetch,
            });
      service.start();
      service.start();
      return service;
    }
    for (const result of ["channel", "timestamp", "ignored write", "already closed"] as const) {
      it(transport + " proves the DM edit at the saved address only after durable closure — " + result, async () => {
        const { client, posts, edits, decision } = await fixture("D123");
        await reconcilePrivateDecisions(scope, client);
        const dm = posts.find((p) => !p.threadTs)!;
        answerDecisionRecord(decision.id, "fixture");
        if (result === "ignored write")
          getDb().exec(
            "CREATE TEMP TRIGGER skip_close BEFORE UPDATE OF state ON decision_presentations WHEN NEW.state='closed' AND OLD.editable=1 BEGIN SELECT RAISE(IGNORE); END",
          );
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        const updateMessage: typeof client.updateMessage = async (input) => {
          const receipt = await client.updateMessage(input);
          await gate;
          if (result === "channel") return { ...receipt, channel: "D999" };
          if (result === "timestamp") return { ...receipt, ts: ROOT_TS, messageId: ROOT_TS };
          if (result === "already closed")
            runThreadMutation(getDb(), "UPDATE decision_presentations SET state='closed' WHERE editable=1");
          return receipt;
        };
        const service = start({ ...client, updateMessage });
        const proven = result === "already closed";
        try {
          for (let i = 0; i < 100 && !edits.length; i++) await sleep(10);
          expect(edits).toHaveLength(1);
          const draining = service.requestDrain(2000);
          release();
          if (proven) await draining;
          else await expect(draining).rejects.toThrow("WORK_DRAIN_UNPROVEN");
          expect(states()[0]!.state).toBe(proven ? "closed" : "sent");
        } finally {
          release();
          if (result === "ignored write") getDb().exec("DROP TRIGGER skip_close");
          if (proven) await service.stop();
          else await expect(service.stop()).rejects.toThrow("WORK_DRAIN_UNPROVEN");
        }
        for (let i = 0; i < 2; i++) {
          due();
          await reconcilePrivateDecisions(scope, client);
        }
        expect(states().map((r) => r.state)).toEqual(["closed", "closed"]);
        expect(edits).toHaveLength(proven ? 1 : 2);
        for (const edit of edits) expect(edit).toMatchObject({ channel: dm.channel, ts: dm.ts });
        expect(posts).toHaveLength(2);
      });
    }
    for (const failure of ["lost", "incomplete", "not persisted"]) {
      it(transport + " refuses a drain proof for a receipt " + failure + " before the deadline", async () => {
        const { client, posts } = await fixture("D123");
        if (failure === "not persisted")
          getDb().exec(
            "CREATE TEMP TRIGGER skip_receipt BEFORE UPDATE OF state ON decision_presentations WHEN NEW.state='sent' BEGIN SELECT RAISE(IGNORE); END",
          );
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        const post: typeof client.postMessage = async (input) => {
          const result = await client.postMessage(input);
          await gate;
          if (failure === "lost") throw new Error("missing reply");
          return failure === "incomplete" ? { ...result, messageId: "" } : result;
        };
        const service = start({ ...client, postMessage: post, postEphemeral: post });
        try {
          for (let i = 0; i < 100 && !posts.length; i++) await sleep(10);
          expect(posts).toHaveLength(1);
          const draining = service.requestDrain(2000);
          release();
          await expect(draining).rejects.toThrow("WORK_DRAIN_UNPROVEN");
          expect(
            states()
              .map((r) => r.state)
              .sort(),
          ).toEqual(["pending", "unknown"]);
          expect(posts).toHaveLength(1);
        } finally {
          release();
          if (failure === "not persisted") getDb().exec("DROP TRIGGER skip_receipt");
          await expect(service.stop()).rejects.toThrow("WORK_DRAIN_UNPROVEN");
        }
        expect(() => service.start()).toThrow("WORK_DRAIN_ADMISSION_CLOSED");
        due();
        await reconcilePrivateDecisions(scope, client);
        expect(posts).toHaveLength(2);
        expect(posts.filter((p) => p.threadTs)).toHaveLength(1);
        expect(
          states()
            .map((r) => r.state)
            .sort(),
        ).toEqual(["sent", "unknown"]);
      });
    }
    it(transport + " keeps the second surface running after losing a receipt before drain", async () => {
      const { client, posts } = await fixture("D123");
      const service = start({
        ...client,
        postEphemeral: async (input: Parameters<typeof client.postEphemeral>[0]) => {
          await client.postEphemeral(input);
          throw new Error("lost");
        },
      });
      for (let i = 0; i < 100 && posts.length < 2; i++) await sleep(10);
      await expect(service.stop()).rejects.toThrow("WORK_DRAIN_UNPROVEN");
      due();
      await reconcilePrivateDecisions(scope, client);
      expect(posts).toHaveLength(2);
      expect(states().map((r) => r.state)).toEqual(["sent", "unknown"]);
    });
    it(transport +
      " delivers without inbound events and reconciles the original DM after Home submission", async () => {
      const sample = await fixture("D123");
      const { client, posts, edits } = sample;
      runThreadMutation(
        getDb(),
        "UPDATE slack_thread_lifecycle SET source='inbound',initial_prompt=NULL WHERE request_id=?",
        REQUEST,
      );
      const service = start(client);
      try {
        for (let i = 0; i < 100 && posts.length < 2; i++) await sleep(10);
        expect(posts).toHaveLength(2);
        await submitChoice(sample, "home");
        for (let i = 0; i < 140 && !edits.length; i++) await sleep(50);
        expect(edits).toHaveLength(1);
        expect(edits[0]).toMatchObject({ channel: "D123", ts: posts.find((p) => !p.threadTs)!.ts });
        expect(JSON.stringify(edits)).toContain("Decisão respondida · Sonnet");
        expect(posts).toHaveLength(2);
      } finally {
        await service.stop();
      }
    }, 12000);
    if (transport === "gateway") {
      it("clears the single decision interval on each Gateway stop", async () => {
        const { client } = await fixture("D123");
        const created = spyOn(globalThis, "setInterval");
        const cleared = spyOn(globalThis, "clearInterval");
        try {
          const service = start(client);
          await service.stop();
          service.start();
          await service.stop();
          const timers = created.mock.results.map((result) => result.value);
          expect(timers).toHaveLength(2);
          for (const timer of timers) expect(cleared).toHaveBeenCalledWith(timer);
        } finally {
          created.mockRestore();
          cleared.mockRestore();
        }
      });
    }
    it(transport + " drains the admitted receipt and leaves the next post pending", async () => {
      const { client, posts } = await fixture("D123");
      let release!: () => void;
      const suspended = new Promise<void>((resolve) => {
        release = resolve;
      });
      const slow: typeof client.postMessage = async (input) => {
        const result = await client.postMessage(input);
        await suspended;
        return result;
      };
      const service = start({ ...client, postMessage: slow, postEphemeral: slow });
      let done = false;
      try {
        for (let i = 0; i < 100 && !posts.length; i++) await sleep(10);
        expect(posts).toHaveLength(1);
        const drain = service.requestDrain(2000).then(() => {
          done = true;
        });
        await sleep(30);
        expect(done).toBe(false);
        expect(() => service.start()).toThrow("WORK_DRAIN_ADMISSION_CLOSED");
        release();
        await drain;
        if (transport === "gateway") expect(() => service.start()).toThrow("WORK_DRAIN_ADMISSION_CLOSED");
        expect(
          states()
            .map((r) => r.state)
            .sort(),
        ).toEqual(["pending", "sent"]);
        expect(posts).toHaveLength(1);
      } finally {
        release();
        await service.stop();
      }
      // Socket Mode gets a fresh runner. Gateway restarts the same processor after a complete stop.
      const restarted = transport === "gateway" ? service : start(client);
      try {
        restarted.start();
        for (let i = 0; i < 100 && posts.length < 2; i++) await sleep(10);
        expect(posts).toHaveLength(2);
      } finally {
        await restarted.stop();
      }
      expect(states().map((row) => row.state)).toEqual(["sent", "sent"]);
    });
  }
});
