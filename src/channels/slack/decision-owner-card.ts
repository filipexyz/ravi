/**
 * Slack adapter that brings an open decision back to the end of its owner's DM (core: src/decisions/card-emissions.ts).
 *
 * For each decision with copies the core keeps, one pass:
 *
 * - retired copies (replaced by a newer one) are removed from the conversation (`message.delete`); until then a click on
 *   them answers nothing (the core only admits the copy in force);
 * - once the decision is no longer open at a copy's revision, the copy in force is rewritten to the final state
 *   (answered, question changed, withdrawn, superseded) with no buttons, and a copy never posted is dropped;
 * - while the decision is open: in the owner's DM with the app in the thread's workspace (a DM chat whose recorded
 *   participant is that contact AND the Slack user that contact owns there; never a guess, never a channel), it
 *   measures how far the place where the person last saw the decision (the copy in force, or the thread's root card
 *   when it lives in that DM) was pushed up, and when the core says the next copy is due it posts a short notice at the
 *   end of the conversation (receipt kept, so a pass that dies after the post never posts again), rewrites that message
 *   as the card (the question, one button per option, "Outra resposta…") once the receipt names it, records it as the
 *   copy in force and retires the previous one. No DM: the copy fails with the reason and nothing is posted.
 *
 * The thread's root card is not changed: it keeps its buttons, and any copy or the root may answer; the core records
 * one answer. Every write goes through the durable outbound outbox (egress guard and retries are the outbox's). One
 * decision's failure never stops the others.
 *
 * Spec: decisions (the decision comes back to the end of the owner's DM).
 */

import {
  deferOwnerCard,
  listOwnerCardDecisionsWithWork,
  listOwnerCardEmissions,
  markOwnerCardFailed,
  markOwnerCardRemoved,
  markOwnerCardSettled,
  markOwnerCardShown,
  nextOwnerCardCopy,
  ownerCardCopyDue,
  ownerCardTargetState,
  retireOwnerCardCopiesExcept,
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
import { slackTsToMs } from "./routing.js";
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
  /** How many messages of this canonical chat came after this moment (ms). */
  countMessagesAfter: (canonicalChatId: string, afterMs: number) => number;
  now: () => number;
}

const defaults: SlackOwnerCardDependencies = {
  publishOutbound: publishChannelOutboundJobDurably,
  getDecision,
  resolveOwnerDm: resolveSlackOwnerDm,
  getReceipt: getChannelOutboundReceipt,
  getFinalFailure: getChannelOutboundFinalFailure,
  countMessagesAfter: countSlackDmMessagesAfter,
  now: () => Date.now(),
};

/** Messages of the conversation (any author, not deleted) after a moment: what pushed a place up. */
export function countSlackDmMessagesAfter(canonicalChatId: string, afterMs: number): number {
  const row = getDb()
    .query("SELECT COUNT(*) AS n FROM chat_messages WHERE chat_id=? AND provider_timestamp>? AND deleted_at IS NULL")
    .get(canonicalChatId, afterMs) as { n: number } | null;
  return row?.n ?? 0;
}

/** The idempotency key of a copy's post: its receipt says where the copy is. */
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

/** One pass over the decisions whose copies may need work. */
export async function reconcileSlackOwnerDecisionCards(
  dependencies: Partial<SlackOwnerCardDependencies> = {},
): Promise<void> {
  const deps = { ...defaults, ...dependencies };
  for (const decisionId of listOwnerCardDecisionsWithWork(deps.now())) {
    try {
      await advanceOwnerCardDecision(decisionId, deps);
    } catch (error) {
      log.warn("Decision copy in the owner's DM could not advance", {
        decisionId,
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

/** One copy's step, deferred (bounded backoff) when it throws, so the decision's other copies still move. */
async function step(copy: DecisionCardEmission, deps: SlackOwnerCardDependencies, run: () => Promise<void>) {
  try {
    await run();
  } catch (error) {
    deferOwnerCard(copy.id, error instanceof Error ? error.message : String(error), deps.now());
    log.warn("Decision copy step failed", {
      emissionId: copy.id,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

interface CopyContext {
  sessionName: string;
  accountId: string;
  instanceId: string;
  brief: string;
  requestedBy: string | undefined;
}

function dmTarget(ctx: CopyContext, chatId: string, canonicalChatId?: string) {
  return {
    channel: "slack",
    accountId: ctx.accountId,
    instanceId: ctx.instanceId,
    chatId,
    ...(canonicalChatId ? { canonicalChatId } : {}),
    actorType: "system" as const,
    suppressPresence: true,
  };
}

function editCopy(
  ctx: CopyContext,
  copy: DecisionCardEmission,
  messageRef: string,
  conversationRef: string,
  state: SlackThreadCardState,
  suffix: string,
) {
  return buildChannelChatActionJob({
    sessionName: ctx.sessionName,
    requestId: `${ownerCardPostKey(copy.id)}:${suffix}`,
    target: dmTarget(ctx, conversationRef),
    content: {
      type: "chat_action",
      actionId: "message.edit",
      providerMessageId: messageRef,
      text: ctx.brief,
      threadCard: state,
    },
  });
}

export async function advanceOwnerCardDecision(
  decisionId: string,
  deps: SlackOwnerCardDependencies = defaults,
): Promise<void> {
  const decision = deps.getDecision(decisionId);
  const copies = listOwnerCardEmissions(decisionId);
  if (!decision) {
    for (const copy of copies) if (copy.status === "pending") markOwnerCardSettled(copy.id, "withdrawn", deps.now());
    return;
  }
  const { record, child } = requireDecisionThread(decision.origin);
  const ctx: CopyContext = {
    sessionName: child.name ?? child.sessionKey,
    accountId: record.accountId,
    instanceId: record.instanceId,
    brief: ownerCardBrief(record.initialPrompt, record.requestId),
    requestedBy: record.requestedBy,
  };

  // 1. Retired copies leave the conversation.
  for (const copy of copies.filter((c) => c.status === "retired" && c.conversationRef && c.messageRef))
    await step(copy, deps, async () => {
      await handOff(
        deps,
        buildChannelChatActionJob({
          sessionName: ctx.sessionName,
          requestId: `${ownerCardPostKey(copy.id)}:remove`,
          target: dmTarget(ctx, copy.conversationRef!),
          content: { type: "chat_action", actionId: "message.delete", providerMessageId: copy.messageRef! },
        }),
      );
      markOwnerCardRemoved(copy.id, deps.now());
    });

  // 2. Copies whose revision is no longer open settle: the copy in force says the final state; a copy never drawn is
  //    dropped (a notice already posted is rewritten too).
  for (const copy of copies.filter((c) => c.status === "pending" || c.status === "shown")) {
    const target = ownerCardTargetState(copy, deps.getDecision);
    if (target === "open") continue;
    await step(copy, deps, async () => {
      const messageRef =
        copy.messageRef ?? deps.getReceipt(ownerCardPostKey(copy.id))?.platformMessageId?.trim() ?? null;
      const conversationRef = copy.conversationRef ?? null;
      if (messageRef && conversationRef)
        await handOff(
          deps,
          editCopy(ctx, copy, messageRef, conversationRef, ownerCardState(decision, target, ctx.requestedBy), target),
        );
      else if (messageRef && !conversationRef) {
        // Posted (notice) but never drawn: rewrite it where it was posted, in the owner's DM.
        const dm = deps.resolveOwnerDm({ contactId: copy.recipientContactId, instanceId: record.instanceId });
        if (dm)
          await handOff(
            deps,
            editCopy(
              ctx,
              copy,
              messageRef,
              dm.platformChatId,
              ownerCardState(decision, target, ctx.requestedBy),
              target,
            ),
          );
      }
      markOwnerCardSettled(copy.id, target, deps.now());
    });
  }

  if (ownerCardTargetState({ decisionId, revision: decision.revision }, deps.getDecision) !== "open") return;
  const current = listOwnerCardEmissions(decisionId).filter((c) => c.revision === decision.revision);
  if (!current.length) return; // asked before this release, or not a decision that comes back
  const dm = deps.resolveOwnerDm({ contactId: decision.ownerId ?? "", instanceId: record.instanceId });
  const pending = current.find((c) => c.status === "pending");
  if (!dm) {
    if (pending) markOwnerCardFailed(pending.id, "NO_OWNER_DM", deps.now());
    return;
  }
  const inForce = current.filter((c) => c.status === "shown").sort((a, b) => b.copy - a.copy)[0];

  // 3. A pending copy whose notice is already posted is drawn and becomes the copy in force.
  if (pending) {
    const posted = deps.getReceipt(ownerCardPostKey(pending.id));
    if (posted) {
      const messageRef = posted.platformMessageId?.trim();
      if (!messageRef) return; // the channel has not said where yet: a later pass draws it
      await step(pending, deps, async () => {
        await handOff(
          deps,
          editCopy(
            ctx,
            pending,
            messageRef,
            dm.platformChatId,
            ownerCardState(decision, "open", ctx.requestedBy),
            "open",
          ),
        );
        markOwnerCardShown(
          pending.id,
          { instanceId: record.instanceId, conversationRef: dm.platformChatId, messageRef },
          deps.now(),
        );
        retireOwnerCardCopiesExcept(decisionId, pending.id, deps.now());
      });
      return;
    }
    if (deps.getFinalFailure(ownerCardPostKey(pending.id))) {
      markOwnerCardFailed(pending.id, "POST_FAILED", deps.now());
      return;
    }
  }

  // 4. Is a copy due at the end of the conversation?
  const anchorTs =
    inForce?.messageRef ?? (record.platformChatId === dm.platformChatId ? record.providerThreadId : null);
  const anchorAt = anchorTs ? slackTsToMs(anchorTs, 0) : null;
  const signals = {
    now: deps.now(),
    anchorAt,
    messagesAfter: anchorAt === null ? 0 : deps.countMessagesAfter(dm.canonicalChatId, anchorAt),
  };
  if (!ownerCardCopyDue(decision, current, signals)) return;
  const next = pending ?? nextOwnerCardCopy(decision, deps.now());
  if (!next) return;
  await step(next, deps, async () => {
    const postKey = ownerCardPostKey(next.id);
    await handOff(
      deps,
      buildChannelTextOutboundJob({
        requestId: postKey,
        emitId: postKey,
        idempotencyKey: postKey,
        sessionName: ctx.sessionName,
        text: ownerCardNoticeText(decision),
        target: dmTarget(ctx, dm.platformChatId, dm.canonicalChatId),
        retainReceipt: true,
      }),
    );
  });
}
