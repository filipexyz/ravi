/**
 * The decision comes back to the end of the owner's DM: the design table (desired × observed × smallest action), one
 * test per row, named by the row id (D1…). The adapter runs against the real decision store and the real copy rows;
 * only the outbox, its receipts, the DM resolver, the message count and the clock are the test's.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { getOrCreateSession } from "../../router/index.js";
import { dbUpsertChat } from "../../router/router-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import {
  OWNER_COPY_MAX,
  OWNER_COPY_MAX_ACTION_ATTEMPTS,
  OWNER_COPY_MIN_INTERVAL_MS,
  OWNER_COPY_PAGE,
  OWNER_COPY_RECEIPT_TIMEOUT_MS,
  OWNER_COPY_REMIND_AFTER_MESSAGES,
  OWNER_COPY_TTL_MS,
  findShownOwnerCard,
  listOwnerCopies,
} from "../../decisions/owner-copies.js";
import { formatDecisionChoice, type DecisionChoice } from "../../decisions/question.js";
import { resolveDecisionOrigin } from "../../decisions/service.js";
import { answerDecisionRecord, askDecisionRecord, getDecision, retireDecisionForWait } from "../../decisions/store.js";
import type { DecisionOrigin } from "../../decisions/types.js";
import type { ChannelOutboundJob } from "../outbound-stream.js";
import { buildSlackThreadCard } from "./thread-card.js";
import { createSlackThreadLifecycle, markSlackThreadRootDelivered } from "./thread-lifecycle-store.js";
import { finalizeSlackThreadCreation } from "./thread-lifecycle.js";
import {
  reconcileSlackOwnerDecisionCards,
  type OwnerCardReceipt,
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

let threads = 0;
async function thread(rootChat = "D0OWNER"): Promise<DecisionOrigin> {
  const requestId = `thread-owner-card-${++threads}`;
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
    requestId,
    parentSessionKey: "decision-parent",
    parentSessionName: "decision-parent",
    accountId: "fixture-slack",
    instanceId: "fixture-slack",
    platformChatId: rootChat,
    rootCanonicalChatId: root.id,
    initialPrompt: "TESTE DO SISTEMA DE DECISÃO\nBrief.",
  });
  markSlackThreadRootDelivered({
    requestId,
    providerThreadId: `1713000000.00000${threads % 10}`,
    canonicalRootMessageId: `root-${threads}`,
  });
  const result = await finalizeSlackThreadCreation(requestId, {
    publishPrompt: async () => {},
    publishEvent: async () => {},
  });
  return resolveDecisionOrigin(undefined, result.childSessionName!);
}

function ask(origin: DecisionOrigin, choice: DecisionChoice = CHOICE, blocks = true, key = "cor") {
  return askDecisionRecord(origin, {
    key,
    ask: formatDecisionChoice(choice),
    choice,
    ownerType: "human",
    ownerId: "contact-owner",
    blocks,
  }).decision;
}

/** The adapter's world: the outbox, its receipts and final refusals, the conversation's messages and the clock. */
function harness(overrides: Partial<SlackOwnerCardDependencies> = {}) {
  const jobs: ChannelOutboundJob[] = [];
  const receipts = new Map<string, OwnerCardReceipt>();
  const refusals = new Map<string, { error: string }>();
  const world = { messagesAfter: 0, now: Date.now(), dm: "D0OWNER" };
  const deps: SlackOwnerCardDependencies = {
    publishOutbound: async (job) => {
      jobs.push(job);
    },
    getDecision,
    resolveOwnerDm: () => ({ platformChatId: world.dm, canonicalChatId: `chat-${world.dm}` }),
    getReceipt: (key) => receipts.get(key) ?? null,
    getFinalFailure: (key) => refusals.get(key) ?? null,
    countMessagesAfter: () => world.messagesAfter,
    now: () => world.now,
    ...overrides,
  };
  const pass = () => reconcileSlackOwnerDecisionCards(deps);
  const key = (job: ChannelOutboundJob) => job.request.idempotencyKey;
  /** The provider accepted every job handed off so far that has no answer yet; a post gets the next message ts. */
  let ts = 900;
  const acceptAll = () => {
    for (const job of jobs)
      if (!receipts.has(key(job)) && !refusals.has(key(job)))
        receipts.set(
          key(job),
          job.request.content.type === "text"
            ? { state: "complete", platformMessageId: `1713000000.000${ts++}` }
            : { state: "complete" },
        );
  };
  return { deps, jobs, receipts, refusals, world, pass, acceptAll, key };
}

const kinds = (jobs: ChannelOutboundJob[]) =>
  jobs.map((job) => {
    const content = job.request.content as { type: string; actionId?: string };
    return content.type === "text" ? "post" : content.actionId === "message.edit" ? "edit" : "delete";
  });

function card(job: ChannelOutboundJob) {
  const content = job.request.content as { actionId?: string; text: string; threadCard?: never };
  expect(content.actionId).toBe("message.edit");
  return buildSlackThreadCard(content.text, content.threadCard!);
}

function buttons(job: ChannelOutboundJob) {
  return card(job)
    .blocks.flatMap((block) => (Array.isArray(block.elements) ? (block.elements as Record<string, unknown>[]) : []))
    .filter((element) => element.type === "button")
    .map((element) => (element.text as { text: string }).text);
}

/** Posts the copy, accepts it, draws it and accepts the drawing: one copy in force. */
async function showCopy(h: ReturnType<typeof harness>) {
  await h.pass();
  h.acceptAll();
  await h.pass();
  h.acceptAll();
  await h.pass();
}

describe("desired: open and wanted", () => {
  it("D1 root card in the DM pushed up by fewer than 5 messages: nothing; by 5: a notice is posted at the end of the DM", async () => {
    const decision = ask(await thread());
    const h = harness();
    h.world.messagesAfter = OWNER_COPY_REMIND_AFTER_MESSAGES - 1;
    await h.pass();
    expect(h.jobs).toHaveLength(0);
    h.world.messagesAfter = OWNER_COPY_REMIND_AFTER_MESSAGES;
    await h.pass();
    expect(kinds(h.jobs)).toEqual(["post"]);
    expect(h.jobs[0]!.request).toMatchObject({ targetChatId: "D0OWNER", retainReceipt: true });
    expect(h.jobs[0]!.request.targetThreadId).toBeUndefined();
    expect((h.jobs[0]!.request.content as { text: string }).text).toBe(
      "Decisão pendente para você: Qual cor usamos no teste?",
    );
    expect(listOwnerCopies(decision.id)).toEqual([expect.objectContaining({ phase: "posting", seq: 1 })]);
  });

  it("D2 thread in another conversation: the first copy is posted at once", async () => {
    ask(await thread("C0ROOT"));
    const h = harness();
    await h.pass();
    expect(kinds(h.jobs)).toEqual(["post"]);
  });

  it("D3 the receipt names the message: the copy is live and is drawn as the open card in the same conversation", async () => {
    const decision = ask(await thread("C0ROOT"));
    const h = harness();
    await h.pass();
    h.acceptAll();
    await h.pass();
    expect(kinds(h.jobs)).toEqual(["post", "edit"]);
    expect(h.jobs[1]!.request.targetChatId).toBe("D0OWNER");
    expect(buttons(h.jobs[1]!)).toEqual(["roxo", "azul", "verde", "Outra resposta…"]);
    expect(JSON.stringify(card(h.jobs[1]!).blocks)).toContain("pede sua confirmação antes de gravar");
    // Not drawn until the provider accepts the edit.
    expect(listOwnerCopies(decision.id)[0]).toMatchObject({ phase: "live", drawnKey: null });
    h.acceptAll();
    await h.pass();
    expect(listOwnerCopies(decision.id)[0]).toMatchObject({ phase: "live", drawnKey: "open:1", actionKey: null });
    expect(kinds(h.jobs)).toEqual(["post", "edit"]);
  });

  it("D4 (B6) a receipt claimed without a message id: waits; past the timeout the copy fails with the reason", async () => {
    const decision = ask(await thread("C0ROOT"));
    const h = harness();
    await h.pass();
    h.receipts.set(h.key(h.jobs[0]!), { state: "claimed" });
    await h.pass();
    expect(listOwnerCopies(decision.id)[0]!.phase).toBe("posting");
    h.world.now += OWNER_COPY_RECEIPT_TIMEOUT_MS;
    await h.pass();
    expect(listOwnerCopies(decision.id)[0]).toMatchObject({ phase: "failed", lastError: "POST_RECEIPT_TIMEOUT" });
  });

  it("D5 (B6) a post refused for good, accepted without a message id, or suppressed: failed at once, with the reason", async () => {
    const h = harness();
    const cases: Array<[string, (job: ChannelOutboundJob) => void, string]> = [
      [
        "refused",
        (job) => h.refusals.set(h.key(job), { error: "channel_not_found" }),
        "POST_REFUSED: channel_not_found",
      ],
      ["no id", (job) => h.receipts.set(h.key(job), { state: "complete" }), "POST_WITHOUT_MESSAGE_ID"],
      ["suppressed", (job) => h.receipts.set(h.key(job), { state: "suppressed" }), "POST_SUPPRESSED"],
    ];
    for (const [key, answer, reason] of cases) {
      const decision = ask(await thread("C0ROOT"), CHOICE, true, `k-${key.replace(" ", "")}`);
      const before = h.jobs.length;
      await h.pass();
      answer(h.jobs[before]!);
      await h.pass();
      expect(listOwnerCopies(decision.id)[0]).toMatchObject({ phase: "failed", lastError: reason });
    }
  });

  it("D6 (B2) an edit the provider refuses is not recorded as drawn; retried; after the cap the copy fails", async () => {
    const decision = ask(await thread("C0ROOT"));
    const h = harness();
    await h.pass();
    h.acceptAll();
    for (let attempt = 1; attempt <= OWNER_COPY_MAX_ACTION_ATTEMPTS; attempt++) {
      await h.pass();
      const edit = h.jobs[h.jobs.length - 1]!;
      expect(kinds([edit])).toEqual(["edit"]);
      h.refusals.set(h.key(edit), { error: "cant_update_message" });
      await h.pass();
      if (attempt < OWNER_COPY_MAX_ACTION_ATTEMPTS)
        expect(listOwnerCopies(decision.id)[0]).toMatchObject({ phase: "live", drawnKey: null, attempts: attempt });
    }
    expect(listOwnerCopies(decision.id)[0]).toMatchObject({ phase: "failed" });
    expect(listOwnerCopies(decision.id)[0]!.lastError).toContain("GAVE_UP: cant_update_message");
    // A failed copy is not the copy in force: its click answers nothing.
    expect(
      findShownOwnerCard({
        decisionId: decision.id,
        revision: 1,
        conversationRef: "D0OWNER",
        messageRef: listOwnerCopies(decision.id)[0]!.messageRef!,
      }),
    ).toBeNull();
  });

  it("D6b (B2) an edit handed off with no answer from the provider within the timeout counts as a refusal", async () => {
    const decision = ask(await thread("C0ROOT"));
    const h = harness();
    await h.pass();
    h.acceptAll();
    await h.pass();
    // The outbox claimed the edit but the provider has not accepted it: not drawn.
    h.receipts.set(h.key(h.jobs[1]!), { state: "claimed" });
    await h.pass();
    expect(listOwnerCopies(decision.id)[0]).toMatchObject({ drawnKey: null, attempts: 0 });
    h.world.now += OWNER_COPY_RECEIPT_TIMEOUT_MS;
    await h.pass();
    expect(listOwnerCopies(decision.id)[0]).toMatchObject({
      phase: "live",
      drawnKey: null,
      attempts: 1,
      lastError: "ACTION_RECEIPT_TIMEOUT",
    });
  });

  it("D7 (B3, B2) pushed up again after 15 min: a new copy; the old stays in force until the new is live, then is removed", async () => {
    const decision = ask(await thread());
    const h = harness();
    h.world.messagesAfter = OWNER_COPY_REMIND_AFTER_MESSAGES;
    await showCopy(h);
    const [first] = listOwnerCopies(decision.id);
    const click = { decisionId: decision.id, revision: 1, conversationRef: "D0OWNER" };
    // Pushed again, too soon: nothing.
    await h.pass();
    expect(kinds(h.jobs)).toEqual(["post", "edit"]);
    h.world.now += OWNER_COPY_MIN_INTERVAL_MS;
    await h.pass();
    expect(kinds(h.jobs)).toEqual(["post", "edit", "post"]);
    expect(findShownOwnerCard({ ...click, messageRef: first!.messageRef! })?.id).toBe(first!.id);
    h.acceptAll();
    await h.pass();
    // The new copy is live (and drawn); the old one is no longer in force and is removed where it was posted.
    expect(kinds(h.jobs)).toEqual(["post", "edit", "post", "delete", "edit"]);
    expect(h.jobs[3]!.request).toMatchObject({ targetChatId: "D0OWNER" });
    expect((h.jobs[3]!.request.content as { providerMessageId: string }).providerMessageId).toBe(first!.messageRef!);
    expect(findShownOwnerCard({ ...click, messageRef: first!.messageRef! })).toBeNull();
    // Removal refused: still live (not gone), not in force, tried again.
    h.refusals.set(h.key(h.jobs[3]!), { error: "ratelimited" });
    h.receipts.set(h.key(h.jobs[4]!), { state: "complete" });
    await h.pass();
    expect(listOwnerCopies(decision.id)[0]).toMatchObject({ phase: "live", attempts: 1 });
    expect(kinds(h.jobs).at(-1)).toBe("delete");
    // Message already gone on Slack: the removal is done.
    h.refusals.set(h.key(h.jobs.at(-1)!), { error: "message_not_found" });
    await h.pass();
    expect(listOwnerCopies(decision.id)[0]!.phase).toBe("gone");
  });

  it("D8 (B3) two live copies, whatever left them so: only the highest sequence is in force; the other is removed", async () => {
    const decision = ask(await thread("C0ROOT"));
    const h = harness();
    await showCopy(h);
    h.world.now += OWNER_COPY_MIN_INTERVAL_MS;
    h.world.messagesAfter = OWNER_COPY_REMIND_AFTER_MESSAGES;
    await h.pass();
    // The process stops right after the second copy is named: both rows live, nothing else written.
    h.acceptAll();
    const copies = () => listOwnerCopies(decision.id);
    const { markOwnerCopyPosted } = await import("../../decisions/owner-copies.js");
    markOwnerCopyPosted(copies()[1]!.id, h.receipts.get(copies()[1]!.postKey)!.platformMessageId!, h.world.now);
    expect(copies().map((c) => c.phase)).toEqual(["live", "live"]);
    const at = (copy: number) => ({
      decisionId: decision.id,
      revision: 1,
      conversationRef: "D0OWNER",
      messageRef: copies()[copy]!.messageRef!,
    });
    expect(findShownOwnerCard(at(0))).toBeNull();
    expect(findShownOwnerCard(at(1))?.seq).toBe(2);
    await h.pass();
    expect(kinds(h.jobs).slice(-2).sort()).toEqual(["delete", "edit"]);
  });

  it("D11 (B4) an edit goes to the conversation recorded at the post, even when the resolver now names another DM", async () => {
    ask(await thread("C0ROOT"));
    const h = harness();
    await h.pass();
    h.world.dm = "D0SECOND";
    h.acceptAll();
    await h.pass();
    expect(kinds(h.jobs)).toEqual(["post", "edit"]);
    expect(h.jobs[1]!.request.targetChatId).toBe("D0OWNER");
  });

  it("D12 (B5) more decisions than a page: every one is reached, and one answered beyond the first page settles", async () => {
    const h = harness();
    const origin = await thread("C0ROOT");
    const ids: string[] = [];
    for (let i = 0; i < OWNER_COPY_PAGE + 10; i++)
      ids.push(ask(origin, { ...CHOICE, question: `Pergunta ${i}?` }, true, `k${i}`).id);
    await h.pass();
    expect(kinds(h.jobs).filter((k) => k === "post")).toHaveLength(OWNER_COPY_PAGE + 10);
    h.acceptAll();
    await h.pass();
    h.acceptAll();
    const last = [...ids].sort().at(-1)!;
    answerDecisionRecord(last, "roxo", "contact-owner", undefined, "o1");
    await h.pass();
    const settled = h.jobs.at(-1)!;
    expect(JSON.stringify(card(settled).blocks)).toContain("Resposta registrada: roxo");
    h.acceptAll();
    await h.pass();
    expect(listOwnerCopies(last)[0]!.phase).toBe("done");
  });

  it("D14 (B7) at most 6 copies per decision and 15 min between posts, across new wordings of the same question", async () => {
    const origin = await thread("C0ROOT");
    const decision = ask(origin);
    const h = harness();
    for (let wording = 1; wording <= OWNER_COPY_MAX + 2; wording++) {
      await h.pass();
      h.acceptAll();
      await h.pass();
      h.acceptAll();
      ask(origin, { ...CHOICE, question: `Qual cor usamos no teste ${wording}?` });
      await h.pass();
      h.acceptAll();
    }
    // The clock never moved: one post only. Then time passes between wordings: never more than 6 in all.
    expect(kinds(h.jobs).filter((k) => k === "post")).toHaveLength(1);
    for (let wording = 0; wording < OWNER_COPY_MAX + 2; wording++) {
      h.world.now += OWNER_COPY_MIN_INTERVAL_MS;
      ask(origin, { ...CHOICE, question: `Qual cor, versão ${wording}?` });
      await h.pass();
      h.acceptAll();
      await h.pass();
      h.acceptAll();
      await h.pass();
      h.acceptAll();
    }
    expect(kinds(h.jobs).filter((k) => k === "post")).toHaveLength(OWNER_COPY_MAX);
    expect(listOwnerCopies(decision.id)).toHaveLength(OWNER_COPY_MAX);
  });

  it("D17 a new wording: the old revision's copy is removed and the new revision comes back on its own", async () => {
    const origin = await thread("C0ROOT");
    const decision = ask(origin);
    const h = harness();
    await showCopy(h);
    ask(origin, { ...CHOICE, question: "Qual cor usamos no teste 2?" });
    h.world.now += OWNER_COPY_MIN_INTERVAL_MS;
    await h.pass();
    expect(kinds(h.jobs).slice(2)).toEqual(["delete", "post"]);
    expect(listOwnerCopies(decision.id).map((c) => [c.revision, c.phase])).toEqual([
      [1, "live"],
      [2, "posting"],
    ]);
  });
});

describe("desired: no buttons any more", () => {
  it("D9 (B1) answered while the notice waits for its receipt: once named, it is edited straight to the final note", async () => {
    const decision = ask(await thread("C0ROOT"));
    const h = harness();
    await h.pass();
    answerDecisionRecord(decision.id, "azul", "contact-owner", undefined, "o2");
    await h.pass();
    expect(kinds(h.jobs)).toEqual(["post"]);
    h.acceptAll();
    await h.pass();
    expect(kinds(h.jobs)).toEqual(["post", "edit"]);
    expect(buttons(h.jobs[1]!)).toEqual([]);
    expect(JSON.stringify(card(h.jobs[1]!).blocks)).toContain("Resposta registrada: azul");
    h.acceptAll();
    await h.pass();
    expect(listOwnerCopies(decision.id)[0]).toMatchObject({ phase: "done", drawnKey: "final:answered" });
  });

  it("D9b (B1) withdrawn while the notice waits for its receipt: edited to the withdrawn note", async () => {
    const decision = ask(await thread("C0ROOT"));
    const h = harness();
    await h.pass();
    retireDecisionForWait(decision.id, "test");
    h.acceptAll();
    await h.pass();
    expect(JSON.stringify(card(h.jobs[1]!).blocks)).toContain("Pedido retirado pela thread");
  });

  it("D10 answered while a copy is in force: the final note, done once accepted, and nothing posted again", async () => {
    const decision = ask(await thread());
    const h = harness();
    h.world.messagesAfter = OWNER_COPY_REMIND_AFTER_MESSAGES;
    await showCopy(h);
    answerDecisionRecord(decision.id, "roxo", "contact-owner", undefined, "o1");
    await h.pass();
    expect(kinds(h.jobs)).toEqual(["post", "edit", "edit"]);
    expect(JSON.stringify(card(h.jobs[2]!).blocks)).toContain("Resposta registrada: roxo");
    h.acceptAll();
    h.world.messagesAfter = 50;
    h.world.now += 10 * OWNER_COPY_MIN_INTERVAL_MS;
    await h.pass();
    await h.pass();
    expect(kinds(h.jobs)).toEqual(["post", "edit", "edit"]);
    expect(listOwnerCopies(decision.id)[0]!.phase).toBe("done");
  });

  it("D13 (B7) a receipt that arrives after the 24 h: drawn with the expired note, never with buttons; nothing new", async () => {
    const decision = ask(await thread("C0ROOT"));
    const h = harness();
    await h.pass();
    h.world.now = decision.askedAt + OWNER_COPY_TTL_MS + 1;
    h.acceptAll();
    await h.pass();
    expect(kinds(h.jobs)).toEqual(["post", "edit"]);
    expect(buttons(h.jobs[1]!)).toEqual([]);
    expect(JSON.stringify(card(h.jobs[1]!).blocks)).toContain("Ficou 24 h sem resposta");
  });
});

describe("desired: nothing at all", () => {
  it("D15 no DM with the app: nothing is posted and nothing is recorded", async () => {
    const decision = ask(await thread("C0ROOT"));
    const h = harness({ resolveOwnerDm: () => null });
    await h.pass();
    expect(h.jobs).toHaveLength(0);
    expect(listOwnerCopies(decision.id)).toHaveLength(0);
  });

  it("D16 a question that does not block, or that an agent owns, never comes back", async () => {
    const origin = await thread("C0ROOT");
    const loose = ask(origin, CHOICE, false, "solta");
    const agent = askDecisionRecord(origin, {
      key: "a",
      ask: "Agent?",
      ownerType: "agent",
      ownerId: "main",
      blocks: true,
    });
    const h = harness();
    await h.pass();
    expect(h.jobs).toHaveLength(0);
    expect(listOwnerCopies(loose.id)).toHaveLength(0);
    expect(listOwnerCopies(agent.decision.id)).toHaveLength(0);
  });
});

describe("one writer", () => {
  it("D20 a pass requested while one runs runs once more afterwards and posts nothing twice", async () => {
    ask(await thread("C0ROOT"));
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const h = harness();
    const publish = h.deps.publishOutbound;
    h.deps.publishOutbound = async (job) => {
      await gate;
      await publish(job);
    };
    const first = h.pass();
    const second = h.pass();
    release();
    await Promise.all([first, second]);
    expect(kinds(h.jobs)).toEqual(["post"]);
  });
});
