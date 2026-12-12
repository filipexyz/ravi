import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { getDb } from "../router/router-db.js";
import { runThreadMutation } from "../threads/schema-fence.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import {
  OWNER_CARD_MAX_COPIES,
  OWNER_CARD_MAX_POST_ATTEMPTS,
  OWNER_CARD_MIN_INTERVAL_MS,
  OWNER_CARD_REMIND_AFTER_MESSAGES,
  OWNER_CARD_TTL_MS,
  deferOwnerCard,
  findOwnerCardByMessage,
  findShownOwnerCard,
  listOwnerCardDecisionsWithWork,
  listOwnerCardEmissions,
  markOwnerCardShown,
  nextOwnerCardCopy,
  ownerCardCopyDue,
  ownerCardEmissionId,
  ownerCardTargetState,
  retireOwnerCardCopiesExcept,
} from "./card-emissions.js";
import { answerDecisionRecord, askDecisionRecord, getDecision, retireDecisionForWait } from "./store.js";
import type { Decision, DecisionOrigin } from "./types.js";

let state: string | null = null;
beforeEach(async () => {
  state = await createIsolatedRaviState("ravi-decision-card-emissions-");
});
afterEach(async () => {
  await cleanupIsolatedRaviState(state);
  state = null;
});

const THREAD: DecisionOrigin = { type: "thread", id: "thread-card", chatId: "chat-thread", sessionKey: "sk-child" };
const DM = { instanceId: "fixture-slack", conversationRef: "D0OWNER", messageRef: "1713000000.000500" };

function askHuman(ask = "Qual cor usamos no teste?", blocks = true, key = "cor") {
  return askDecisionRecord(THREAD, { key, ask, ownerType: "human", ownerId: "contact-owner", blocks }).decision;
}

describe("a decision that may come back to the owner's DM: one pending copy, written with the question", () => {
  it("a blocking thread question owned by a person gets its first copy, pending, for its revision", () => {
    const decision = askHuman();
    expect(listOwnerCardEmissions(decision.id)).toEqual([
      expect.objectContaining({
        id: ownerCardEmissionId(decision.id, 1, "contact-owner", 1),
        revision: 1,
        copy: 1,
        surface: "owner_dm",
        recipientContactId: "contact-owner",
        status: "pending",
        postedAt: null,
      }),
    ]);
  });

  it("a question that does not block, for an agent, without owner, or of a task gets no copy", () => {
    const loose = askHuman("Sem bloquear?", false, "solta");
    const agent = askDecisionRecord(THREAD, {
      key: "a",
      ask: "Agent?",
      ownerType: "agent",
      ownerId: "main",
      blocks: true,
    });
    const none = askDecisionRecord(THREAD, { key: "u", ask: "Ninguém?", ownerType: "unassigned", blocks: true });
    const task = askDecisionRecord(
      { type: "task", id: "task-x", chatId: null, sessionKey: null },
      { key: "t", ask: "Task?", ownerType: "human", ownerId: "contact-owner", blocks: true },
    );
    for (const decision of [loose, agent.decision, none.decision, task.decision])
      expect(listOwnerCardEmissions(decision.id)).toHaveLength(0);
  });

  it("asking the same question again adds nothing; a new wording gets its own first copy", () => {
    const first = askHuman();
    askHuman();
    expect(listOwnerCardEmissions(first.id)).toHaveLength(1);
    askHuman("Qual cor usamos no teste 2?");
    expect(listOwnerCardEmissions(first.id).map((c) => [c.revision, c.copy])).toEqual([
      [1, 1],
      [2, 1],
    ]);
  });
});

describe("when the next copy is due at the end of the conversation", () => {
  const decision = (over: Partial<Decision> = {}) =>
    ({
      id: "dec_x",
      status: "open",
      blocks: true,
      origin: THREAD,
      ownerType: "human",
      ownerId: "contact-owner",
      revision: 1,
      revisedAt: 0,
      ...over,
    }) as Decision;
  const T = 60 * 60_000;

  it("not while the place the person last saw it is still near the end; yes once pushed up by enough messages", () => {
    const d = decision();
    expect(ownerCardCopyDue(d, [], { now: T, anchorAt: 1, messagesAfter: OWNER_CARD_REMIND_AFTER_MESSAGES - 1 })).toBe(
      false,
    );
    expect(ownerCardCopyDue(d, [], { now: T, anchorAt: 1, messagesAfter: OWNER_CARD_REMIND_AFTER_MESSAGES })).toBe(
      true,
    );
  });

  it("at once when the decision is not visible in that conversation at all (the thread lives elsewhere)", () => {
    expect(ownerCardCopyDue(decision(), [], { now: T, anchorAt: null, messagesAfter: 0 })).toBe(true);
  });

  it("never sooner than the minimum interval after the last copy, never past the copy cap or the TTL", () => {
    const pushed = { anchorAt: 1, messagesAfter: 99 };
    const shownAt = (postedAt: number) => ({ revision: 1, status: "shown" as const, postedAt });
    expect(ownerCardCopyDue(decision(), [shownAt(T)], { now: T + OWNER_CARD_MIN_INTERVAL_MS - 1, ...pushed })).toBe(
      false,
    );
    expect(ownerCardCopyDue(decision(), [shownAt(T)], { now: T + OWNER_CARD_MIN_INTERVAL_MS, ...pushed })).toBe(true);
    const many = Array.from({ length: OWNER_CARD_MAX_COPIES }, () => shownAt(1));
    expect(ownerCardCopyDue(decision(), many, { now: T, ...pushed })).toBe(false);
    expect(ownerCardCopyDue(decision(), [], { now: OWNER_CARD_TTL_MS, ...pushed })).toBe(false);
  });

  it("never for a decision that is answered, withdrawn, or does not block", () => {
    const pushed = { now: T, anchorAt: null, messagesAfter: 99 };
    for (const d of [decision({ status: "answered" }), decision({ status: "superseded" }), decision({ blocks: false })])
      expect(ownerCardCopyDue(d, [], pushed)).toBe(false);
  });
});

describe("what a copy must show, from the decision's current state", () => {
  it("open while open at the copy's revision; then answered, revised, withdrawn", () => {
    const decision = askHuman();
    const copy = { decisionId: decision.id, revision: 1 };
    expect(ownerCardTargetState(copy, getDecision)).toBe("open");
    askHuman("Outra pergunta?");
    expect(ownerCardTargetState(copy, getDecision)).toBe("revised");
    expect(ownerCardTargetState({ decisionId: decision.id, revision: 2 }, getDecision)).toBe("open");
    answerDecisionRecord(decision.id, "roxo", "contact-owner");
    expect(ownerCardTargetState({ decisionId: decision.id, revision: 2 }, getDecision)).toBe("answered");
    expect(ownerCardTargetState(copy, getDecision)).toBe("revised");
    const withdrawn = askHuman("Retirada?", true, "w");
    retireDecisionForWait(withdrawn.id, "test");
    expect(ownerCardTargetState({ decisionId: withdrawn.id, revision: 1 }, getDecision)).toBe("withdrawn");
    expect(ownerCardTargetState({ decisionId: "dec_missing", revision: 1 }, getDecision)).toBe("withdrawn");
  });
});

describe("one copy in force: a click is checked against it", () => {
  it("matches only the copy in force, on its own conversation, message and revision", () => {
    const decision = askHuman();
    const id = ownerCardEmissionId(decision.id, 1, "contact-owner", 1);
    const click = {
      decisionId: decision.id,
      revision: 1,
      conversationRef: DM.conversationRef,
      messageRef: DM.messageRef,
    };
    expect(findShownOwnerCard(click)).toBeNull();
    expect(markOwnerCardShown(id, DM)).toBe(true);
    expect(findShownOwnerCard(click)?.id).toBe(id);
    expect(findShownOwnerCard({ ...click, conversationRef: "D0OTHER" })).toBeNull();
    expect(findShownOwnerCard({ ...click, messageRef: "1713000000.000501" })).toBeNull();
    expect(findShownOwnerCard({ ...click, revision: 2 })).toBeNull();
  });

  it("a newer copy retires the previous one: its click answers nothing from then on", () => {
    const decision = askHuman();
    const first = ownerCardEmissionId(decision.id, 1, "contact-owner", 1);
    markOwnerCardShown(first, DM);
    const second = nextOwnerCardCopy(getDecision(decision.id)!)!;
    expect(second.copy).toBe(2);
    // Asking for the next copy again while one is pending adds nothing.
    expect(nextOwnerCardCopy(getDecision(decision.id)!)!.id).toBe(second.id);
    markOwnerCardShown(second.id, { ...DM, messageRef: "1713000000.000700" });
    expect(retireOwnerCardCopiesExcept(decision.id, second.id)).toBe(1);
    expect(
      findShownOwnerCard({
        decisionId: decision.id,
        revision: 1,
        conversationRef: DM.conversationRef,
        messageRef: DM.messageRef,
      }),
    ).toBeNull();
    expect(findOwnerCardByMessage(DM.conversationRef, DM.messageRef)?.status).toBe("retired");
    expect(
      listOwnerCardEmissions(decision.id)
        .filter((c) => c.status === "shown")
        .map((c) => c.id),
    ).toEqual([second.id]);
  });
});

describe("the work list and failures", () => {
  it("lists decisions with a copy to post, to keep checking or to remove; not one whose copies are all settled", () => {
    const decision = askHuman();
    expect(listOwnerCardDecisionsWithWork()).toEqual([decision.id]);
    runThreadMutation(getDb(), "UPDATE decision_card_emissions SET status='settled'");
    expect(listOwnerCardDecisionsWithWork()).toEqual([]);
  });

  it("a copy that never gets posted gives up after a bounded number of attempts", () => {
    const decision = askHuman();
    const id = ownerCardEmissionId(decision.id, 1, "contact-owner", 1);
    for (let attempt = 0; attempt < OWNER_CARD_MAX_POST_ATTEMPTS; attempt++) deferOwnerCard(id, "OUTBOUND_PENDING", 0);
    const row = getDb().query("SELECT status,last_error FROM decision_card_emissions WHERE id=?").get(id) as {
      status: string;
      last_error: string;
    };
    expect(row.status).toBe("failed");
    expect(row.last_error).toContain("GAVE_UP");
  });
});
