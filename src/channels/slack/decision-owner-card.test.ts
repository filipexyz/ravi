import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { getOrCreateSession } from "../../router/index.js";
import { dbUpsertChat } from "../../router/router-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import {
  OWNER_CARD_MIN_INTERVAL_MS,
  OWNER_CARD_REMIND_AFTER_MESSAGES,
  findShownOwnerCard,
  getOwnerCardEmission,
  listOwnerCardEmissions,
  ownerCardEmissionId,
} from "../../decisions/card-emissions.js";
import { formatDecisionChoice, type DecisionChoice } from "../../decisions/question.js";
import { resolveDecisionOrigin } from "../../decisions/service.js";
import { answerDecisionRecord, askDecisionRecord, getDecision } from "../../decisions/store.js";
import type { DecisionOrigin } from "../../decisions/types.js";
import type { ChannelOutboundJob } from "../outbound-stream.js";
import { buildSlackThreadCard } from "./thread-card.js";
import { createSlackThreadLifecycle, markSlackThreadRootDelivered } from "./thread-lifecycle-store.js";
import { finalizeSlackThreadCreation } from "./thread-lifecycle.js";
import {
  ownerCardPostKey,
  reconcileSlackOwnerDecisionCards,
  type SlackOwnerCardDependencies,
} from "./decision-owner-card.js";

let state: string | null = null;
const savedEnv: Record<string, string | undefined> = {};
beforeEach(async () => {
  state = await createIsolatedRaviState("ravi-decision-owner-card-");
  // A caller's session or context in the environment must not stand in for the test's own.
  for (const key of Object.keys(process.env).filter((name) => name.startsWith("RAVI_") && name !== "RAVI_STATE_DIR")) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
});
afterEach(async () => {
  for (const [key, value] of Object.entries(savedEnv)) if (value !== undefined) process.env[key] = value;
  await cleanupIsolatedRaviState(state);
  state = null;
});

const CHOICE: DecisionChoice = {
  kind: "single",
  question: "Qual cor usamos no teste?",
  options: [
    { id: "o1", label: "roxo", fullText: "roxo", risk: "unknown" },
    { id: "o2", label: "azul", fullText: "azul", risk: "unknown" },
    { id: "o3", label: "verde", fullText: "verde", risk: "unknown" },
  ],
  recommendation: { text: "roxo", optionId: "o1" },
};

async function thread(rootChat = "D0OWNER"): Promise<DecisionOrigin> {
  getOrCreateSession("decision-parent", "main", state!, {
    name: "decision-parent",
    chatType: rootChat.startsWith("D") ? "dm" : "channel",
  });
  const root = dbUpsertChat({
    channel: "slack",
    instanceId: "fixture-slack",
    platformChatId: rootChat,
    chatType: "dm",
  });
  createSlackThreadLifecycle({
    requestId: "thread-owner-card",
    parentSessionKey: "decision-parent",
    parentSessionName: "decision-parent",
    accountId: "fixture-slack",
    instanceId: "fixture-slack",
    platformChatId: rootChat,
    rootCanonicalChatId: root.id,
    initialPrompt: "TESTE DO SISTEMA DE DECISÃO\nBrief.",
  });
  markSlackThreadRootDelivered({
    requestId: "thread-owner-card",
    providerThreadId: "1713000000.000001",
    canonicalRootMessageId: "root-1",
  });
  const result = await finalizeSlackThreadCreation("thread-owner-card", {
    publishPrompt: async () => {},
    publishEvent: async () => {},
  });
  return resolveDecisionOrigin(undefined, result.childSessionName!);
}

function ask(origin: DecisionOrigin, choice: DecisionChoice = CHOICE, blocks = true) {
  return askDecisionRecord(origin, {
    key: "cor",
    ask: formatDecisionChoice(choice),
    choice,
    ownerType: "human",
    ownerId: "contact-owner",
    blocks,
  }).decision;
}

/** The adapter's world: the outbox, the receipts it keeps, the conversation's messages and the clock. */
function harness(overrides: Partial<SlackOwnerCardDependencies> = {}) {
  const jobs: ChannelOutboundJob[] = [];
  const receipts = new Map<string, { platformMessageId?: string }>();
  const world = { messagesAfter: 0, now: Date.now(), failDelete: false };
  const deps: SlackOwnerCardDependencies = {
    publishOutbound: async (job) => {
      const content = job.request.content as { actionId?: string };
      if (world.failDelete && content.actionId === "message.delete") throw new Error("slack: delete failed");
      jobs.push(job);
    },
    getDecision,
    resolveOwnerDm: () => ({ platformChatId: "D0OWNER", canonicalChatId: "chat-dm" }),
    getReceipt: (key) => receipts.get(key) ?? null,
    getFinalFailure: () => null,
    countMessagesAfter: () => world.messagesAfter,
    now: () => world.now,
    ...overrides,
  };
  const pass = () => reconcileSlackOwnerDecisionCards(deps);
  return { deps, jobs, receipts, world, pass };
}

function editedCard(job: ChannelOutboundJob) {
  const content = job.request.content as { actionId?: string; text: string; threadCard?: never };
  expect(content.actionId).toBe("message.edit");
  return buildSlackThreadCard(content.text, content.threadCard!);
}

function buttonTexts(blocks: readonly Record<string, unknown>[]) {
  return blocks
    .flatMap((block) => (Array.isArray(block.elements) ? (block.elements as Record<string, unknown>[]) : []))
    .filter((element) => element.type === "button")
    .map((element) => (element.text as { text: string }).text);
}

const kinds = (jobs: ChannelOutboundJob[]) =>
  jobs.map((job) => {
    const content = job.request.content as { type: string; actionId?: string };
    return content.type === "text" ? "post" : content.actionId === "message.edit" ? "edit" : content.actionId;
  });

/** Posts the decision's copy at the end and draws it, as two passes; returns the copy's message ts. */
async function showCopy(h: ReturnType<typeof harness>, decisionId: string, copy: number, ts: string) {
  await h.pass();
  h.receipts.set(ownerCardPostKey(ownerCardEmissionId(decisionId, 1, "contact-owner", copy)), {
    platformMessageId: ts,
  });
  await h.pass();
  return ts;
}

describe("an open decision comes back to the end of the owner's DM", () => {
  it("while the root card is still near the end of the DM nothing is posted; once pushed up, a copy is posted at the end", async () => {
    const decision = ask(await thread());
    const h = harness();
    h.world.messagesAfter = OWNER_CARD_REMIND_AFTER_MESSAGES - 1;
    await h.pass();
    expect(h.jobs).toHaveLength(0);

    h.world.messagesAfter = OWNER_CARD_REMIND_AFTER_MESSAGES;
    await h.pass();
    const id = ownerCardEmissionId(decision.id, 1, "contact-owner", 1);
    expect(kinds(h.jobs)).toEqual(["post"]);
    expect(h.jobs[0]!.request).toMatchObject({
      targetChatId: "D0OWNER",
      retainReceipt: true,
      idempotencyKey: ownerCardPostKey(id),
    });
    expect(h.jobs[0]!.request.targetThreadId).toBeUndefined();
    expect((h.jobs[0]!.request.content as { text: string }).text).toBe(
      "Decisão pendente para você: Qual cor usamos no teste?",
    );
    expect(getOwnerCardEmission(id)?.status).toBe("pending");

    // The channel names the message: the same message becomes the card, the copy in force.
    h.receipts.set(ownerCardPostKey(id), { platformMessageId: "1713000000.000900" });
    await h.pass();
    expect(kinds(h.jobs)).toEqual(["post", "edit"]);
    const card = editedCard(h.jobs[1]!);
    expect(buttonTexts(card.blocks)).toEqual(["roxo", "azul", "verde", "Outra resposta…"]);
    expect(JSON.stringify(card.blocks)).toContain("Recomendada: roxo");
    expect(JSON.stringify(card.blocks)).toContain("pede sua confirmação antes de gravar");
    expect(getOwnerCardEmission(id)).toMatchObject({
      status: "shown",
      conversationRef: "D0OWNER",
      messageRef: "1713000000.000900",
    });
  });

  it("when the thread lives elsewhere, the first copy is posted at once", async () => {
    ask(await thread("C0ROOT"));
    const h = harness();
    await h.pass();
    expect(kinds(h.jobs)).toEqual(["post"]);
  });

  it("pushed up again: a new copy at the end replaces the previous one, which is removed (one copy in force)", async () => {
    const decision = ask(await thread());
    const h = harness();
    h.world.messagesAfter = OWNER_CARD_REMIND_AFTER_MESSAGES;
    const first = await showCopy(h, decision.id, 1, "1713000000.000900");
    // Pushed again, but too soon: nothing.
    await h.pass();
    expect(kinds(h.jobs)).toEqual(["post", "edit"]);
    h.world.now += OWNER_CARD_MIN_INTERVAL_MS;
    await showCopy(h, decision.id, 2, "1713000000.000950");
    // The second copy is drawn; the first is retired, then removed on the next pass.
    expect(kinds(h.jobs)).toEqual(["post", "edit", "post", "edit"]);
    const firstId = ownerCardEmissionId(decision.id, 1, "contact-owner", 1);
    expect(getOwnerCardEmission(firstId)?.status).toBe("retired");
    const click = { decisionId: decision.id, revision: 1, conversationRef: "D0OWNER" };
    expect(findShownOwnerCard({ ...click, messageRef: first })).toBeNull();
    expect(findShownOwnerCard({ ...click, messageRef: "1713000000.000950" })).not.toBeNull();
    h.world.messagesAfter = 0;
    await h.pass();
    expect(kinds(h.jobs)).toEqual(["post", "edit", "post", "edit", "message.delete"]);
    expect((h.jobs[4]!.request.content as { providerMessageId: string }).providerMessageId).toBe(first);
    expect(getOwnerCardEmission(firstId)?.status).toBe("removed");
  });

  it("answered: the copy in force says what was recorded, without buttons, and no copy is posted again", async () => {
    const decision = ask(await thread());
    const h = harness();
    h.world.messagesAfter = OWNER_CARD_REMIND_AFTER_MESSAGES;
    await showCopy(h, decision.id, 1, "1713000000.000900");
    answerDecisionRecord(decision.id, "roxo", "contact-owner", undefined, "o1");
    await h.pass();
    expect(kinds(h.jobs)).toEqual(["post", "edit", "edit"]);
    const settled = editedCard(h.jobs[2]!);
    expect(buttonTexts(settled.blocks)).toEqual([]);
    expect(JSON.stringify(settled.blocks)).toContain("Resposta registrada: roxo");
    expect(getOwnerCardEmission(ownerCardEmissionId(decision.id, 1, "contact-owner", 1))).toMatchObject({
      status: "settled",
      settledState: "answered",
    });
    // The conversation keeps moving, time passes: nothing new.
    h.world.messagesAfter = 50;
    h.world.now += 10 * OWNER_CARD_MIN_INTERVAL_MS;
    await h.pass();
    expect(kinds(h.jobs)).toEqual(["post", "edit", "edit"]);
  });

  it("a removal that fails leaves the retired copy unclickable and is retried until it goes", async () => {
    const decision = ask(await thread());
    const h = harness();
    h.world.messagesAfter = OWNER_CARD_REMIND_AFTER_MESSAGES;
    const first = await showCopy(h, decision.id, 1, "1713000000.000900");
    h.world.now += OWNER_CARD_MIN_INTERVAL_MS;
    await showCopy(h, decision.id, 2, "1713000000.000950");
    h.world.failDelete = true;
    h.world.messagesAfter = 0;
    await h.pass();
    const firstId = ownerCardEmissionId(decision.id, 1, "contact-owner", 1);
    expect(getOwnerCardEmission(firstId)).toMatchObject({ status: "retired", attempts: 1 });
    expect(
      findShownOwnerCard({ decisionId: decision.id, revision: 1, conversationRef: "D0OWNER", messageRef: first }),
    ).toBeNull();
    h.world.failDelete = false;
    h.world.now += 10 * 60_000;
    await h.pass();
    expect(getOwnerCardEmission(firstId)?.status).toBe("removed");
  });

  it("a new wording settles the copy in force as changed; the new revision comes back on its own", async () => {
    const origin = await thread();
    const decision = ask(origin);
    const h = harness();
    h.world.messagesAfter = OWNER_CARD_REMIND_AFTER_MESSAGES;
    await showCopy(h, decision.id, 1, "1713000000.000900");
    ask(origin, { ...CHOICE, question: "Qual cor usamos no teste 2?" });
    await h.pass();
    expect(getOwnerCardEmission(ownerCardEmissionId(decision.id, 1, "contact-owner", 1))).toMatchObject({
      status: "settled",
      settledState: "revised",
    });
    expect(JSON.stringify(editedCard(h.jobs[2]!).blocks)).toContain("A pergunta mudou");
    expect(listOwnerCardEmissions(decision.id).some((c) => c.revision === 2 && c.status === "pending")).toBe(true);
  });
});

describe("what never comes back", () => {
  it("without a DM with the app the copy fails with the reason and nothing is posted", async () => {
    const decision = ask(await thread("C0ROOT"));
    const h = harness({ resolveOwnerDm: () => null });
    await h.pass();
    expect(h.jobs).toHaveLength(0);
    expect(getOwnerCardEmission(ownerCardEmissionId(decision.id, 1, "contact-owner", 1))).toMatchObject({
      status: "failed",
      lastError: "NO_OWNER_DM",
    });
  });

  it("a receipt that does not name the message yet draws nothing and records nothing", async () => {
    const decision = ask(await thread("C0ROOT"));
    const h = harness();
    await h.pass();
    const id = ownerCardEmissionId(decision.id, 1, "contact-owner", 1);
    h.receipts.set(ownerCardPostKey(id), {});
    await h.pass();
    expect(kinds(h.jobs)).toEqual(["post"]);
    expect(getOwnerCardEmission(id)?.status).toBe("pending");
  });

  it("a question answered before its copy was posted settles without posting", async () => {
    const decision = ask(await thread("C0ROOT"));
    answerDecisionRecord(decision.id, "azul", "contact-owner");
    const h = harness();
    await h.pass();
    expect(h.jobs).toHaveLength(0);
    expect(getOwnerCardEmission(ownerCardEmissionId(decision.id, 1, "contact-owner", 1))).toMatchObject({
      status: "settled",
      settledState: "answered",
    });
  });

  it("a question that does not block its thread never comes back", async () => {
    const decision = ask(await thread("C0ROOT"), CHOICE, false);
    const h = harness();
    await h.pass();
    expect(h.jobs).toHaveLength(0);
    expect(listOwnerCardEmissions(decision.id)).toHaveLength(0);
  });
});
