import { afterEach, beforeEach, describe, expect, it } from "bun:test";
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
} from "./service.js";
import { decisionRetirement, getDecision, retireDecisionIfWaitFails } from "./store.js";
import { decisionDeliveries, decisionQuestionNotice } from "./delivery.js";
import { formatDecisionQuestion } from "./question.js";
import { listHandoffs } from "../handoffs/store.js";
import type { DecisionOrigin } from "./types.js";

let state: string | null = null;
beforeEach(async () => {
  state = await createIsolatedRaviState("ravi-decision-handoff-");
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

  it("no single owner leaves the decision unassigned", async () => {
    const origin = await thread();
    const decision = await runWithContext(caller(origin.sessionKey!), () =>
      askDecisionForWait(origin.sessionKey!, null, "Pergunta?", { ownerContactIds: () => ["a", "b"] }),
    );
    expect(decision.ownerType).toBe("unassigned");
    expect(decision.key).toBe("default");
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

  it("a decision with no human owner cannot take a message as its source", async () => {
    const origin = await thread();
    const decision = await runWithContext(caller(origin.sessionKey!), () =>
      askDecisionForWait(origin.sessionKey!, null, "Pergunta?", { ownerContactIds: () => [] }),
    );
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
  it("a wait that fails to record retires the decision it would point at", async () => {
    const origin = await thread();
    const decision = await runWithContext(caller(origin.sessionKey!), () =>
      askDecisionForWait(origin.sessionKey!, "x", "Pergunta?", { ownerContactIds: () => [OWNER] }),
    );
    await expect(
      retireDecisionIfWaitFails(decision.id, async () => {
        throw new Error("disk full");
      }),
    ).rejects.toThrow("disk full");
    expect(getDecision(decision.id)?.status).toBe("superseded");
    expect(await retireDecisionIfWaitFails(decision.id, async () => "ok")).toBe("ok");
  });

  it("a failed same-ref replacement keeps the decision its original wait still points at", async () => {
    const origin = await thread();
    const { decision, handoff } = await waitOnDecision(origin, "deploy", "Faço o deploy?");
    await expect(
      retireDecisionIfWaitFails(decision.id, async () => {
        throw new Error("replacement failed");
      }),
    ).rejects.toThrow("replacement failed");
    expect(getHandoff(handoff.id)?.status).toBe("open");
    expect(getDecision(decision.id)?.status).toBe("open");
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
