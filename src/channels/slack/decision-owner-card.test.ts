import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { getOrCreateSession } from "../../router/index.js";
import { dbUpsertChat } from "../../router/router-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { getOwnerCardEmission, markOwnerCardShown, ownerCardEmissionId } from "../../decisions/card-emissions.js";
import { formatDecisionChoice, type DecisionChoice } from "../../decisions/question.js";
import { resolveDecisionOrigin } from "../../decisions/service.js";
import { answerDecisionRecord, askDecisionRecord, getDecision } from "../../decisions/store.js";
import type { DecisionOrigin } from "../../decisions/types.js";
import type { ChannelOutboundJob } from "../outbound-stream.js";
import { buildSlackThreadCard } from "./thread-card.js";
import {
  createSlackThreadLifecycle,
  getSlackThreadLifecycle,
  markSlackThreadRootDelivered,
} from "./thread-lifecycle-store.js";
import { finalizeSlackThreadCreation, updateSlackThreadCard } from "./thread-lifecycle.js";
import { resetThreadCardStatesForTests } from "../../threads/card-state.js";
import {
  advanceOwnerCard,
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

async function thread(): Promise<DecisionOrigin> {
  getOrCreateSession("decision-parent", "main", state!, { name: "decision-parent", chatType: "dm" });
  const root = dbUpsertChat({
    channel: "slack",
    instanceId: "fixture-slack",
    platformChatId: "D0OWNER",
    chatType: "dm",
  });
  createSlackThreadLifecycle({
    requestId: "thread-owner-card",
    parentSessionKey: "decision-parent",
    parentSessionName: "decision-parent",
    accountId: "fixture-slack",
    instanceId: "fixture-slack",
    platformChatId: "D0OWNER",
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

function ask(origin: DecisionOrigin, choice: DecisionChoice = CHOICE) {
  return askDecisionRecord(origin, {
    key: "cor",
    ask: formatDecisionChoice(choice),
    choice,
    ownerType: "human",
    ownerId: "contact-owner",
  }).decision;
}

function harness(overrides: Partial<SlackOwnerCardDependencies> = {}) {
  const jobs: ChannelOutboundJob[] = [];
  const receipts = new Map<string, { platformMessageId?: string }>();
  const refreshed: string[] = [];
  const deps: SlackOwnerCardDependencies = {
    publishOutbound: async (job) => {
      jobs.push(job);
    },
    getDecision,
    resolveOwnerDm: () => ({ platformChatId: "D0OWNER", canonicalChatId: "chat-dm" }),
    getReceipt: (key) => receipts.get(key) ?? null,
    getFinalFailure: () => null,
    refreshRoot: async (requestId) => {
      refreshed.push(requestId);
    },
    now: () => 1_000,
    ...overrides,
  };
  return { deps, jobs, receipts, refreshed };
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

describe("the decision card in the owner's DM", () => {
  it("is posted as its own message in the owner's DM, then drawn with one button per option, then recorded", async () => {
    const origin = await thread();
    const decision = ask(origin);
    const id = ownerCardEmissionId(decision.id, decision.revision, "contact-owner");
    const { deps, jobs, receipts, refreshed } = harness();

    // First pass: one plain post, top level (no thread), in the owner's DM, kept receipt; not clickable yet.
    await reconcileSlackOwnerDecisionCards(deps);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]!.request.content).toMatchObject({ type: "text" });
    expect((jobs[0]!.request.content as { text: string }).text).toBe(
      "Decisão pendente para você: Qual cor usamos no teste?",
    );
    expect(jobs[0]!.request.targetChatId).toBe("D0OWNER");
    expect(jobs[0]!.request.targetThreadId).toBeUndefined();
    expect(jobs[0]!.request.retainReceipt).toBe(true);
    expect(jobs[0]!.request.idempotencyKey).toBe(ownerCardPostKey(id));
    expect(getOwnerCardEmission(id)?.status).toBe("pending");

    // Second pass, receipt known: the same message becomes the card, and only then is it recorded as shown.
    receipts.set(ownerCardPostKey(id), { platformMessageId: "1713000000.000900" });
    await reconcileSlackOwnerDecisionCards(deps);
    expect(jobs).toHaveLength(2);
    expect((jobs[1]!.request.content as { providerMessageId: string }).providerMessageId).toBe("1713000000.000900");
    const card = editedCard(jobs[1]!);
    expect(card.text).toContain("Decisão · TESTE DO SISTEMA DE DECISÃO");
    expect(buttonTexts(card.blocks)).toEqual(["roxo", "azul", "verde", "Outra resposta…"]);
    expect(getOwnerCardEmission(id)).toMatchObject({
      status: "shown",
      conversationRef: "D0OWNER",
      messageRef: "1713000000.000900",
      instanceId: "fixture-slack",
    });
    expect(refreshed).toEqual(["thread-owner-card"]);

    // A shown card that is still current is no work: nothing is posted again.
    await reconcileSlackOwnerDecisionCards(deps);
    expect(jobs).toHaveLength(2);
  });

  it("a receipt that does not name the message yet draws nothing and records nothing", async () => {
    const origin = await thread();
    const decision = ask(origin);
    const id = ownerCardEmissionId(decision.id, decision.revision, "contact-owner");
    const { deps, jobs, receipts } = harness();
    await reconcileSlackOwnerDecisionCards(deps);
    receipts.set(ownerCardPostKey(id), {});
    await reconcileSlackOwnerDecisionCards(deps);
    expect(jobs).toHaveLength(1);
    expect(getOwnerCardEmission(id)?.status).toBe("pending");
  });

  it("is rewritten without buttons once answered, saying what was recorded", async () => {
    const origin = await thread();
    const decision = ask(origin);
    const id = ownerCardEmissionId(decision.id, decision.revision, "contact-owner");
    const { deps, jobs, receipts } = harness();
    await reconcileSlackOwnerDecisionCards(deps);
    receipts.set(ownerCardPostKey(id), { platformMessageId: "1713000000.000900" });
    await reconcileSlackOwnerDecisionCards(deps);
    answerDecisionRecord(decision.id, "roxo", "contact-owner", undefined, "o1");
    await reconcileSlackOwnerDecisionCards(deps);
    expect(jobs).toHaveLength(3);
    const settled = editedCard(jobs[2]!);
    expect(buttonTexts(settled.blocks)).toEqual([]);
    expect(JSON.stringify(settled.blocks)).toContain("Resposta registrada: roxo");
    expect(getOwnerCardEmission(id)).toMatchObject({ status: "settled", settledState: "answered" });
  });

  it("a new wording settles the old card as changed and posts a new card for the new revision", async () => {
    const origin = await thread();
    const first = ask(origin);
    const oldId = ownerCardEmissionId(first.id, 1, "contact-owner");
    const { deps, jobs, receipts } = harness();
    await reconcileSlackOwnerDecisionCards(deps);
    receipts.set(ownerCardPostKey(oldId), { platformMessageId: "1713000000.000900" });
    await reconcileSlackOwnerDecisionCards(deps);
    ask(origin, { ...CHOICE, question: "Qual cor usamos no teste 2?" });
    await reconcileSlackOwnerDecisionCards(deps);
    expect(getOwnerCardEmission(oldId)).toMatchObject({ status: "settled", settledState: "revised" });
    expect(JSON.stringify(editedCard(jobs[2]!).blocks)).toContain("A pergunta mudou");
    const posted = jobs.slice(3).map((job) => job.request.idempotencyKey);
    expect(posted).toContain(ownerCardPostKey(ownerCardEmissionId(first.id, 2, "contact-owner")));
  });

  it("without a DM with the app it fails with the reason and posts nothing (the root keeps its buttons)", async () => {
    const origin = await thread();
    const decision = ask(origin);
    const id = ownerCardEmissionId(decision.id, decision.revision, "contact-owner");
    const { deps, jobs } = harness({ resolveOwnerDm: () => null });
    await advanceOwnerCard(getOwnerCardEmission(id)!, deps);
    expect(jobs).toHaveLength(0);
    expect(getOwnerCardEmission(id)).toMatchObject({ status: "failed", lastError: "NO_OWNER_DM" });
  });

  it("a question answered before its card was ever posted settles without posting", async () => {
    const origin = await thread();
    const decision = ask(origin);
    const id = ownerCardEmissionId(decision.id, decision.revision, "contact-owner");
    answerDecisionRecord(decision.id, "azul", "contact-owner");
    const { deps, jobs } = harness();
    await reconcileSlackOwnerDecisionCards(deps);
    expect(jobs).toHaveLength(0);
    expect(getOwnerCardEmission(id)).toMatchObject({ status: "settled", settledState: "answered" });
  });
});

describe("the thread's root card once the decision's card is in the DM", () => {
  it("names the decision without its buttons while the DM card is shown; before that it offers them", async () => {
    const origin = await thread();
    const decision = ask(origin);
    const jobs: ChannelOutboundJob[] = [];
    const render = async () => {
      resetThreadCardStatesForTests();
      await updateSlackThreadCard(getSlackThreadLifecycle("thread-owner-card")!, { status: "open" }, {
        publishOutbound: async (job: ChannelOutboundJob) => {
          jobs.push(job);
        },
        publishPrompt: async () => {},
        publishEvent: async () => {},
      } as never);
      const content = jobs.at(-1)!.request.content as { threadCard: { status: string; decisions?: unknown[] } };
      return content.threadCard;
    };
    const before = await render();
    expect(before.status).toBe("waiting");
    expect(before.decisions).toHaveLength(1);
    markOwnerCardShown(ownerCardEmissionId(decision.id, decision.revision, "contact-owner"), {
      instanceId: "fixture-slack",
      conversationRef: "D0OWNER",
      messageRef: "1713000000.000900",
    });
    const after = await render();
    expect(after.status).toBe("waiting");
    expect(after.decisions).toBeUndefined();
  });
});
