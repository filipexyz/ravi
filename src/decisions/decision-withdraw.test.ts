import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { runWithContext, type ToolContext } from "../cli/context.js";
import { dbUpsertChat, getDb } from "../router/router-db.js";
import { getOrCreateSession, getSession } from "../router/index.js";
import {
  closeSlackThreadLifecycle,
  createSlackThreadLifecycle,
  markSlackThreadRootDelivered,
  threadDecisionsPendingAdvice,
} from "../channels/slack/thread-lifecycle-store.js";
import { finalizeSlackThreadCreation } from "../channels/slack/thread-lifecycle.js";
import { declareHandoff } from "../handoffs/service.js";
import { getHandoff } from "../handoffs/store.js";
import { askDecision, askDecisionForWait, resolveDecisionOrigin, withdrawDecision } from "./service.js";
import { answerDecisionRecord, getDecision } from "./store.js";
import type { DecisionOrigin } from "./types.js";

let state: string | null = null;
beforeEach(async () => {
  state = await createIsolatedRaviState("ravi-decision-withdraw-");
});
afterEach(async () => {
  await cleanupIsolatedRaviState(state);
  state = null;
});

const OWNER = "contact-owner";
const PARENT = "withdraw-parent";
const STRANGER = "withdraw-stranger";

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
      // The group grant every decision command shares: a third session holds it too and is still refused.
      capabilities: [
        { permission: "execute", objectType: "group", objectId: "decisions" },
        { permission: "modify", objectType: "session", objectId: "*" },
        { permission: "access", objectType: "session", objectId: "*" },
      ],
      createdAt: Date.now(),
    },
  };
}

async function thread(suffix = "1"): Promise<DecisionOrigin> {
  getOrCreateSession(PARENT, "main", state!, { name: PARENT, chatType: "channel" });
  getOrCreateSession(STRANGER, "main", state!, { name: STRANGER, chatType: "channel" });
  const root = dbUpsertChat({
    channel: "slack",
    instanceId: "fixture-slack",
    platformChatId: "C9",
    chatType: "channel",
  });
  const id = `thread-withdraw-${suffix}`;
  createSlackThreadLifecycle({
    requestId: id,
    parentSessionKey: PARENT,
    parentSessionName: PARENT,
    accountId: "fixture-slack",
    instanceId: "fixture-slack",
    platformChatId: "C9",
    rootCanonicalChatId: root.id,
    initialPrompt: "Decide\nA thread whose question loses its object.",
  });
  markSlackThreadRootDelivered({
    requestId: id,
    providerThreadId: `1713000001.000${suffix.padStart(3, "0")}`,
    canonicalRootMessageId: `root-w-${suffix}`,
  });
  const result = await finalizeSlackThreadCreation(id, { publishPrompt: async () => {}, publishEvent: async () => {} });
  return resolveDecisionOrigin(undefined, result.childSessionName!);
}

/** `report --awaiting decision`: the decision, then the wait that points at it. */
async function waitOnDecision(origin: DecisionOrigin, question: string) {
  const decision = await runWithContext(caller(origin.sessionKey!), () =>
    askDecisionForWait(origin.sessionKey!, "pr-closed", question, { ownerContactIds: () => [OWNER] }),
  );
  const handoff = await declareHandoff({
    childSessionKey: origin.sessionKey!,
    parentSessionKey: PARENT,
    kind: "decision",
    ref: "pr-closed",
    note: question,
    decisionId: decision.id,
  });
  return { decision, handoff };
}

/** `decisions ask --thread --execute`: an open question with no wait at all, the case nothing else unblocks. */
async function orphanDecision(origin: DecisionOrigin) {
  const { decision } = await runWithContext(caller(origin.sessionKey!), () =>
    askDecision(origin, { key: "orphan", ask: "Qual contrato a main quer?", ownerType: "human", ownerId: OWNER }),
  );
  return decision;
}

function close(origin: DecisionOrigin) {
  return closeSlackThreadLifecycle({ childSessionKey: origin.sessionKey!, returnResult: "done" });
}

function history(id: string) {
  return getDb()
    .query("SELECT type, actor, snapshot_json AS snapshot FROM decision_history WHERE decision_id=? ORDER BY id")
    .all(id) as Array<{
    type: string;
    actor: string | null;
    snapshot: string;
  }>;
}

describe("decisions withdraw", () => {
  it("frees close-thread from an orphan question: open refuses the close, withdrawn lets it through", async () => {
    const origin = await thread("1");
    const decision = await orphanDecision(origin);

    expect(() => close(origin)).toThrow(expect.objectContaining({ code: "THREAD_DECISIONS_PENDING" }));

    const result = await runWithContext(caller(origin.sessionKey!), () =>
      withdrawDecision(decision.id, "the PR this question was about was closed"),
    );
    expect(result.decision.status).toBe("superseded");
    expect(result.decision.answer).toBeNull();
    expect(result.decision.answerChoiceId).toBeNull();
    expect(result.acknowledgedWaitIds).toEqual([]);
    // History keeps the question, who withdrew it and why; no answer row is ever written.
    const rows = history(decision.id);
    expect(rows.map((row) => row.type)).toEqual(["asked", "withdrawn"]);
    expect(rows[1]!.actor).toBe(getSession(origin.sessionKey!)!.name ?? null);
    expect(JSON.parse(rows[1]!.snapshot).withdrawnReason).toBe("the PR this question was about was closed");

    expect(close(origin).changed).toBe(true);
  });

  it("closes the open wait that points at the withdrawn question, so the parent stops being reminded", async () => {
    const origin = await thread("2");
    const { decision, handoff } = await waitOnDecision(origin, "Qual contrato a main quer para os avisos?");

    const result = await runWithContext(caller(PARENT), () => withdrawDecision(decision.id, "PR #1454 closed"));
    expect(result.acknowledgedWaitIds).toEqual([handoff.id]);
    expect(getHandoff(handoff.id)).toMatchObject({
      status: "acknowledged",
      ackReason: "decision withdrawn: PR #1454 closed",
    });
    expect(close(origin).changed).toBe(true);
  });

  it("refuses to withdraw an answered decision: answers are immutable", async () => {
    const origin = await thread("3");
    const decision = await orphanDecision(origin);
    answerDecisionRecord(decision.id, "Sim", "operator");
    expect(getDecision(decision.id)!.status).toBe("answered");

    await expect(
      runWithContext(caller(PARENT), async () => withdrawDecision(decision.id, "late withdrawal")),
    ).rejects.toMatchObject({ code: "DECISION_NOT_OPEN" });
    expect(getDecision(decision.id)!.status).toBe("answered");
    expect(getDecision(decision.id)!.answer).toBe("Sim");
  });

  it("refuses a third session that holds the same decisions grant: only the asker, its parent or the operator", async () => {
    const origin = await thread("4");
    const decision = await orphanDecision(origin);

    await expect(
      runWithContext(caller(STRANGER), async () => withdrawDecision(decision.id, "not mine")),
    ).rejects.toMatchObject({ code: "DECISION_WITHDRAW_NOT_ALLOWED" });
    expect(getDecision(decision.id)!.status).toBe("open");
    expect(history(decision.id).map((row) => row.type)).toEqual(["asked"]);
    expect(() => close(origin)).toThrow(expect.objectContaining({ code: "THREAD_DECISIONS_PENDING" }));
  });

  it("refuses an empty reason and a reason with a hidden or line-breaking character", async () => {
    const origin = await thread("5");
    const decision = await orphanDecision(origin);
    for (const reason of ["   ", "a​b", "line\nbreak"]) {
      await expect(
        runWithContext(caller(origin.sessionKey!), async () => withdrawDecision(decision.id, reason)),
      ).rejects.toMatchObject({
        code: reason.trim() ? "DECISION_WITHDRAW_REASON_INVALID" : "DECISION_WITHDRAW_REASON_REQUIRED",
      });
    }
    expect(getDecision(decision.id)!.status).toBe("open");
  });

  it("names the open question and the way out in the close refusal", () => {
    const advice = threadDecisionsPendingAdvice([
      { id: "dec_open", status: "open" },
      { id: "dec_done", status: "answered" },
    ]);
    expect(advice).toBe(
      'Open question dec_open: the owner answers it on the card, or, when it lost its object, the asking thread or its parent withdraws it with ravi decisions withdraw <id> --reason "<why>" --execute. Answer not yet delivered for dec_done: read ravi decisions show <id> and retry with ravi decisions retry <id>. Then retry sessions close-thread.',
    );
  });
});
