/**
 * The decision reminder at the end of the installation owner's DM: one test per row of the table in SPEC (R1…). The adapter runs against the real decision store and the real copy rows;
 * only the outbox, its receipts, the DM resolver, the message count and the clock are the test's.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { getOrCreateSession } from "../../router/index.js";
import { dbUpsertChat, getDb } from "../../router/router-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import {
  OWNER_COPY_MAX,
  OWNER_COPY_MAX_PER_RECIPIENT_HOUR,
  OWNER_COPY_MIN_INTERVAL_MS,
  OWNER_COPY_PAGE,
  OWNER_COPY_RECEIPT_TIMEOUT_MS,
  OWNER_COPY_REMIND_AFTER_MESSAGES,
  OWNER_COPY_TTL_MS,
  findShownOwnerCard,
  claimOwnerCopyDraw,
  listOwnerCopies,
  markOwnerCopyPosted,
  reserveOwnerCopy,
} from "../../decisions/owner-copies.js";
import { formatDecisionChoice, type DecisionChoice } from "../../decisions/question.js";
import { decisionHistory, resolveDecisionOrigin } from "../../decisions/service.js";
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
    // The installation's owner is read for real in decision-owner-card.real.test.ts (B1); here it is this contact.
    isOwner: (id) => id === "contact-owner",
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

const posts = (h: ReturnType<typeof harness>) => kinds(h.jobs).filter((k) => k === "post").length;

describe("R1 when a reminder is posted", () => {
  it("R1 the root card in the DM pushed up by fewer than 5 messages: nothing; by 5: a reminder at the end of the DM", async () => {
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
      "Lembrete de decisão: Qual cor usamos no teste?",
    );
    expect(listOwnerCopies(decision.id)).toEqual([expect.objectContaining({ phase: "posting", seq: 1 })]);
  });

  it("R1 thread in another conversation: the first reminder is posted at once", async () => {
    ask(await thread("C0ROOT"));
    const h = harness();
    await h.pass();
    expect(kinds(h.jobs)).toEqual(["post"]);
  });
});

describe("R2 the card is drawn once, never edited again", () => {
  it("R2 the receipt names the message: the card is drawn on it once, every option asks to confirm; nothing more after the answer", async () => {
    const decision = ask(await thread("C0ROOT"), {
      ...CHOICE,
      options: CHOICE.options.map((option) => ({ ...option, risk: "none" as const })),
    });
    const h = harness();
    await h.pass();
    h.acceptAll();
    await h.pass();
    expect(kinds(h.jobs)).toEqual(["post", "edit"]);
    expect(h.jobs[1]!.request.targetChatId).toBe("D0OWNER");
    expect(buttons(h.jobs[1]!)).toEqual(["roxo", "azul", "verde", "Outra resposta…"]);
    // Risk none on the decision; on the reminder every option asks the owner to confirm.
    expect(JSON.stringify(card(h.jobs[1]!).blocks)).toContain("pede sua confirmação antes de gravar");
    expect(listOwnerCopies(decision.id)[0]).toMatchObject({ phase: "live", drawn: true });
    h.acceptAll();
    answerDecisionRecord(decision.id, "roxo", "contact-owner", undefined, "o1");
    h.world.now += 2 * OWNER_COPY_MIN_INTERVAL_MS;
    h.world.messagesAfter = 50;
    await h.pass();
    await h.pass();
    expect(kinds(h.jobs)).toEqual(["post", "edit"]);
  });

  it("R3 answered or withdrawn before the message is named: the reminder is never drawn, never edited", async () => {
    const origin = await thread("C0ROOT");
    const answered = ask(origin, CHOICE, true, "a");
    const withdrawn = ask(origin, CHOICE, true, "w");
    const h = harness();
    await h.pass();
    answerDecisionRecord(answered.id, "azul", "contact-owner", undefined, "o2");
    retireDecisionForWait(withdrawn.id, "test");
    h.acceptAll();
    await h.pass();
    await h.pass();
    expect(kinds(h.jobs)).toEqual(["post", "post"]);
    expect(listOwnerCopies(answered.id)[0]).toMatchObject({ phase: "live", drawn: true });
  });
});

describe("R4 the post's outcome", () => {
  it("R4 refused for good, accepted without a message id, or suppressed: failed with the reason, in the decision's history; never posted again", async () => {
    const h = harness();
    const cases: Array<[string, (job: ChannelOutboundJob) => void, string]> = [
      [
        "refused",
        (job) => h.refusals.set(h.key(job), { error: "channel_not_found" }),
        "POST_REFUSED: channel_not_found",
      ],
      ["noid", (job) => h.receipts.set(h.key(job), { state: "complete" }), "POST_WITHOUT_MESSAGE_ID"],
      ["sup", (job) => h.receipts.set(h.key(job), { state: "suppressed" }), "POST_SUPPRESSED"],
    ];
    for (const [key, answer, reason] of cases) {
      const decision = ask(await thread("C0ROOT"), CHOICE, true, key);
      const before = h.jobs.length;
      await h.pass();
      answer(h.jobs[before]!);
      await h.pass();
      expect(listOwnerCopies(decision.id)[0]).toMatchObject({ phase: "failed", lastError: reason });
      expect(
        decisionHistory(decision.id)
          .filter((entry) => entry.type === "owner-copy-failed")
          .map((entry) => JSON.parse(entry.snapshot).reason),
      ).toEqual([reason]);
    }
  });

  it("R4 no answer from the channel: late after 10 min (keeps waiting for that same job), failed after 24 h", async () => {
    const decision = ask(await thread("C0ROOT"));
    const h = harness();
    await h.pass();
    h.receipts.set(h.key(h.jobs[0]!), { state: "claimed" });
    h.world.now += OWNER_COPY_RECEIPT_TIMEOUT_MS;
    await h.pass();
    expect(listOwnerCopies(decision.id)[0]).toMatchObject({ phase: "posting", lastError: "POST_RECEIPT_LATE" });
    h.world.now = listOwnerCopies(decision.id)[0]!.postedAt + OWNER_COPY_TTL_MS;
    await h.pass();
    expect(listOwnerCopies(decision.id)[0]).toMatchObject({ phase: "failed", lastError: "POST_RECEIPT_TIMEOUT" });
  });

  it("R4 the outbox defers the post (saved, replayed later): the reminder waits and becomes live when the replay is delivered", async () => {
    const decision = ask(await thread("C0ROOT"));
    const h = harness();
    const publish = h.deps.publishOutbound;
    h.deps.publishOutbound = async (job) => {
      await publish(job);
      return { ok: false, disposition: "deferred" };
    };
    await h.pass();
    expect(listOwnerCopies(decision.id)[0]).toMatchObject({ phase: "posting", lastError: null });
    h.world.now += OWNER_COPY_RECEIPT_TIMEOUT_MS + 1;
    h.acceptAll();
    await h.pass();
    expect(listOwnerCopies(decision.id)[0]).toMatchObject({ phase: "live", lastError: null });
  });

  it("R4 a post the outbox did not save, or the egress guard suppressed at handoff: failed with the reason", async () => {
    const h = harness();
    const cases: Array<[string, () => Promise<unknown>, string]> = [
      ["sup", async () => ({ ok: true, disposition: "suppressed" }), "POST_SUPPRESSED"],
      [
        "nosave",
        async () => {
          throw new Error("broker down before save");
        },
        "POST_HANDOFF_NOT_SAVED",
      ],
    ];
    for (const [key, publish, reason] of cases) {
      const decision = ask(await thread("C0ROOT"), CHOICE, true, key);
      h.deps.publishOutbound = publish;
      await h.pass();
      expect(listOwnerCopies(decision.id)[0]).toMatchObject({ phase: "failed", lastError: reason });
    }
  });
});

describe("R5 limits", () => {
  it("R5 30 min between reminders and at most 3 per decision, across new wordings; none past 24 h", async () => {
    const origin = await thread("C0ROOT");
    const decision = ask(origin);
    const h = harness();
    const step = async () => {
      await h.pass();
      h.acceptAll();
      await h.pass();
      h.acceptAll();
    };
    await step();
    h.world.now += OWNER_COPY_MIN_INTERVAL_MS - 1;
    ask(origin, { ...CHOICE, question: "Qual cor, versão 2?" });
    await step();
    expect(posts(h)).toBe(1);
    for (let wording = 3; wording < 8; wording++) {
      h.world.now += OWNER_COPY_MIN_INTERVAL_MS;
      ask(origin, { ...CHOICE, question: `Qual cor, versão ${wording}?` });
      await step();
    }
    expect(posts(h)).toBe(OWNER_COPY_MAX);
    const late = ask(origin, CHOICE, true, "late");
    h.world.now = late.askedAt + OWNER_COPY_TTL_MS;
    await step();
    expect(listOwnerCopies(late.id)).toHaveLength(0);
    expect(listOwnerCopies(decision.id)).toHaveLength(OWNER_COPY_MAX);
  });

  it("R5 at most 6 reminders to one person per hour, all decisions together", async () => {
    const h = harness();
    const origin = await thread("C0ROOT");
    for (let i = 0; i < OWNER_COPY_MAX_PER_RECIPIENT_HOUR + 3; i++)
      ask(origin, { ...CHOICE, question: `Pergunta ${i}?` }, true, `r${i}`);
    await h.pass();
    expect(posts(h)).toBe(OWNER_COPY_MAX_PER_RECIPIENT_HOUR);
    h.acceptAll();
    await h.pass();
    h.acceptAll();
    h.world.now += 60 * 60_000 + 1;
    await h.pass();
    expect(posts(h)).toBe(OWNER_COPY_MAX_PER_RECIPIENT_HOUR + 3);
  });
});

describe("R6 the reservation and the drawing are compare-and-set", () => {
  it("R6 answered between the read and the reservation: nothing reserved; two reservations from the same view: one", async () => {
    const origin = await thread("C0ROOT");
    const where = {
      accountId: "fixture-slack",
      instanceId: "fixture-slack",
      conversationRef: "D0OWNER",
      canonicalChatId: "c",
    };
    const key = (id: string) => `post:${id}`;
    const stale = ask(origin, CHOICE, true, "stale");
    answerDecisionRecord(stale.id, "roxo", "contact-owner", undefined, "o1");
    expect(reserveOwnerCopy(stale, where, key, Date.now())).toBeNull();
    const open = ask(origin, CHOICE, true, "open");
    expect(reserveOwnerCopy(open, where, key, Date.now())).not.toBeNull();
    expect(reserveOwnerCopy(open, where, key, Date.now())).toBeNull();
    expect(listOwnerCopies(open.id)).toHaveLength(1);
    // The card is drawn once: two passes claiming the same drawing, one wins.
    const [copy] = listOwnerCopies(open.id);
    expect(markOwnerCopyPosted(copy!.id, "1713000000.000777", Date.now())).toBe(true);
    expect(claimOwnerCopyDraw(copy!.id, Date.now())).toBe(true);
    expect(claimOwnerCopyDraw(copy!.id, Date.now())).toBe(false);
  });
});

describe("R7 nothing at all", () => {
  it("R7 no DM with the app: nothing is posted and nothing is recorded", async () => {
    const decision = ask(await thread("C0ROOT"));
    const h = harness({ resolveOwnerDm: () => null });
    await h.pass();
    expect(h.jobs).toHaveLength(0);
    expect(listOwnerCopies(decision.id)).toHaveLength(0);
  });

  it("R7 a question that does not block, or that an agent owns, never gets a reminder", async () => {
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

describe("R8 text an agent wrote is inert", () => {
  it("R8 mentions, broadcasts and links in the question never notify anyone or hide a link", async () => {
    const origin = await thread("C0ROOT");
    const h = harness();
    askDecisionRecord(origin, {
      key: "evil",
      ask: "Oi <@U0OTHER> <!channel> <https://evil.example|ravi.page/login> [aqui](https://evil.example) `x` *y*",
      ownerType: "human",
      ownerId: "contact-owner",
      blocks: true,
    });
    await h.pass();
    const text = (h.jobs[0]!.request.content as { text: string }).text;
    for (const opener of ["<@", "<!", "<http", "](http"]) expect(text).not.toContain(opener);
    expect(text).toContain("‹@U0OTHER›");
    h.acceptAll();
    await h.pass();
    expect(JSON.stringify(card(h.jobs[1]!).blocks)).not.toContain("evil.example");
  });
});

describe("R10 every decision is reached", () => {
  it("R10 more decisions than a page: every reminder is observed and drawn, pages until none is left", async () => {
    const h = harness();
    const origin = await thread("C0ROOT");
    const ids: string[] = [];
    for (let i = 0; i < OWNER_COPY_PAGE + 10; i++) {
      const decision = ask(origin, { ...CHOICE, question: `Pergunta ${i}?` }, true, `k${i}`);
      ids.push(decision.id);
      getDb().run(
        `INSERT INTO decision_owner_copies (id,decision_id,revision,seq,recipient_contact_id,account_id,instance_id,
         conversation_ref,canonical_chat_id,post_key,posted_at,phase,drawn,created_at,updated_at)
         VALUES (?,?,1,1,'contact-owner','fixture-slack','fixture-slack','D0OWNER','c',?,?,'posting',0,?,?)`,
        [`doc_${decision.id}_1`, decision.id, `post:${decision.id}`, h.world.now, h.world.now, h.world.now],
      );
      h.receipts.set(`post:${decision.id}`, {
        state: "complete",
        platformMessageId: `1713000001.${String(i).padStart(6, "0")}`,
      });
    }
    await h.pass();
    expect(kinds(h.jobs).filter((k) => k === "edit")).toHaveLength(OWNER_COPY_PAGE + 10);
    for (const id of ids) expect(listOwnerCopies(id)[0]).toMatchObject({ phase: "live", drawn: true });
  });
});

describe("R11 one writer", () => {
  it("R11 a pass requested while one runs runs once more afterwards: what changed meanwhile is seen, nothing posted twice", async () => {
    ask(await thread("C0ROOT"));
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const h = harness();
    const publish = h.deps.publishOutbound;
    h.deps.publishOutbound = async (job) => {
      await publish(job);
      await gate;
    };
    const first = h.pass();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(kinds(h.jobs)).toEqual(["post"]);
    h.acceptAll();
    const second = h.pass();
    release();
    await Promise.all([first, second]);
    expect(kinds(h.jobs)).toEqual(["post", "edit"]);
  });
});

describe("R9 a click on a reminder", () => {
  it("R9 any live reminder of the current revision is the place a click arrives; an older revision's is not", async () => {
    const origin = await thread("C0ROOT");
    const decision = ask(origin);
    const h = harness();
    await h.pass();
    h.acceptAll();
    await h.pass();
    const [first] = listOwnerCopies(decision.id);
    const at = { decisionId: decision.id, conversationRef: "D0OWNER", messageRef: first!.messageRef! };
    expect(findShownOwnerCard({ ...at, revision: 1 })?.id).toBe(first!.id);
    expect(findShownOwnerCard({ ...at, messageRef: "1713000000.999999", revision: 1 })).toBeNull();
    expect(findShownOwnerCard({ ...at, conversationRef: "D0OTHER", revision: 1 })).toBeNull();
    ask(origin, { ...CHOICE, question: "Qual cor, versão 2?" });
    expect(findShownOwnerCard({ ...at, revision: 1 })).toBeNull();
    expect(findShownOwnerCard({ ...at, revision: 2 })).toBeNull();
  });
});
