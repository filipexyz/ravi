/**
 * Slack adapter for the decision card in the owner's DM (core: src/decisions/card-emissions.ts).
 *
 * For each card the core keeps:
 *
 * - pending: find the owner's direct conversation with the app in the thread's workspace (a DM chat whose recorded
 *   participant is that contact AND the Slack user that contact owns there; never a guess, never a channel), post a
 *   short text there (its receipt is kept, so a pass that dies after the post never posts again), then, once the
 *   receipt says where the message is, rewrite that message as the card (question, one button per option, "Outra
 *   resposta…") and record the message on the card. From then on a click on that message may answer; the thread's
 *   root card stops repeating the buttons for that revision. No DM: the card fails with the reason and the root card
 *   keeps its buttons.
 * - shown: when the decision is no longer open at the card's revision, rewrite the card to its final state (answered,
 *   question changed, withdrawn, superseded), with no buttons, read from the decision's current state.
 *
 * Every write goes through the durable outbound outbox (the same one the thread cards use), so the egress guard and
 * the retries are the outbox's. Best effort per card: one card's failure never stops the others.
 *
 * Spec: decisions (card in the owner's DM).
 */

import {
  deferOwnerCard,
  listOwnerCardWork,
  markOwnerCardFailed,
  markOwnerCardSettled,
  markOwnerCardShown,
  ownerCardTargetState,
  type DecisionCardEmission,
  type DecisionCardSettledState,
} from "../../decisions/card-emissions.js";
import { decisionCardDecisions } from "../../decisions/card-view.js";
import { requireDecisionThread } from "../../decisions/service.js";
import { getDecision } from "../../decisions/store.js";
import type { Decision } from "../../decisions/types.js";
import { getDb } from "../../router/router-db.js";
import { logger } from "../../utils/logger.js";
import { publishChannelOutboundJobDurably } from "../outbound-publish-outbox.js";
import { getChannelOutboundFinalFailure, getChannelOutboundReceipt } from "../outbound-receipts.js";
import { buildChannelChatActionJob, buildChannelTextOutboundJob, type ChannelOutboundJob } from "../outbound-stream.js";
import { findSlackUserIdForContact, listSlackInstanceScopeAliases } from "./grantors.js";
import { splitSlackThreadBrief, type SlackThreadCardState } from "./thread-card.js";

const log = logger.child("slack:decision-owner-card");

export interface SlackOwnerCardDependencies {
  publishOutbound: (job: ChannelOutboundJob) => Promise<unknown>;
  getDecision: (id: string) => Decision | null;
  resolveOwnerDm: typeof resolveSlackOwnerDm;
  /** Where a post went, once the channel says (the outbox's kept receipt). */
  getReceipt: (idempotencyKey: string) => { platformMessageId?: string } | null;
  /** A post the outbox gave up on for good. */
  getFinalFailure: (idempotencyKey: string) => unknown;
  /** Re-render the thread's root card (it drops the buttons of a decision now in the DM). */
  refreshRoot: (requestId: string) => Promise<void>;
  now: () => number;
}

const defaults: SlackOwnerCardDependencies = {
  publishOutbound: publishChannelOutboundJobDurably,
  getDecision,
  resolveOwnerDm: resolveSlackOwnerDm,
  getReceipt: getChannelOutboundReceipt,
  getFinalFailure: getChannelOutboundFinalFailure,
  refreshRoot: refreshThreadRoot,
  now: () => Date.now(),
};

/** The idempotency key of a card's first post: its receipt says where the card is. */
export function ownerCardPostKey(emissionId: string): string {
  return `decision-owner-card:${emissionId}`;
}

/**
 * The owner's direct conversation with the app in this workspace, or null: exactly one DM chat of this instance whose
 * active participant is the contact and is the Slack user that contact owns here. Two candidates, or none, is null.
 */
export function resolveSlackOwnerDm(input: {
  contactId: string;
  instanceId: string;
}): { platformChatId: string; canonicalChatId: string } | null {
  const userId = findSlackUserIdForContact({ contactId: input.contactId, instanceId: input.instanceId });
  if (!userId) return null;
  const aliases = listSlackInstanceScopeAliases(input.instanceId).filter((alias) => alias.length > 0);
  if (!aliases.length) return null;
  const rows = getDb()
    .query(
      `SELECT DISTINCT c.id AS id, c.platform_chat_id AS platform_chat_id FROM chats c
       JOIN chat_participants p ON p.chat_id = c.id
       WHERE c.channel = 'slack' AND c.chat_type = 'dm' AND c.instance_id IN (${aliases.map(() => "?").join(",")})
         AND p.contact_id = ? AND p.normalized_platform_user_id = ? AND p.status = 'active'`,
    )
    .all(...aliases, input.contactId, userId) as Array<{ id: string; platform_chat_id: string }>;
  const dms = rows.filter((row) => /^D[A-Z0-9]{2,}$/.test(row.platform_chat_id));
  if (dms.length !== 1) return null;
  return { platformChatId: dms[0]!.platform_chat_id, canonicalChatId: dms[0]!.id };
}

/** What the card says before its buttons are drawn, and as the DM's notification. Plain, short, no formatting. */
function ownerCardNoticeText(decision: Decision): string {
  const question = (decision.choice?.question ?? decision.ask.split("\n")[0] ?? "").trim();
  return `Decisão pendente para você: ${question.slice(0, 280)}`;
}

/** The card's title line: the thread it came from. */
function ownerCardBrief(initialPrompt: string | undefined, requestId: string): string {
  const title = initialPrompt ? splitSlackThreadBrief(initialPrompt).title : requestId;
  return `Decisão · ${title}`;
}

const SETTLED_NOTES: Record<DecisionCardSettledState, string> = {
  answered: "Resposta registrada",
  revised: "A pergunta mudou; a versão nova está num card abaixo.",
  withdrawn: "Pedido retirado pela thread, sem resposta.",
  superseded: "Substituída por outra decisão.",
};

/** The card's state: open (question and buttons) or settled (final note, no buttons). */
export function ownerCardState(
  decision: Decision,
  target: "open" | DecisionCardSettledState,
  requestedBy: string | undefined,
): SlackThreadCardState {
  if (target === "open")
    return {
      status: "waiting",
      note: ownerCardNoticeText(decision).replace(/^Decisão pendente para você: /, ""),
      ...(requestedBy ? { requestedBy } : {}),
      updatedAt: decision.revisedAt,
      decisions: decisionCardDecisions([decision]),
    };
  const answered =
    target === "answered" && decision.answer
      ? `${SETTLED_NOTES.answered}: ${decision.answer.replace(/\s+/g, " ").trim().slice(0, 200)}`
      : SETTLED_NOTES[target];
  return {
    status: "closed",
    note: answered,
    ...(requestedBy ? { requestedBy } : {}),
    updatedAt: decision.answeredAt ?? decision.updatedAt,
  };
}

/** One pass over the cards that are due. */
export async function reconcileSlackOwnerDecisionCards(
  dependencies: Partial<SlackOwnerCardDependencies> = {},
): Promise<void> {
  const deps = { ...defaults, ...dependencies };
  for (const emission of listOwnerCardWork(deps.now())) {
    try {
      await advanceOwnerCard(emission, deps);
    } catch (error) {
      deferOwnerCard(emission.id, error instanceof Error ? error.message : String(error), deps.now());
      log.warn("Decision card in the owner's DM could not advance", {
        emissionId: emission.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

async function handOff(deps: SlackOwnerCardDependencies, job: ChannelOutboundJob): Promise<void> {
  const result = await deps.publishOutbound(job);
  if (result && typeof result === "object" && "ok" in result && (result as { ok: unknown }).ok === false)
    throw new Error("OUTBOUND_PENDING");
}

export async function advanceOwnerCard(
  emission: DecisionCardEmission,
  deps: SlackOwnerCardDependencies = defaults,
): Promise<void> {
  const decision = deps.getDecision(emission.decisionId);
  const target = ownerCardTargetState(emission, deps.getDecision);
  if (emission.status === "pending") {
    const postKey = ownerCardPostKey(emission.id);
    const posted = deps.getReceipt(postKey);
    if (target !== "open" && !posted) {
      // Never posted and no longer needed: nothing to show.
      markOwnerCardSettled(emission.id, target, deps.now());
      return;
    }
    if (!decision) return;
    const { record, child } = requireDecisionThread(decision.origin);
    const dm = deps.resolveOwnerDm({ contactId: emission.recipientContactId, instanceId: record.instanceId });
    if (!dm) {
      markOwnerCardFailed(emission.id, "NO_OWNER_DM", deps.now());
      return;
    }
    const sessionName = child.name ?? child.sessionKey;
    const target_ = {
      channel: "slack",
      accountId: record.accountId,
      instanceId: record.instanceId,
      chatId: dm.platformChatId,
      canonicalChatId: dm.canonicalChatId,
      actorType: "system" as const,
      suppressPresence: true,
    };
    if (!posted) {
      if (deps.getFinalFailure(postKey)) {
        markOwnerCardFailed(emission.id, "POST_FAILED", deps.now());
        return;
      }
      await handOff(
        deps,
        buildChannelTextOutboundJob({
          requestId: postKey,
          emitId: postKey,
          idempotencyKey: postKey,
          sessionName,
          text: ownerCardNoticeText(decision),
          target: target_,
          retainReceipt: true,
        }),
      );
      // The card is drawn on a later pass, once the receipt says where the message is.
      return;
    }
    const messageRef = posted.platformMessageId?.trim();
    if (!messageRef) return;
    // Draw the buttons first, then record the card: a click is admitted only on a recorded card.
    await handOff(
      deps,
      buildChannelChatActionJob({
        sessionName,
        requestId: `${postKey}:open`,
        target: target_,
        content: {
          type: "chat_action",
          actionId: "message.edit",
          providerMessageId: messageRef,
          text: ownerCardBrief(record.initialPrompt, record.requestId),
          threadCard: ownerCardState(decision, "open", record.requestedBy),
        },
      }),
    );
    markOwnerCardShown(
      emission.id,
      { instanceId: record.instanceId, conversationRef: dm.platformChatId, messageRef },
      deps.now(),
    );
    await deps.refreshRoot(record.requestId);
    return;
  }
  // shown: settle once the decision moved on.
  if (target === "open" || !decision) {
    if (!decision) markOwnerCardSettled(emission.id, "withdrawn", deps.now());
    return;
  }
  if (!emission.conversationRef || !emission.messageRef) return;
  const { record, child } = requireDecisionThread(decision.origin);
  await handOff(
    deps,
    buildChannelChatActionJob({
      sessionName: child.name ?? child.sessionKey,
      requestId: `${ownerCardPostKey(emission.id)}:${target}`,
      target: {
        channel: "slack",
        accountId: record.accountId,
        instanceId: record.instanceId,
        chatId: emission.conversationRef,
        actorType: "system" as const,
        suppressPresence: true,
      },
      content: {
        type: "chat_action",
        actionId: "message.edit",
        providerMessageId: emission.messageRef,
        text: ownerCardBrief(record.initialPrompt, record.requestId),
        threadCard: ownerCardState(decision, target, record.requestedBy),
      },
    }),
  );
  markOwnerCardSettled(emission.id, target, deps.now());
}

/** The root card drops its buttons for a decision whose card is now in the owner's DM. Best effort. */
async function refreshThreadRoot(requestId: string): Promise<void> {
  try {
    const { getSlackThreadLifecycle } = await import("./thread-lifecycle-store.js");
    const { updateSlackThreadCard } = await import("./thread-lifecycle.js");
    const current = getSlackThreadLifecycle(requestId);
    if (!current) return;
    await updateSlackThreadCard(
      current,
      { status: current.status === "closed" ? "closed" : "open" },
      {
        publishOutbound: publishChannelOutboundJobDurably,
        publishPrompt: async () => {},
        publishEvent: async () => {},
      },
    );
  } catch (error) {
    // A presentation failure never changes the card's record; the next reconciler pass rewrites the root.
    log.warn("Thread root card not refreshed after its decision moved to the owner's DM", {
      requestId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
