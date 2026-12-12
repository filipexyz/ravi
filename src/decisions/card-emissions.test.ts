import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { getDb } from "../router/router-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import {
  OWNER_CARD_MAX_POST_ATTEMPTS,
  decisionHasShownOwnerCard,
  decisionsOfferedOnThreadRoot,
  deferOwnerCard,
  findOwnerCardByMessage,
  findShownOwnerCard,
  listOwnerCardEmissions,
  listOwnerCardWork,
  markOwnerCardSettled,
  markOwnerCardShown,
  ownerCardEmissionId,
  ownerCardTargetState,
} from "./card-emissions.js";
import { answerDecisionRecord, askDecisionRecord, getDecision, retireDecisionForWait } from "./store.js";
import type { DecisionOrigin } from "./types.js";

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

function askHuman(ask = "Qual cor usamos no teste?", origin: DecisionOrigin = THREAD) {
  return askDecisionRecord(origin, { key: "cor", ask, ownerType: "human", ownerId: "contact-owner" }).decision;
}

describe("the card in the owner's DM: one row per revision, in the same write as the question", () => {
  it("a thread question owned by a person gets one pending card for its revision", () => {
    const decision = askHuman();
    const cards = listOwnerCardEmissions(decision.id);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({
      id: ownerCardEmissionId(decision.id, 1, "contact-owner"),
      revision: 1,
      surface: "owner_dm",
      recipientContactId: "contact-owner",
      status: "pending",
    });
  });

  it("a question for an agent, a question without owner and a task question get no card", () => {
    const agent = askDecisionRecord(THREAD, { key: "a", ask: "Agent?", ownerType: "agent", ownerId: "main" }).decision;
    const none = askDecisionRecord(THREAD, { key: "u", ask: "Ninguém?", ownerType: "unassigned" }).decision;
    const task = askDecisionRecord(
      { type: "task", id: "task-x", chatId: null, sessionKey: null },
      { key: "t", ask: "Task?", ownerType: "human", ownerId: "contact-owner" },
    ).decision;
    for (const decision of [agent, none, task]) expect(listOwnerCardEmissions(decision.id)).toHaveLength(0);
  });

  it("asking the same question again changes nothing; a new wording is a new revision with a new card", () => {
    const first = askHuman();
    askHuman();
    expect(listOwnerCardEmissions(first.id)).toHaveLength(1);
    const revised = askHuman("Qual cor usamos no teste 2?");
    expect(revised.revision).toBe(2);
    expect(listOwnerCardEmissions(first.id).map((card) => card.revision)).toEqual([1, 2]);
  });
});

describe("what a card must show, from the decision's current state", () => {
  it("open while open at the card's revision; then answered, revised, withdrawn", () => {
    const decision = askHuman();
    const card = { decisionId: decision.id, revision: 1 };
    expect(ownerCardTargetState(card, getDecision)).toBe("open");
    askHuman("Outra pergunta?");
    expect(ownerCardTargetState(card, getDecision)).toBe("revised");
    expect(ownerCardTargetState({ decisionId: decision.id, revision: 2 }, getDecision)).toBe("open");
    answerDecisionRecord(decision.id, "roxo", "contact-owner");
    expect(ownerCardTargetState({ decisionId: decision.id, revision: 2 }, getDecision)).toBe("answered");
    expect(ownerCardTargetState(card, getDecision)).toBe("revised");

    const withdrawn = askDecisionRecord(THREAD, {
      key: "w",
      ask: "Retirada?",
      ownerType: "human",
      ownerId: "contact-owner",
    }).decision;
    retireDecisionForWait(withdrawn.id, "test");
    expect(ownerCardTargetState({ decisionId: withdrawn.id, revision: 1 }, getDecision)).toBe("withdrawn");
    expect(ownerCardTargetState({ decisionId: "dec_missing", revision: 1 }, getDecision)).toBe("withdrawn");
  });
});

describe("a click is checked against the card the Ravi posted", () => {
  it("matches only the shown card's own conversation, message and revision", () => {
    const decision = askHuman();
    const id = ownerCardEmissionId(decision.id, 1, "contact-owner");
    const click = {
      decisionId: decision.id,
      revision: 1,
      conversationRef: DM.conversationRef,
      messageRef: DM.messageRef,
    };
    // Not posted yet: nothing to click.
    expect(findShownOwnerCard(click)).toBeNull();
    expect(markOwnerCardShown(id, DM)).toBe(true);
    expect(findShownOwnerCard(click)?.id).toBe(id);
    expect(findShownOwnerCard({ ...click, conversationRef: "D0OTHER" })).toBeNull();
    expect(findShownOwnerCard({ ...click, messageRef: "1713000000.000501" })).toBeNull();
    expect(findShownOwnerCard({ ...click, revision: 2 })).toBeNull();
    expect(findOwnerCardByMessage(DM.conversationRef, DM.messageRef)?.id).toBe(id);
    // Settled: no longer clickable, still known as a card (its receipts stay in the DM).
    markOwnerCardSettled(id, "answered");
    expect(findShownOwnerCard(click)).toBeNull();
    expect(findOwnerCardByMessage(DM.conversationRef, DM.messageRef)?.status).toBe("settled");
  });

  it("the thread's root stops offering a decision only while its current revision is shown in the DM", () => {
    const decision = askHuman();
    const other = askDecisionRecord(THREAD, {
      key: "outra",
      ask: "Outra?",
      ownerType: "human",
      ownerId: "contact-owner",
    }).decision;
    expect(decisionsOfferedOnThreadRoot([decision, other]).map((d) => d.id)).toEqual([decision.id, other.id]);
    markOwnerCardShown(ownerCardEmissionId(decision.id, 1, "contact-owner"), DM);
    expect(decisionHasShownOwnerCard(decision)).toBe(true);
    expect(decisionsOfferedOnThreadRoot([decision, other]).map((d) => d.id)).toEqual([other.id]);
    // A new revision is not shown yet: the root offers it again until its own card is posted.
    const revised = askHuman("Nova versão?");
    expect(decisionsOfferedOnThreadRoot([revised]).map((d) => d.id)).toEqual([revised.id]);
  });
});

describe("the work list", () => {
  it("lists pending cards and shown cards whose decision moved on, never a current shown card", () => {
    const decision = askHuman();
    const id = ownerCardEmissionId(decision.id, 1, "contact-owner");
    expect(listOwnerCardWork().map((card) => card.id)).toEqual([id]);
    markOwnerCardShown(id, DM);
    expect(listOwnerCardWork()).toHaveLength(0);
    answerDecisionRecord(decision.id, "roxo", "contact-owner");
    expect(listOwnerCardWork().map((card) => card.id)).toEqual([id]);
  });

  it("a card that never gets posted gives up after a bounded number of attempts (the root keeps its buttons)", () => {
    const decision = askHuman();
    const id = ownerCardEmissionId(decision.id, 1, "contact-owner");
    for (let attempt = 0; attempt < OWNER_CARD_MAX_POST_ATTEMPTS; attempt++) deferOwnerCard(id, "OUTBOUND_PENDING", 0);
    const row = getDb().query("SELECT status,last_error FROM decision_card_emissions WHERE id=?").get(id) as {
      status: string;
      last_error: string;
    };
    expect(row.status).toBe("failed");
    expect(row.last_error).toContain("GAVE_UP");
    expect(decisionsOfferedOnThreadRoot([decision]).map((d) => d.id)).toEqual([decision.id]);
  });
});
