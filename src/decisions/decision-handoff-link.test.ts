import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { seedDecisionOwner } from "../test/decision-owner.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { runWithContext, type ToolContext } from "../cli/context.js";
import { dbUpsertChat, dbUpsertChatMessage, getDb } from "../router/router-db.js";
import { getOrCreateSession, getSession } from "../router/index.js";
import { createSlackThreadLifecycle, markSlackThreadRootDelivered } from "../channels/slack/thread-lifecycle-store.js";
import { finalizeSlackThreadCreation } from "../channels/slack/thread-lifecycle.js";
import {
  acknowledgeChildHandoffs,
  acknowledgeHandoffById,
  declareHandoff,
  HANDOFF_KINDS_ANSWERED_BY_MESSAGE,
} from "../handoffs/service.js";
import { getHandoff } from "../handoffs/store.js";
import { describeHandoff } from "../handoffs/reconcile.js";
import {
  answerDecision,
  askDecision,
  askDecisionForWait,
  decisionHistory,
  decisionKeyForWait,
  resolveDecisionAnswerSource,
  resolveDecisionOrigin,
  resolveDecisionWaitRef,
  assertRedundantDecisionWait,
  DecisionWaitNotRecorded,
  recordDecisionWait,
} from "./service.js";
import { askDecisionRecord, decisionRetirement, getDecision, listDecisions } from "./store.js";
import {
  decisionDeliveries,
  decisionQuestionNotice,
  reconcileDecisionDeliveries,
  type DecisionDeliveryDeps,
} from "./delivery.js";
import { findContactsByTag } from "../contacts.js";
import { runThreadMutation } from "../threads/schema-fence.js";
import { formatDecisionQuestion } from "./question.js";
import { listHandoffs } from "../handoffs/store.js";
import type { DecisionOrigin } from "./types.js";

let state: string | null = null;
beforeEach(async () => {
  state = await createIsolatedRaviState("ravi-decision-handoff-");
  seedDecisionOwner();
});
afterEach(async () => {
  await cleanupIsolatedRaviState(state);
  state = null;
});

const OWNER = "contact-owner";
const PARENT = "decision-parent";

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

async function thread(suffix = "1"): Promise<DecisionOrigin> {
  getOrCreateSession(PARENT, "main", state!, { name: PARENT, chatType: "channel" });
  const root = dbUpsertChat({
    channel: "slack",
    instanceId: "fixture-slack",
    platformChatId: "C123",
    chatType: "channel",
  });
  const id = `thread-link-${suffix}`;
  createSlackThreadLifecycle({
    requestId: id,
    parentSessionKey: PARENT,
    parentSessionName: PARENT,
    accountId: "fixture-slack",
    instanceId: "fixture-slack",
    platformChatId: "C123",
    rootCanonicalChatId: root.id,
    initialPrompt: "Decide\nA thread that waits for a decision.",
  });
  markSlackThreadRootDelivered({
    requestId: id,
    providerThreadId: `1713000000.000${suffix.padStart(3, "0")}`,
    canonicalRootMessageId: `root-${suffix}`,
  });
  const result = await finalizeSlackThreadCreation(id, { publishPrompt: async () => {}, publishEvent: async () => {} });
  return resolveDecisionOrigin(undefined, result.childSessionName!);
}

/** A thread asks through `report --awaiting decision`: decision first, then the wait pointing at it. */
async function waitOnDecision(origin: DecisionOrigin, ref: string | null, question: string) {
  const decision = await runWithContext(caller(origin.sessionKey!), () =>
    askDecisionForWait(origin.sessionKey!, ref, question, { ownerContactIds: () => [OWNER] }),
  );
  const handoff = await declareHandoff({
    childSessionKey: origin.sessionKey!,
    parentSessionKey: PARENT,
    kind: "decision",
    ref,
    note: question,
    decisionId: decision.id,
  });
  return { decision, handoff };
}

/** `report --awaiting decision` through the path the command takes: question and wait in one write. */
async function report(origin: DecisionOrigin, ref: string | null, question: string, observedOpen?: readonly string[]) {
  return runWithContext(caller(origin.sessionKey!), () =>
    recordDecisionWait(
      {
        childSessionKey: origin.sessionKey!,
        parentSessionKey: PARENT,
        kind: "decision",
        ref,
        note: question,
        ...(observedOpen ? { observedOpen } : {}),
        now: Date.now(),
      },
      { text: question, choice: null },
      { ownerContactIds: () => [OWNER] },
    ),
  );
}

/** Everything a late report must leave as it was on a decision: its text, revision, history and deliveries. */
function decisionState(id: string) {
  const decision = getDecision(id)!;
  return {
    status: decision.status,
    ask: decision.ask,
    revision: decision.revision,
    ownerType: decision.ownerType,
    history: decisionHistory(id).map((entry) => entry.type),
    deliveries: decisionDeliveries(id).map((delivery) => delivery.id),
  };
}

function ownerChat() {
  return dbUpsertChat({ channel: "slack", instanceId: "fixture-slack", platformChatId: "D-owner", chatType: "dm" });
}

function message(input: {
  providerMessageId: string;
  actorType: string;
  contactId?: string;
  agentId?: string;
  chatId?: string;
  providerTimestamp?: number;
  text?: string;
}) {
  const chat = input.chatId ? { id: input.chatId } : ownerChat();
  return dbUpsertChatMessage({
    chatId: chat.id,
    channel: "slack",
    instanceId: "fixture-slack",
    providerMessageId: input.providerMessageId,
    providerTimestamp: input.providerTimestamp ?? null,
    rawChatId: "D-owner",
    actorType: input.actorType,
    contactId: input.contactId ?? null,
    agentId: input.agentId ?? null,
    content: { text: input.text ?? "ok, pode seguir" },
  }).message;
}

describe("decision waits are recorded decisions", () => {
  it("a decision wait records the question owned by the single owner; the same ref updates the same decision", async () => {
    const origin = await thread();
    const first = await waitOnDecision(origin, "rapha-grant", "Dar permissão ao Rapha?");
    expect(first.decision.ownerType).toBe("human");
    expect(first.decision.ownerId).toBe(OWNER);
    expect(first.decision.blocks).toBe(true);
    expect(first.decision.key).toBe("rapha-grant");
    expect(first.handoff.decisionId).toBe(first.decision.id);
    expect(getHandoff(first.handoff.id)?.decisionId).toBe(first.decision.id);

    const again = await waitOnDecision(origin, "rapha-grant", "Dar permissão ao Rapha só no cassia-omie?");
    expect(again.decision.id).toBe(first.decision.id);
    expect(getDecision(first.decision.id)?.revision).toBe(2);
  });

  it("a wait asked with the old flags stays text: asked again the same, its revision and deliveries are unchanged", async () => {
    const origin = await thread();
    const text = formatDecisionQuestion({
      question: "Qual modo?",
      options: ["vinculado", "conversa"],
      recommendation: "vinculado",
    });
    const ask = () =>
      runWithContext(caller(origin.sessionKey!), () =>
        askDecisionForWait(origin.sessionKey!, "modo", text, { ownerContactIds: () => [OWNER], choice: null }),
      );
    const first = await ask();
    expect(getDecision(first.id)?.choice).toBeNull();
    const deliveries = () =>
      getDb().query("SELECT id FROM decision_deliveries WHERE decision_id=?").all(first.id).length;
    const before = deliveries();
    const again = await ask();
    expect(again.id).toBe(first.id);
    expect(getDecision(first.id)?.revision).toBe(first.revision);
    expect(getDecision(first.id)?.choice).toBeNull();
    expect(deliveries()).toBe(before);
  });

  it("a wait asked with --options records its choices as data: the card offers one button each, all confirmed by the owner", async () => {
    const { decisionWaitQuestion } = await import("./question.js");
    const { decisionCardDecisions } = await import("./card-view.js");
    const { askDecisionForSettledWait } = await import("./service.js");
    const origin = await thread();
    const settled = (options: string[]) =>
      decisionWaitQuestion({ report: "relatório longo", ask: "Qual cor usamos no teste?", options, recommend: "roxo" });
    const record = (options: string[]) =>
      runWithContext(caller(origin.sessionKey!), () =>
        askDecisionForSettledWait(origin.sessionKey!, "cor", settled(options), { ownerContactIds: () => [OWNER] }),
      );
    const card = (id: string) => decisionCardDecisions([getDecision(id)!])[0]!;
    // One choice: plain text, as before; the card offers the form only.
    const text = await record(["roxo"]);
    expect(getDecision(text.id)?.ask).toBe("Qual cor usamos no teste?\nOpções:\n- roxo\nRecomendação: roxo");
    expect(getDecision(text.id)?.choice).toBeNull();
    expect(card(text.id).options).toBeUndefined();
    // Asked again with three choices: the same decision gains them as a new revision, one button each.
    const buttons = await record(["roxo", "azul", "verde"]);
    expect(buttons.id).toBe(text.id);
    expect(getDecision(buttons.id)?.revision).toBe(text.revision + 1);
    expect(getDecision(buttons.id)?.ask).toBe(
      "Qual cor usamos no teste?\nOpções:\n- roxo\n- azul\n- verde\nRecomendação: roxo",
    );
    expect(
      card(buttons.id).options!.map((option) => [
        option.id,
        option.label,
        option.needsConfirmation,
        option.recommended,
      ]),
    ).toEqual([
      ["o1", "roxo", true, true],
      ["o2", "azul", true, undefined],
      ["o3", "verde", true, undefined],
    ]);
  });

  it("a decision a report opens never records an option with risk none, whatever form the report used", async () => {
    const { decisionWaitQuestion } = await import("./question.js");
    const { askDecisionForSettledWait } = await import("./service.js");
    const { decisionCardDecisions } = await import("./card-view.js");
    const origin = await thread();
    const json = (kind: "single" | "yes_no", risks: string[]) =>
      JSON.stringify({
        kind,
        question: "Faço?",
        options: risks.map((risk, index) => ({ id: `x${index}`, label: `opção ${index}`, risk })),
      });
    const forms = [
      { ask: "Faço?", options: ["sim", "não"] },
      { choiceJson: json("single", ["none", "none"]) },
      { choiceJson: json("yes_no", ["none", "none"]) },
      { choiceJson: json("single", ["none", "irreversible", "unknown"]) },
      { choiceJson: json("single", ["none", "none", "none", "none", "none", "none"]) },
    ];
    for (const [index, form] of forms.entries()) {
      const settled = decisionWaitQuestion({ report: "relatório", ...form });
      const decision = await runWithContext(caller(origin.sessionKey!), () =>
        askDecisionForSettledWait(origin.sessionKey!, `forma-${index}`, settled, { ownerContactIds: () => [OWNER] }),
      );
      const stored = getDecision(decision.id)!;
      expect(stored.ask).toBe(settled.text);
      const risks = stored.choice!.options.map((option) => option.risk);
      expect(risks).not.toContain("none");
      // Only `none` changes: an irreversible option keeps its risk and its mark in the text.
      expect(risks).toEqual(
        settled.choice!.options.map((option) => (option.risk === "none" ? "unknown" : option.risk)),
      );
      expect(decisionCardDecisions([stored])[0]!.options!.every((option) => option.needsConfirmation)).toBe(true);
    }
  });

  it("a decision wait keeps the structured choice; asked again with other options it is a new revision carrying them", async () => {
    const { formatDecisionChoice } = await import("./question.js");
    type Choice = import("./question.js").DecisionChoice;
    const origin = await thread();
    const question = { question: "Qual modo?", options: ["vinculado", "conversa"], recommendation: "vinculado" };
    const choice: Choice = {
      kind: "single",
      question: "Qual modo?",
      options: [
        { id: "o1", label: "vinculado", fullText: "vinculado", risk: "unknown" },
        { id: "o2", label: "conversa", fullText: "conversa", risk: "unknown" },
      ],
      recommendation: { text: "vinculado", optionId: null },
    };
    const ask = (c: typeof choice) =>
      runWithContext(caller(origin.sessionKey!), () =>
        askDecisionForWait(origin.sessionKey!, "modo", formatDecisionChoice(c), {
          ownerContactIds: () => [OWNER],
          choice: c,
        }),
      );
    const first = await ask(choice);
    expect(getDecision(first.id)?.ask).toBe(formatDecisionQuestion(question));
    expect(getDecision(first.id)?.choice).toEqual(choice);
    const again = await ask(choice);
    expect(getDecision(again.id)?.revision).toBe(first.revision);
    const other = {
      ...choice,
      options: [...choice.options, { id: "o3", label: "nenhum", fullText: "nenhum", risk: "unknown" as const }],
    };
    const changed = await ask(other);
    expect(changed.id).toBe(first.id);
    expect(getDecision(first.id)?.revision).toBe(first.revision + 1);
    expect(getDecision(first.id)?.choice?.options.map((option) => option.id)).toEqual(["o1", "o2", "o3"]);
  });

  it("keeps a historical unlinked wait unchanged when its input fails current report validation", async () => {
    const { decisionWaitQuestion, formatDecisionChoice } = await import("./question.js");
    const origin = await thread();
    const choice = {
      kind: "single" as const,
      question: "Qual cor?",
      options: ["Azul", "Verde"].map((label, i) => ({
        id: "o" + i,
        label,
        fullText: label,
        risk: "unknown" as const,
      })),
      recommendation: { text: "Azul por contraste", optionId: null },
    };
    const original = await runWithContext(caller(origin.sessionKey!), () =>
      askDecisionForWait(origin.sessionKey!, "color", formatDecisionChoice(choice), {
        ownerContactIds: () => [OWNER],
        choice,
      }),
    );
    const before = getDecision(original.id);
    const history = decisionHistory(original.id);
    const deliveries = decisionDeliveries(original.id);
    expect(before?.choice).toEqual(choice);
    expect(() => decisionWaitQuestion({ report: "retry", choiceJson: JSON.stringify(choice) })).toThrow(
      "recommendation.optionId",
    );
    expect(() =>
      decisionWaitQuestion({
        report: "retry",
        ask: choice.question,
        options: choice.options.map((o) => o.fullText),
        recommend: choice.recommendation.text,
      }),
    ).toThrow("--recommend");
    expect(getDecision(original.id)).toEqual(before);
    expect(decisionHistory(original.id)).toEqual(history);
    expect(decisionDeliveries(original.id)).toEqual(deliveries);
  });

  it("several owners and no caller among them refuses the question instead of leaving it without an owner", async () => {
    const origin = await thread();
    await expect(
      runWithContext(caller(origin.sessionKey!), () =>
        askDecisionForWait(origin.sessionKey!, null, "Pergunta?", { ownerContactIds: () => ["a", "b"] }),
      ),
    ).rejects.toMatchObject({ code: "DECISION_OWNER_AMBIGUOUS" });
    expect(listDecisions({ type: "thread", id: origin.id })).toEqual([]);
  });

  it("a message to the thread does not close a recorded decision wait; a legacy decision wait still closes by message", async () => {
    const origin = await thread();
    const { handoff } = await waitOnDecision(origin, null, "Pergunta?");
    await acknowledgeChildHandoffs(
      origin.sessionKey!,
      "parent sent instructions",
      Date.now(),
      HANDOFF_KINDS_ANSWERED_BY_MESSAGE,
    );
    expect(getHandoff(handoff.id)?.status).toBe("open");

    const other = await thread("2");
    const legacy = await declareHandoff({
      childSessionKey: other.sessionKey!,
      parentSessionKey: PARENT,
      kind: "decision",
      note: "Sem decision registrada",
    });
    await acknowledgeChildHandoffs(
      other.sessionKey!,
      "parent sent instructions",
      Date.now(),
      HANDOFF_KINDS_ANSWERED_BY_MESSAGE,
    );
    expect(getHandoff(legacy.id)?.status).toBe("acknowledged");
  });

  it("the recorded answer closes exactly the wait that asked it", async () => {
    const origin = await thread();
    const other = await thread("2");
    const asked = await waitOnDecision(origin, "x", "Pergunta A?");
    const untouched = await waitOnDecision(other, "x", "Pergunta B?");
    const answered = await runWithContext(caller(PARENT), () => answerDecision(asked.decision.id, "Sim"));
    expect(answered.status).toBe("answered");
    const closed = getHandoff(asked.handoff.id)!;
    expect(closed.status).toBe("acknowledged");
    expect(closed.ackReason).toBe(`decision answered: ${asked.decision.id}`);
    expect(getHandoff(untouched.handoff.id)?.status).toBe("open");
  });

  it("the wait line names the decision id to answer", async () => {
    const origin = await thread();
    const { handoff, decision } = await waitOnDecision(origin, null, "Pergunta?");
    expect(describeHandoff(handoff, "thread", Date.now())).toContain(`decisão ${decision.id}`);
  });
});

describe("answer provenance comes from a person's stored message", () => {
  it("records the owner's message, by internal or provider id", async () => {
    const origin = await thread();
    const { decision } = await waitOnDecision(origin, null, "Pergunta?");
    const text = `${decision.id}: sim, pode seguir`;
    const msg = message({ providerMessageId: "1795720122.922989", actorType: "contact", contactId: OWNER, text });
    const expected = { contactId: OWNER, messageId: msg.id, excerpt: text };
    expect(resolveDecisionAnswerSource(decision, msg.id)).toMatchObject(expected);
    expect(resolveDecisionAnswerSource(decision, "1795720122.922989")).toMatchObject(expected);
    const answered = await runWithContext(caller(PARENT), () =>
      answerDecision(decision.id, "Sim", "luis", "1795720122.922989"),
    );
    expect(answered.answeredBy).toBe(
      `${PARENT} [answerer:parent] (for luis [source contact:${OWNER} message:${msg.id}])`,
    );
    const sourceRow = getDb()
      .query("SELECT snapshot_json AS s FROM decision_history WHERE decision_id=? AND type='answer-source'")
      .get(decision.id) as { s: string };
    expect(JSON.parse(sourceRow.s)).toEqual({ decisionId: decision.id, ...expected });
    expect(getDecision(decision.id)).toMatchObject({ sourceMessageId: msg.id, sourceExcerpt: text });
  });

  it("refuses an agent's message, another person's message and an unknown id, and records nothing", async () => {
    const origin = await thread();
    const { decision, handoff } = await waitOnDecision(origin, null, "Pergunta?");
    const agentMsg = message({ providerMessageId: "m-agent", actorType: "agent", agentId: "main" });
    const strangerMsg = message({ providerMessageId: "m-stranger", actorType: "contact", contactId: "contact-other" });
    // One code and one text for every refusal: a caller cannot tell a missing message from someone else's.
    const refusals = [agentMsg.id, strangerMsg.id, "nope", "   "].map((ref) => {
      try {
        resolveDecisionAnswerSource(decision, ref, "ok");
        return null;
      } catch (error) {
        return { code: (error as { code?: string }).code, message: (error as Error).message };
      }
    });
    expect(new Set(refusals.map((r) => JSON.stringify(r))).size).toBe(1);
    expect(refusals[0]?.code).toBe("DECISION_SOURCE_NOT_OWNER");
    await expect(
      runWithContext(caller(PARENT), () => answerDecision(decision.id, "Sim", undefined, "")),
    ).rejects.toMatchObject({ code: "DECISION_SOURCE_NOT_OWNER" });
    await expect(
      runWithContext(caller(PARENT), () => answerDecision(decision.id, "Sim", undefined, strangerMsg.id)),
    ).rejects.toMatchObject({ code: "DECISION_SOURCE_NOT_OWNER" });
    expect(getDecision(decision.id)?.status).toBe("open");
    expect(getHandoff(handoff.id)?.status).toBe("open");
    expect(getDb().query("SELECT count(*) AS n FROM decision_history WHERE type='answered'").get()).toEqual({ n: 0 });
  });
});

describe("a retired wait retires its question", () => {
  it("a wait replaced by a newer report supersedes its open decision, which no longer blocks the thread", async () => {
    const origin = await thread();
    const asked = await waitOnDecision(origin, "deploy", "Faço o deploy?");
    await declareHandoff({
      childSessionKey: origin.sessionKey!,
      parentSessionKey: PARENT,
      kind: "instruction",
      note: "Deploy cancelado; aguardo instrução",
    });
    expect(getDecision(asked.decision.id)?.status).toBe("superseded");
    expect(decisionRetirement(getDecision(asked.decision.id)!)).toBe("replaced");
    const pending = getDb()
      .query(
        "SELECT count(*) AS n FROM decision_deliveries WHERE decision_id=? AND kind='question' AND status='pending'",
      )
      .get(asked.decision.id) as { n: number };
    expect(pending.n).toBe(0);
    expect(
      getDb().query("SELECT count(*) AS n FROM decisions WHERE origin_id=? AND status='open'").get(origin.id),
    ).toEqual({ n: 0 });
  });

  it("a child close retires the question without deriving its disposition from the reason", async () => {
    const origin = await thread();
    const { decision } = await waitOnDecision(origin, "closed", "Continuar?");
    await acknowledgeChildHandoffs(origin.sessionKey!, "wait superseded by text");
    const retired = getDecision(decision.id)!;
    expect(retired.answeredAt).toBeNull();
    expect(decisionRetirement(retired)).toBe("closed");
  });

  it("asking the same decision again keeps it open; an explicit ack retires it; an answer is never retired", async () => {
    const origin = await thread();
    const first = await waitOnDecision(origin, "deploy", "Faço o deploy?");
    const again = await waitOnDecision(origin, "deploy", "Faço o deploy hoje?");
    expect(again.decision.id).toBe(first.decision.id);
    expect(getDecision(first.decision.id)?.status).toBe("open");
    await acknowledgeHandoffById(again.handoff.id, "parent handled it");
    expect(getDecision(first.decision.id)?.status).toBe("superseded");
    expect(decisionRetirement(getDecision(first.decision.id)!)).toBe("acknowledged");

    const other = await thread("2");
    const answeredWait = await waitOnDecision(other, null, "Pergunta?");
    await runWithContext(caller(PARENT), () => answerDecision(answeredWait.decision.id, "Sim"));
    await acknowledgeHandoffById(answeredWait.handoff.id, "late ack");
    expect(getDecision(answeredWait.decision.id)?.status).toBe("answered");
  });

  it("no owner refuses the question; a stored decision with no human owner still cannot take a message", async () => {
    const origin = await thread();
    await expect(
      runWithContext(caller(origin.sessionKey!), () =>
        askDecisionForWait(origin.sessionKey!, null, "Pergunta?", { ownerContactIds: () => [] }),
      ),
    ).rejects.toMatchObject({ code: "DECISION_NO_OWNER" });
    const owned = await runWithContext(caller(origin.sessionKey!), () =>
      askDecisionForWait(origin.sessionKey!, null, "Pergunta?", { ownerContactIds: () => [OWNER] }),
    );
    const decision = { ...owned, ownerType: "unassigned" as const, ownerId: null };
    const msg = message({ providerMessageId: "m-any", actorType: "contact", contactId: OWNER });
    expect(() => resolveDecisionAnswerSource(decision, msg.id)).toThrow(
      expect.objectContaining({ code: "DECISION_SOURCE_NOT_OWNER" }),
    );
  });

  it("a free-text label cannot imitate the verified source marker", async () => {
    const origin = await thread();
    const { decision } = await waitOnDecision(origin, null, "Pergunta?");
    const answered = await runWithContext(caller(PARENT), () =>
      answerDecision(decision.id, "Sim", "x [source contact:fake message:fake]"),
    );
    expect(answered.answeredBy).not.toContain("[source");
    expect(
      getDb()
        .query("SELECT count(*) AS n FROM decision_history WHERE decision_id=? AND type='answer-source'")
        .get(decision.id),
    ).toEqual({ n: 0 });
  });
});

describe("the source is tied to the question's time and chat", () => {
  it("refuses an owner message written before the question, or in a group that is not the decision's chat", async () => {
    const origin = await thread();
    const { decision } = await waitOnDecision(origin, null, "Pergunta?");
    const old = message({
      providerMessageId: "m-old",
      actorType: "contact",
      contactId: OWNER,
      providerTimestamp: decision.askedAt - 60_000,
    });
    const group = dbUpsertChat({
      channel: "slack",
      instanceId: "fixture-slack",
      platformChatId: "C-group",
      chatType: "group",
    });
    const inGroup = message({ providerMessageId: "m-group", actorType: "contact", contactId: OWNER, chatId: group.id });
    expect(() => resolveDecisionAnswerSource(decision, old.id, "ok")).toThrow(
      expect.objectContaining({ code: "DECISION_SOURCE_BEFORE_QUESTION" }),
    );
    expect(() => resolveDecisionAnswerSource(decision, inGroup.id, "ok")).toThrow(
      expect.objectContaining({ code: "DECISION_SOURCE_NOT_OWNER" }),
    );
  });

  it("accepts an owner message in the decision's own chat, and a provider id repeated in an ineligible chat", async () => {
    const origin = await thread();
    const { decision } = await waitOnDecision(origin, null, "Pergunta?");
    const inThread = message({
      providerMessageId: "m-thread",
      actorType: "contact",
      contactId: OWNER,
      chatId: origin.chatId!,
    });
    expect(resolveDecisionAnswerSource(decision, inThread.id, "pode seguir").messageId).toBe(inThread.id);
    const owners = message({ providerMessageId: "shared-ts", actorType: "contact", contactId: OWNER });
    const group = dbUpsertChat({
      channel: "slack",
      instanceId: "fixture-slack",
      platformChatId: "C-other",
      chatType: "group",
    });
    message({ providerMessageId: "shared-ts", actorType: "contact", contactId: "someone", chatId: group.id });
    expect(resolveDecisionAnswerSource(decision, "shared-ts", "pode seguir").messageId).toBe(owners.id);
  });

  it("accepts the owner's answer written in a thread of their DM, by Ravi id and by the Slack id (27/11 case)", async () => {
    const origin = await thread();
    const { decision } = await waitOnDecision(origin, null, "Pergunta?");
    ownerChat();
    // The 27/11 shape: the DM thread is its own chat, `<dm>#<thread ts>`, of type thread.
    const dmThread = dbUpsertChat({
      channel: "slack",
      instanceId: "fixture-slack",
      platformChatId: "D-owner#1795807146.082739",
      chatType: "thread",
    });
    const answer = message({
      providerMessageId: "1795807404.718439",
      actorType: "contact",
      contactId: OWNER,
      chatId: dmThread.id,
      text: "1 sim, 2 vinculado, 3 ok",
    });
    expect(resolveDecisionAnswerSource(decision, answer.id, "2 vinculado").messageId).toBe(answer.id);
    expect(resolveDecisionAnswerSource(decision, "1795807404.718439", "2 vinculado").messageId).toBe(answer.id);
    // The DM thread is eligible in the query itself: more ineligible repeats than the row limit do not hide it.
    for (let i = 0; i < 25; i += 1) {
      const group = dbUpsertChat({
        channel: "slack",
        instanceId: "fixture-slack",
        platformChatId: `C-many-${i}`,
        chatType: "group",
      });
      message({ providerMessageId: "repeat-ts", actorType: "contact", contactId: OWNER, chatId: group.id });
    }
    const late = message({
      providerMessageId: "repeat-ts",
      actorType: "contact",
      contactId: OWNER,
      chatId: dmThread.id,
      text: "2 vinculado",
    });
    expect(resolveDecisionAnswerSource(decision, "repeat-ts", "2 vinculado").messageId).toBe(late.id);
    // A DM thread stored before its root DM row is known as one by the parent kind the channel adapter records.
    const orphanThread = dbUpsertChat({
      channel: "slack",
      instanceId: "fixture-slack",
      platformChatId: "D-new#1795807999.000001",
      chatType: "thread",
      metadata: { parentChatType: "dm" },
    });
    const orphanAnswer = message({
      providerMessageId: "m-orphan-thread",
      actorType: "contact",
      contactId: OWNER,
      chatId: orphanThread.id,
      text: "2 vinculado",
    });
    expect(resolveDecisionAnswerSource(decision, "m-orphan-thread", "2 vinculado").messageId).toBe(orphanAnswer.id);
    // A thread of a group is not a direct chat.
    dbUpsertChat({ channel: "slack", instanceId: "fixture-slack", platformChatId: "C-team", chatType: "group" });
    const groupThread = dbUpsertChat({
      channel: "slack",
      instanceId: "fixture-slack",
      platformChatId: "C-team#1795807000.000001",
      chatType: "thread",
    });
    const inGroupThread = message({
      providerMessageId: "m-group-thread",
      actorType: "contact",
      contactId: OWNER,
      chatId: groupThread.id,
    });
    expect(() => resolveDecisionAnswerSource(decision, inGroupThread.id, "ok")).toThrow(
      expect.objectContaining({ code: "DECISION_SOURCE_NOT_OWNER" }),
    );
  });
});

describe("follow-ups of decision waits", () => {
  it("a wait that fails to record leaves no decision of its own: the question is rolled back with it", async () => {
    const origin = await thread();
    // Another report of the thread opened a wait this report did not see: the wait is refused, and the question that
    // would have been new under key "novo" is not created.
    const newer = await declareHandoff({
      childSessionKey: origin.sessionKey!,
      parentSessionKey: PARENT,
      kind: "instruction",
      note: "segue",
    });
    const error = await refusal(() => report(origin, "novo", "Pergunta nova?", []));
    expect(error.code).toBe("HANDOFF_REPLACED_CONCURRENTLY");
    expect(listDecisions(origin, true).filter((d) => d.key === "novo")).toEqual([]);
    expect(getHandoff(newer.id)?.status).toBe("open");
  });

  it("open decision waits of a child are listed so a message can say they stay open", async () => {
    const origin = await thread();
    const { handoff } = await waitOnDecision(origin, null, "Pergunta?");
    const other = await thread("2");
    await waitOnDecision(other, null, "Outra?");
    expect(listHandoffs({ childSessionKey: origin.sessionKey! }).map((h) => h.id)).toEqual([handoff.id]);
  });

  it("the thread notice of a wait's question does not repeat the report nor show the contact id", async () => {
    const origin = await thread();
    const { decision } = await waitOnDecision(
      origin,
      null,
      "Faço o deploy hoje?\nContexto longo do relatório que não deve se repetir na thread.",
    );
    const notice = decisionQuestionNotice(decision);
    expect(notice).toContain("Decisão pendente");
    expect(notice).toContain("Faço o deploy hoje?");
    expect(notice).not.toContain("Contexto longo do relatório");
    expect(notice).not.toContain(OWNER);
    const plain = await runWithContext(caller(origin.sessionKey!), () =>
      askDecision(origin, { key: "plain", ask: "Pergunta direta?", ownerType: "human", ownerId: OWNER }),
    );
    const plainNotice = decisionQuestionNotice(plain.decision);
    expect(plainNotice).toContain("Pergunta direta?");
    expect(plainNotice).not.toContain(OWNER);
  });

  it("a structured question renders as question, options and recommendation, without the report", async () => {
    const origin = await thread();
    const { decision } = await waitOnDecision(
      origin,
      null,
      formatDecisionQuestion({
        question: "Qual modo é o padrão para quem escreve sem ravi link?",
        options: ["vinculado: só o convite", "conversa: agente sem ferramentas"],
        recommendation: "vinculado em toda org",
      }),
    );
    const notice = decisionQuestionNotice(decision);
    expect(notice).toBe(
      [
        "**Decisão pendente**",
        "",
        "> Qual modo é o padrão para quem escreve sem ravi link?",
        "",
        "- vinculado: só o convite",
        "- conversa: agente sem ferramentas",
        "",
        "**Recomendação:** vinculado em toda org",
        "",
        "Responsável: uma pessoa. Para responder, fale com a sessão que abriu esta thread.",
        "O contexto completo está no relatório enviado a essa sessão.",
        `_Ref. ${decision.id}_`,
      ].join("\n"),
    );
    expect(notice).not.toContain(OWNER);
  });
});

describe("decisionKeyForWait", () => {
  it("slugs the ref and falls back to default", () => {
    expect(decisionKeyForWait(null)).toBe("default");
    expect(decisionKeyForWait("  ")).toBe("default");
    expect(decisionKeyForWait("filipexyz/ravi#1022@fb36330")).toBe("filipexyz-ravi-1022-fb36330");
    expect(decisionKeyForWait("Rapha Grant")).toBe("rapha-grant");
    expect(decisionKeyForWait("x".repeat(80))).toHaveLength(64);
  });
});

/** The parent asks on the thread directly (`decisions ask --thread`), as `main-cron-console-infra-daily` did. */
async function parentAsks(origin: DecisionOrigin, key: string, ask: string) {
  return (
    await runWithContext(caller(PARENT), () =>
      askDecision(origin, { key, ask, ownerType: "unassigned", blocks: false }),
    )
  ).decision;
}

async function refusal(run: () => unknown): Promise<{ code?: string; message: string }> {
  try {
    await run();
  } catch (error) {
    return { code: (error as { code?: string }).code, message: (error as Error).message };
  }
  throw new Error("expected a refusal");
}

function openDecisionIds(origin: DecisionOrigin): string[] {
  return listDecisions(origin, true).map((decision) => decision.id);
}

describe("a decision wait whose ref names a decision (Console #220, 22/12)", () => {
  it("the incident: a wait naming the open decision the parent asked opens no second decision", async () => {
    const origin = await thread();
    const asked = await parentAsks(origin, "p1-pr220-segue", "Posso retomar a #220?");
    const refused = await refusal(() =>
      runWithContext(caller(origin.sessionKey!), () =>
        askDecisionForWait(origin.sessionKey!, asked.id, "P1 · #220 em pausa aguardando a decisão", {
          ownerContactIds: () => [OWNER],
        }),
      ),
    );
    expect(refused.code).toBe("DECISION_ALREADY_OPEN");
    expect(refused.message).toContain(asked.id);
    // Before the fix this opened `dec_…` keyed by the parent's decision id, owned by the owner; now nothing.
    expect(openDecisionIds(origin)).toEqual([asked.id]);
    const parentDecision = getDecision(asked.id)!;
    expect(parentDecision.revision).toBe(asked.revision);
    expect(parentDecision.ownerType).toBe(asked.ownerType);
    expect(parentDecision.ask).toBe("Posso retomar a #220?");
  });

  it("the report's check refuses the same ref before publishing, whatever its spelling", async () => {
    const origin = await thread();
    const asked = await parentAsks(origin, "segue", "Segue?");
    for (const ref of [asked.id, `  ${asked.id.toUpperCase()} `, `#${asked.id}`]) {
      const refused = await refusal(() => resolveDecisionWaitRef(origin.sessionKey!, ref));
      expect(refused.code).toBe("DECISION_ALREADY_OPEN");
    }
    expect(openDecisionIds(origin)).toEqual([asked.id]);
  });

  it("a wait that names its own open decision asks it again: same decision, kept open", async () => {
    const origin = await thread();
    const first = await waitOnDecision(origin, "rapha", "Dar permissão ao Rapha?");
    expect(resolveDecisionWaitRef(origin.sessionKey!, first.decision.id)).toEqual({
      key: "rapha",
      decisionId: first.decision.id,
    });
    const again = await waitOnDecision(origin, first.decision.id, "Dar permissão ao Rapha hoje?");
    expect(again.decision.id).toBe(first.decision.id);
    expect(again.decision.key).toBe("rapha");
    expect(again.decision.status).toBe("open");
    expect(again.decision.revision).toBe(first.decision.revision + 1);
    expect(openDecisionIds(origin)).toEqual([first.decision.id]);
    // The new wait asks the same decision, so replacing the old wait does not retire it.
    expect(getHandoff(first.handoff.id)?.status).toBe("superseded");
    expect(getDecision(first.decision.id)?.status).toBe("open");
  });

  it("the write itself refuses a named decision answered and replaced under the same key after the check", async () => {
    const origin = await thread();
    const first = await waitOnDecision(origin, "k", "Pergunta k?");
    // The check before publishing accepted `first`; then, before the write, it is answered and the parent asks again
    // under the same key (CodeRabbit on 2dc5f8e: the open decision is looked up by key only).
    await runWithContext(caller(PARENT), () => answerDecision(first.decision.id, "Sim"));
    const replacement = await parentAsks(origin, "k", "Pergunta k de novo?");
    const refused = await refusal(() =>
      runWithContext(caller(origin.sessionKey!), () =>
        askDecision(origin, {
          key: "k",
          ask: "Pergunta k reescrita?",
          ownerType: "human",
          ownerId: OWNER,
          blocks: true,
          expectDecisionId: first.decision.id,
        }),
      ),
    );
    expect(refused.code).toBe("DECISION_REF_NOT_OPEN");
    const after = getDecision(replacement.id)!;
    expect(after.revision).toBe(replacement.revision);
    expect(after.ask).toBe("Pergunta k de novo?");
    expect(after.ownerType).toBe(replacement.ownerType);
  });

  it("a ref naming an answered, retired, missing or other thread's decision is refused with one text", async () => {
    const origin = await thread();
    const other = await thread("2");
    const answered = await waitOnDecision(origin, "a", "Pergunta A?");
    await runWithContext(caller(PARENT), () => answerDecision(answered.decision.id, "Sim"));
    const retired = await waitOnDecision(origin, "b", "Pergunta B?");
    await acknowledgeHandoffById(retired.handoff.id, "parent acted");
    expect(getDecision(retired.decision.id)?.status).toBe("superseded");
    const foreign = await parentAsks(other, "c", "Pergunta C?");
    const missing = `dec_${"0".repeat(32)}`;
    const texts = new Set<string>();
    for (const id of [answered.decision.id, retired.decision.id, foreign.id, missing]) {
      const refused = await refusal(() =>
        runWithContext(caller(origin.sessionKey!), () =>
          askDecisionForWait(origin.sessionKey!, id, "Nova?", { ownerContactIds: () => [OWNER] }),
        ),
      );
      expect(refused.code).toBe("DECISION_REF_NOT_OPEN");
      texts.add(refused.message.replace(id, "<id>"));
    }
    expect(texts.size).toBe(1);
    expect(openDecisionIds(origin)).toEqual([]);
    expect(openDecisionIds(other)).toEqual([foreign.id]);
  });

  it("independent questions stay independent: refs that are not decision ids keep opening their own decision", async () => {
    const origin = await thread();
    const parent = await parentAsks(origin, "teto", "Qual o teto de Actions?");
    const short = await waitOnDecision(origin, "dec_abc", "Pergunta com ref parecida?");
    const note = await waitOnDecision(origin, `ver ${parent.id}`, "Outra pergunta citando a primeira?");
    expect(short.decision.key).toBe("dec_abc");
    expect(note.decision.key).toBe(decisionKeyForWait(`ver ${parent.id}`));
    expect(new Set([parent.id, short.decision.id, note.decision.id]).size).toBe(3);
    expect(getDecision(parent.id)?.status).toBe("open");
  });
});

describe("closing a decision wait as redundant (handoff-ack --redundant-with)", () => {
  async function duplicateOnThread() {
    const origin = await thread();
    const kept = await parentAsks(origin, "p1-pr220-segue", "Posso retomar a #220?");
    // The duplicate as it exists in the database from before the fix: a wait-owned decision asked by the thread.
    const duplicate = await waitOnDecision(origin, "pausa", "P1 · #220 em pausa aguardando a decisão");
    return { origin, kept, duplicate };
  }

  function ackRedundantAs(context: ToolContext | null, handoffId: string, otherId: string) {
    const run = () =>
      acknowledgeHandoffById(handoffId, `redundant with ${otherId}`, Date.now(), {
        guard: (open) => {
          assertRedundantDecisionWait(open, otherId);
        },
        retirementDetail: { redundantWith: otherId },
      });
    return context ? runWithContext(context, run) : run();
  }

  /** The parent, the only caller the claim is accepted from. */
  function ackRedundant(handoffId: string, otherId: string) {
    return ackRedundantAs(caller(PARENT), handoffId, otherId);
  }

  it("only the parent's verified session may claim redundancy: the child, a third session that may modify the parent, a context without a session and no context are refused (#1529 B2)", async () => {
    const { origin, kept, duplicate } = await duplicateOnThread();
    const third = "decision-third";
    const thirdWithModify: ToolContext = {
      ...caller(third),
      context: {
        ...caller(third).context!,
        capabilities: [
          { permission: "execute", objectType: "group", objectId: "decisions" },
          { permission: "modify", objectType: "session", objectId: PARENT },
        ],
      },
    };
    const noSession: ToolContext = {
      agentId: "main",
      context: { ...caller(PARENT).context!, sessionKey: undefined, sessionName: undefined },
    };
    const envOnly: ToolContext = { agentId: "main", sessionKey: PARENT, sessionName: PARENT };
    for (const context of [caller(origin.sessionKey!), thirdWithModify, noSession, envOnly, null]) {
      const refused = await refusal(() => ackRedundantAs(context, duplicate.handoff.id, kept.id));
      expect(refused.code).toBe("DECISION_REDUNDANT_NOT_PARENT");
      expect(getHandoff(duplicate.handoff.id)?.status).toBe("open");
      expect(getDecision(duplicate.decision.id)?.status).toBe("open");
    }
    const acked = await ackRedundant(duplicate.handoff.id, kept.id);
    expect(acked?.status).toBe("acknowledged");
    expect(getDecision(duplicate.decision.id)?.status).toBe("superseded");
  });

  it("retires only the wait's decision, records no answer, sends nothing and leaves the other decision as it was", async () => {
    const { origin, kept, duplicate } = await duplicateOnThread();
    const before = getDecision(kept.id)!;
    const acked = await ackRedundant(duplicate.handoff.id, kept.id);
    expect(acked?.status).toBe("acknowledged");
    expect(acked?.ackReason).toBe(`redundant with ${kept.id}`);
    const retired = getDecision(duplicate.decision.id)!;
    expect(retired.status).toBe("superseded");
    expect(retired.answer).toBeNull();
    expect(retired.answeredAt).toBeNull();
    expect(retired.answeredBy).toBeNull();
    expect(decisionRetirement(retired)).toBe("acknowledged");
    expect(decisionDeliveries(retired.id).filter((delivery) => delivery.kind === "answer")).toEqual([]);
    const row = decisionHistory(retired.id).find((entry) => entry.type === "superseded")!;
    expect(JSON.parse(row.snapshot).detail).toEqual({ redundantWith: kept.id });
    expect(getDecision(kept.id)).toEqual(before);
    expect(openDecisionIds(origin)).toEqual([kept.id]);
  });

  it("refuses inside the write, closing nothing, unless the other decision is open or answered on the same thread", async () => {
    const { kept, duplicate } = await duplicateOnThread();
    const other = await thread("2");
    const foreign = await parentAsks(other, "x", "De outra thread?");
    const sameThreadRetired = await waitOnDecision({ ...duplicate.decision.origin }, "retirada", "Retirada?");
    // Asking another wait replaced the duplicate's wait; re-declare the duplicate's wait to test against it.
    const live = await waitOnDecision(duplicate.decision.origin, "pausa", "P1 · #220 em pausa aguardando a decisão");
    expect(getDecision(sameThreadRetired.decision.id)?.status).toBe("superseded");
    for (const id of [
      foreign.id,
      sameThreadRetired.decision.id,
      live.decision.id,
      `dec_${"0".repeat(32)}`,
      "dec_short",
      "",
    ]) {
      const refused = await refusal(() => ackRedundant(live.handoff.id, id));
      expect(refused.code).toBe("DECISION_REDUNDANT_REF_INVALID");
      expect(getHandoff(live.handoff.id)?.status).toBe("open");
      expect(getDecision(live.decision.id)?.status).toBe("open");
    }
    expect(getDecision(kept.id)?.status).toBe("open");
    expect(getDecision(foreign.id)?.status).toBe("open");
  });

  it("accepts an answered decision of the same thread as the one that carries the question", async () => {
    const { kept, duplicate } = await duplicateOnThread();
    await runWithContext(caller(PARENT), () => answerDecision(kept.id, "Segue"));
    await ackRedundant(duplicate.handoff.id, kept.id);
    expect(getDecision(duplicate.decision.id)?.status).toBe("superseded");
    expect(getDecision(duplicate.decision.id)?.answer).toBeNull();
    expect(getDecision(kept.id)?.answer).toBe("Segue");
  });

  it("a wait without a recorded decision, or of another kind, is not a redundant decision wait", async () => {
    const { origin, kept } = await duplicateOnThread();
    for (const kind of ["decision", "instruction"] as const) {
      const plain = await declareHandoff({
        childSessionKey: origin.sessionKey!,
        parentSessionKey: PARENT,
        kind,
        note: "sem decisão registrada",
      });
      const refused = await refusal(() => ackRedundant(plain.id, kept.id));
      expect(refused.code).toBe("DECISION_REDUNDANT_REF_INVALID");
      expect(getHandoff(plain.id)?.status).toBe("open");
    }
  });
});

describe("a late report never replaces the wait that took its place (#1529 B1) nor opens on a settled decision (N1)", () => {
  it("a report published while another report of the thread opened a newer wait keeps the newer wait and its decision", async () => {
    const origin = await thread();
    // R1 looks at the open waits (H1 on D1) before publishing.
    const first = await waitOnDecision(origin, "a", "Pergunta A?");
    const observedOpen = listHandoffs({ childSessionKey: origin.sessionKey! }).map((h) => h.id);
    expect(observedOpen).toEqual([first.handoff.id]);
    // While R1 publishes: the parent answers D1 (closing H1) and R2 of the same thread opens H2 on D2.
    await runWithContext(caller(PARENT), () => answerDecision(first.decision.id, "Sim"));
    const second = await waitOnDecision(origin, "b", "Pergunta B?");
    // R1 resumes on the fallback (its decision was refused at the write), with no decision of its own.
    const refused = await refusal(() =>
      declareHandoff({
        childSessionKey: origin.sessionKey!,
        parentSessionKey: PARENT,
        kind: "decision",
        note: "R1",
        observedOpen,
      }),
    );
    expect(refused.code).toBe("HANDOFF_REPLACED_CONCURRENTLY");
    expect(refused.message).toContain(second.handoff.id);
    expect(getHandoff(second.handoff.id)?.status).toBe("open");
    expect(getDecision(second.decision.id)?.status).toBe("open");
    expect(decisionHistory(second.decision.id).some((entry) => entry.type === "superseded")).toBe(false);
    expect(listHandoffs({ childSessionKey: origin.sessionKey! }).map((h) => h.id)).toEqual([second.handoff.id]);
  });

  it("control: a report that saw the current wait still replaces it, as before", async () => {
    const origin = await thread();
    const first = await waitOnDecision(origin, "a", "Pergunta A?");
    const observedOpen = listHandoffs({ childSessionKey: origin.sessionKey! }).map((h) => h.id);
    const next = await declareHandoff({
      childSessionKey: origin.sessionKey!,
      parentSessionKey: PARENT,
      kind: "instruction",
      note: "segue",
      observedOpen,
    });
    expect(next.status).toBe("open");
    expect(getHandoff(first.handoff.id)?.status).toBe("superseded");
    expect(decisionRetirement(getDecision(first.decision.id)!)).toBe("replaced");
  });

  it("a wait recorded after its decision was answered between the two commits is recorded already closed", async () => {
    const origin = await thread();
    const decision = await runWithContext(caller(origin.sessionKey!), () =>
      askDecisionForWait(origin.sessionKey!, "janela", "Pergunta da janela?", { ownerContactIds: () => [OWNER] }),
    );
    // The answer lands after the question's commit and before the wait's.
    await runWithContext(caller(PARENT), () => answerDecision(decision.id, "Sim"));
    const wait = await declareHandoff({
      childSessionKey: origin.sessionKey!,
      parentSessionKey: PARENT,
      kind: "decision",
      note: "Pergunta da janela?",
      decisionId: decision.id,
    });
    expect(wait.status).toBe("acknowledged");
    expect(wait.ackReason).toBe(`decision answered: ${decision.id}`);
    expect(listHandoffs({ childSessionKey: origin.sessionKey! })).toEqual([]);
    expect(getDecision(decision.id)?.status).toBe("answered");
  });

  it("control: a wait on a decision still open is recorded open", async () => {
    const origin = await thread();
    const { handoff, decision } = await waitOnDecision(origin, "aberta", "Pergunta aberta?");
    expect(handoff.status).toBe("open");
    expect(handoff.decisionId).toBe(decision.id);
  });
});

describe("a report overtaken by a newer report of its thread changes neither the newer wait nor its question (#1529 review B1, 78b93c5)", () => {
  it("without --ref: the answered question's late report does not rewrite the newer question under the same key", async () => {
    const origin = await thread();
    // R1 sees H1 (on D1, key "default") and starts publishing "Pergunta A?".
    const first = await report(origin, null, "Pergunta A?");
    const observedOpen = listHandoffs({ childSessionKey: origin.sessionKey! }).map((h) => h.id);
    expect(observedOpen).toEqual([first.id]);
    // Meanwhile the parent answers D1 and R2 of the same thread asks "Pergunta B?" under the same key: D2, H2.
    await runWithContext(caller(PARENT), () => answerDecision(first.decisionId!, "Sim"));
    const second = await report(
      origin,
      null,
      "Pergunta B?",
      observedOpen.filter((id) => id !== first.id),
    );
    expect(second.decisionId).not.toBe(first.decisionId);
    const before = decisionState(second.decisionId!);
    // R1 resumes: refused, and nothing it carried reached D2.
    const error = await refusal(() => report(origin, null, "Pergunta A?", observedOpen));
    expect(error.code).toBe("HANDOFF_REPLACED_CONCURRENTLY");
    expect(error.message).toContain(second.id);
    expect(decisionState(second.decisionId!)).toEqual(before);
    expect(getDecision(second.decisionId!)?.ask).toBe("Pergunta B?");
    expect(getHandoff(second.id)).toMatchObject({ status: "open", note: "Pergunta B?", decisionId: second.decisionId });
    expect(listDecisions(origin, true).map((d) => d.id)).toEqual([second.decisionId!]);
  });

  it("with the same plain --ref: two overlapping reports, the late one changes nothing", async () => {
    const origin = await thread();
    const first = await report(origin, "k", "Publicar hoje?");
    const observedOpen = listHandoffs({ childSessionKey: origin.sessionKey! }).map((h) => h.id);
    // R2 saw H1 too (it started before R1 finished) and lands first: same decision, newer wait.
    const second = await report(origin, "k", "Publicar sexta?", observedOpen);
    expect(second.decisionId).toBe(first.decisionId);
    const before = decisionState(second.decisionId!);
    const error = await refusal(() => report(origin, "k", "Publicar hoje?", observedOpen));
    expect(error.code).toBe("HANDOFF_REPLACED_CONCURRENTLY");
    expect(decisionState(second.decisionId!)).toEqual(before);
    expect(getDecision(second.decisionId!)?.ask).toBe("Publicar sexta?");
    expect(getHandoff(second.id)).toMatchObject({ status: "open", note: "Publicar sexta?" });
  });

  it("with --ref <the thread's own decision id>: the late report does not rewrite that decision", async () => {
    const origin = await thread();
    const first = await report(origin, "deploy", "Publicar hoje?");
    const id = first.decisionId!;
    const observedOpen = listHandoffs({ childSessionKey: origin.sessionKey! }).map((h) => h.id);
    const second = await report(origin, id, "Publicar sexta?", observedOpen);
    expect(second.decisionId).toBe(id);
    const before = decisionState(id);
    const error = await refusal(() => report(origin, id, "Publicar hoje?", observedOpen));
    expect(error.code).toBe("HANDOFF_REPLACED_CONCURRENTLY");
    expect(decisionState(id)).toEqual(before);
    expect(getHandoff(second.id)).toMatchObject({ status: "open", note: "Publicar sexta?", decisionId: id });
    expect(listDecisions(origin, true).map((d) => d.id)).toEqual([id]);
  });

  it("the refusal is the wait's (DecisionWaitNotRecorded), so the command reports handoffError and opens no fallback", async () => {
    const origin = await thread();
    const first = await report(origin, null, "Pergunta A?");
    const observedOpen = [first.id];
    await report(origin, null, "Pergunta B?", observedOpen);
    let caught: unknown;
    try {
      await report(origin, null, "Pergunta A?", observedOpen);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(DecisionWaitNotRecorded);
  });

  it("a named decision answered and replaced after the ref resolved is refused inside the write, before any wait", async () => {
    const origin = await thread();
    const first = await report(origin, "deploy", "Publicar hoje?");
    const id = first.decisionId!;
    let answering: Promise<unknown> | undefined;
    let caught: unknown;
    try {
      // The swap lands between the resolution of the ref and the write (the owner lookup runs in between).
      await runWithContext(caller(origin.sessionKey!), () =>
        recordDecisionWait(
          {
            childSessionKey: origin.sessionKey!,
            parentSessionKey: PARENT,
            kind: "decision",
            ref: id,
            note: "Publicar hoje?",
            now: Date.now(),
          },
          { text: "Publicar hoje?", choice: null },
          {
            ownerContactIds: () => {
              // answerDecision writes before its first await, so the answer is committed here.
              answering = runWithContext(caller(PARENT), () => answerDecision(id, "Sim"));
              return [OWNER];
            },
          },
        ),
      );
    } catch (error) {
      caught = error;
    }
    // A question refusal, not the wait's: the command falls back to a wait with no decision (decisionError).
    expect(caught).not.toBeInstanceOf(DecisionWaitNotRecorded);
    await answering;
    expect((caught as { code?: string }).code).toBe("DECISION_REF_NOT_OPEN");
    const replacement = await report(origin, "deploy", "Outra pergunta?");
    expect(replacement.decisionId).not.toBe(id);
    expect(getDecision(id)?.status).toBe("answered");
  });

  it("control: a report that saw the current wait updates its decision and replaces the wait in one write", async () => {
    const origin = await thread();
    const first = await report(origin, null, "Pergunta A?");
    const before = decisionState(first.decisionId!);
    const next = await report(origin, null, "Pergunta A, revista?", [first.id]);
    expect(next.decisionId).toBe(first.decisionId);
    expect(getDecision(next.decisionId!)).toMatchObject({ ask: "Pergunta A, revista?", revision: before.revision + 1 });
    expect(getHandoff(first.id)?.status).toBe("superseded");
    expect(getHandoff(next.id)).toMatchObject({ status: "open", note: "Pergunta A, revista?" });
  });
});

// #1604 review B4 (Codex): the whole path, with no owner injected. A report asks without an owner, the installation's
// owner gets the card, writes in their direct message citing the decision, the parent records that message as the
// source: the decision is answered, the source is kept, the wait is closed. The same after the reconciler gives an
// old ownerless decision its owner (review B1: a message written before the reconcile still answers it).
describe("from the report to the owner's answer, no owner injected (#1604)", () => {
  const transport: DecisionDeliveryDeps = {
    publishPrompt: async () => {},
    publishOutbound: async () => ({ ok: true }),
  };
  const seededOwner = () => findContactsByTag("permission-owner")[0]!.id;

  it("a report without an owner reaches the installation's owner, whose cited DM the parent records: answered, wait closed", async () => {
    const owner = seededOwner();
    const origin = await thread();
    const handoff = await runWithContext(caller(origin.sessionKey!), () =>
      recordDecisionWait(
        {
          childSessionKey: origin.sessionKey!,
          parentSessionKey: PARENT,
          kind: "decision",
          ref: null,
          note: "Pode seguir?",
          now: Date.now(),
        },
        { text: "Pode seguir?", choice: null },
      ),
    );
    const decision = getDecision(handoff.decisionId!)!;
    expect(decision).toMatchObject({ ownerType: "human", ownerId: owner });
    await reconcileDecisionDeliveries(transport, decision.id);
    expect(decisionDeliveries(decision.id).find((d) => d.kind === "question")?.status).toBe("delivered");
    const text = `${decision.id}: sim, pode seguir`;
    const msg = message({
      providerMessageId: "m-e2e-owner",
      actorType: "contact",
      contactId: owner,
      text,
      providerTimestamp: Date.now() + 1_000,
    });
    const answered = await runWithContext(caller(PARENT), () => answerDecision(decision.id, "Sim", "luis", msg.id));
    expect(answered.status).toBe("answered");
    expect(getDecision(decision.id)).toMatchObject({
      status: "answered",
      sourceMessageId: msg.id,
      sourceExcerpt: text,
    });
    expect(getHandoff(handoff.id)?.status).toBe("acknowledged");
  });

  it("after the reconciler gives an old ownerless decision its owner, a DM written before that still answers it", async () => {
    const owner = seededOwner();
    const origin = await thread();
    const asked = Date.now() - 3_600_000;
    const old = askDecisionRecord(origin, { key: "antiga", ask: "Pergunta antiga?", ownerType: "unassigned" }).decision;
    // As stored before `revised_at` existed.
    runThreadMutation(
      getDb(),
      "UPDATE decisions SET revised_at=NULL,asked_at=?,updated_at=? WHERE id=?",
      asked,
      asked,
      old.id,
    );
    const handoff = await declareHandoff({
      childSessionKey: origin.sessionKey!,
      parentSessionKey: PARENT,
      kind: "decision",
      ref: "antiga",
      note: "Pergunta antiga?",
      decisionId: old.id,
    });
    const text = `${old.id}: pode seguir`;
    const msg = message({
      providerMessageId: "m-e2e-before",
      actorType: "contact",
      contactId: owner,
      text,
      providerTimestamp: asked + 60_000,
    });
    await reconcileDecisionDeliveries(transport);
    expect(getDecision(old.id)).toMatchObject({ ownerType: "human", ownerId: owner, revisedAt: asked });
    await runWithContext(caller(PARENT), () => answerDecision(old.id, "pode seguir", "luis", msg.id));
    expect(getDecision(old.id)).toMatchObject({ status: "answered", sourceMessageId: msg.id });
    expect(getHandoff(handoff.id)?.status).toBe("acknowledged");
  });

  it("the global pass run twice gives each orphan one revision and one question, and leaves answered and retired rows", async () => {
    const owner = seededOwner();
    const origin = await thread();
    const orphans = ["o1", "o2", "o3"].map(
      (key) => askDecisionRecord(origin, { key, ask: `${key}?`, ownerType: "unassigned" }).decision.id,
    );
    const answered = askDecisionRecord(origin, { key: "respondida", ask: "R?", ownerType: "unassigned" }).decision.id;
    const retired = askDecisionRecord(origin, { key: "retirada", ask: "X?", ownerType: "unassigned" }).decision.id;
    runThreadMutation(getDb(), "UPDATE decisions SET status='answered',answer='sim' WHERE id=?", answered);
    runThreadMutation(getDb(), "UPDATE decisions SET status='superseded' WHERE id=?", retired);
    const untouched = (id: string) => ({ ...decisionState(id), ownerId: getDecision(id)!.ownerId });
    const before = [untouched(answered), untouched(retired)];
    await reconcileDecisionDeliveries(transport);
    await reconcileDecisionDeliveries(transport);
    for (const id of orphans) {
      const decision = getDecision(id)!;
      expect(decision).toMatchObject({ ownerType: "human", ownerId: owner, revision: 2 });
      expect(decisionDeliveries(id).filter((d) => d.kind === "question" && d.revision === 2)).toHaveLength(1);
      expect(decisionHistory(id).filter((entry) => entry.type === "asked")).toHaveLength(2);
    }
    expect([untouched(answered), untouched(retired)]).toEqual(before);
  });
});
