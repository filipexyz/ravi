/**
 * Slack adapter that brings an open decision back to the end of its owner's DM (core: src/decisions/owner-copies.ts).
 *
 * One pass, one writer per process (a pass requested while one runs makes it run once more afterwards), walks every
 * decision with a copy not yet terminal and every decision that may want one, page by page until none is left, and for
 * each compares the desired state (core) with the observed one and takes the smallest action:
 *
 * - a copy handed to the outbox becomes live once the kept receipt names its message; a final refusal, a receipt
 *   without a message id, a suppressed send or no answer within the timeout makes it failed, with the reason;
 * - an edit or removal handed off is recorded as done only once the outbox receipt says the provider accepted it; a
 *   refusal is retried a bounded number of times ("message not found" means the message is gone);
 * - a live copy whose confirmed content differs from what it must show is edited (open card, final note) or removed,
 *   always in the conversation recorded when it was posted;
 * - a new copy is posted at the end of the owner's DM (exactly one DM chat of the thread's instance whose participant
 *   is the owner AND the Slack user that contact owns there; never a guess, never a channel) when the core says it is
 *   due. No such DM: nothing is posted.
 *
 * The thread's root card is not changed: it keeps its buttons. Every write goes through the durable outbound outbox.
 * One decision's failure never stops the others. Spec: decisions (the decision comes back to the end of the owner's DM).
 */

import {
  OWNER_COPY_PAGE,
  OWNER_COPY_RECEIPT_TIMEOUT_MS,
  beginOwnerCopyAction,
  confirmOwnerCopyAction,
  decisionWantsOwnerCopy,
  failOwnerCopyAction,
  insertOwnerCopy,
  listOwnerCopies,
  markOwnerCopyDone,
  markOwnerCopyFailed,
  markOwnerCopyPosted,
  ownerCopyDue,
  ownerCopyInForce,
  ownerCopyTarget,
  ownerCopyTargetKey,
  pageOwnerCopyCandidates,
  pageOwnerCopyDecisions,
  type OwnerCopy,
  type OwnerCopyFinal,
  type OwnerCopyTarget,
} from "../../decisions/owner-copies.js";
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

/** What the outbox's receipt says about a handed-off job: the provider accepted it, and the message it names. */
export interface OwnerCardReceipt {
  readonly state: string;
  readonly platformMessageId?: string;
}

export interface SlackOwnerCardDependencies {
  publishOutbound: (job: ChannelOutboundJob) => Promise<unknown>;
  getDecision: (id: string) => Decision | null;
  resolveOwnerDm: typeof resolveSlackOwnerDm;
  getReceipt: (idempotencyKey: string) => OwnerCardReceipt | null;
  getFinalFailure: (idempotencyKey: string) => { error: string } | null;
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

/** Receipt states in which the provider already accepted the job. */
const ACCEPTED = new Set(["sent", "persisted", "complete"]);

/** Messages of the conversation (any author, not deleted) after a moment: what pushed a place up. */
export function countSlackDmMessagesAfter(canonicalChatId: string, afterMs: number): number {
  const row = getDb()
    .query("SELECT COUNT(*) AS n FROM chat_messages WHERE chat_id=? AND provider_timestamp>? AND deleted_at IS NULL")
    .get(canonicalChatId, afterMs) as { n: number } | null;
  return row?.n ?? 0;
}

/** The idempotency key of a copy's post: its kept receipt says where the copy is. */
export function ownerCardPostKey(copyId: string): string {
  return `decision-owner-card:${copyId}`;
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

function firstLine(decision: Decision): string {
  return (decision.choice?.question ?? decision.ask.split("\n")[0] ?? "").trim().slice(0, 280);
}

/** The plain notice a copy is posted as (and the DM's notification): no buttons until it is drawn. */
function ownerCardNoticeText(decision: Decision): string {
  return `Decisão pendente para você: ${firstLine(decision)}`;
}

const FINAL_NOTES: Record<OwnerCopyFinal, string> = {
  answered: "Resposta registrada",
  withdrawn: "Pedido retirado pela thread, sem resposta.",
  superseded: "Substituída por outra decisão.",
  expired: "Ficou 24 h sem resposta por aqui; responda no card da thread.",
};

/** The card a copy shows: open (question and buttons) or final (note, no buttons). */
export function ownerCardState(
  decision: Decision | null,
  target: Exclude<OwnerCopyTarget, { kind: "delete" }>,
  requestedBy: string | undefined,
): SlackThreadCardState {
  if (target.kind === "open" && decision)
    return {
      status: "waiting",
      note: firstLine(decision),
      ...(requestedBy ? { requestedBy } : {}),
      updatedAt: decision.revisedAt,
      decisions: decisionCardDecisions([decision]),
    };
  const state = target.kind === "final" ? target.state : "withdrawn";
  const note =
    state === "answered" && decision?.answer
      ? `${FINAL_NOTES.answered}: ${decision.answer.replace(/\s+/g, " ").trim().slice(0, 200)}`
      : FINAL_NOTES[state];
  return {
    status: "closed",
    note,
    ...(requestedBy ? { requestedBy } : {}),
    ...(decision ? { updatedAt: decision.answeredAt ?? decision.updatedAt } : {}),
  };
}

let running = false;
let again = false;

/**
 * One pass over every decision whose copies may need work, page by page until none is left. Single writer per process:
 * a call while a pass runs makes that pass run once more when it ends, so an answer recorded meanwhile is seen.
 */
export async function reconcileSlackOwnerDecisionCards(
  dependencies: Partial<SlackOwnerCardDependencies> = {},
): Promise<void> {
  if (running) {
    again = true;
    return;
  }
  running = true;
  try {
    do {
      again = false;
      await pass({ ...defaults, ...dependencies });
    } while (again);
  } finally {
    running = false;
  }
}

async function pass(deps: SlackOwnerCardDependencies): Promise<void> {
  const seen = new Set<string>();
  // Decisions with a copy still moving first (an answer's final note before a new post), then candidates.
  const sources = [
    (after: string) => pageOwnerCopyDecisions(after, OWNER_COPY_PAGE),
    (after: string) => pageOwnerCopyCandidates(after, deps.now(), OWNER_COPY_PAGE),
  ];
  for (const page of sources) {
    let after = "";
    for (;;) {
      const ids = page(after);
      if (!ids.length) break;
      for (const id of ids) {
        if (seen.has(id)) continue;
        seen.add(id);
        try {
          await advanceOwnerCardDecision(id, deps);
        } catch (error) {
          log.warn("Decision copy in the owner's DM could not advance", {
            decisionId: id,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      after = ids[ids.length - 1]!;
    }
  }
}

async function handOff(deps: SlackOwnerCardDependencies, job: ChannelOutboundJob): Promise<void> {
  const result = await deps.publishOutbound(job);
  if (result && typeof result === "object" && "ok" in result && (result as { ok: unknown }).ok === false)
    throw new Error("OUTBOUND_NOT_ACCEPTED");
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Observed state: what the outbox says about posts and actions already handed off. */
function observe(copies: readonly OwnerCopy[], deps: SlackOwnerCardDependencies, now: number): void {
  for (const copy of copies) {
    if (copy.phase === "posting") {
      const receipt = deps.getReceipt(copy.postKey);
      const ts = receipt?.platformMessageId?.trim();
      const refused = deps.getFinalFailure(copy.postKey);
      if (ts) markOwnerCopyPosted(copy.id, ts, now);
      else if (refused) markOwnerCopyFailed(copy.id, `POST_REFUSED: ${refused.error}`, now);
      else if (receipt?.state === "suppressed") markOwnerCopyFailed(copy.id, "POST_SUPPRESSED", now);
      else if (receipt && ACCEPTED.has(receipt.state)) markOwnerCopyFailed(copy.id, "POST_WITHOUT_MESSAGE_ID", now);
      else if (now - copy.postedAt >= OWNER_COPY_RECEIPT_TIMEOUT_MS)
        markOwnerCopyFailed(copy.id, "POST_RECEIPT_TIMEOUT", now);
      continue;
    }
    if (copy.phase !== "live" || !copy.actionKey) continue;
    const receipt = deps.getReceipt(copy.actionKey);
    const refused = deps.getFinalFailure(copy.actionKey);
    if (receipt && ACCEPTED.has(receipt.state)) {
      const decision = deps.getDecision(copy.decisionId);
      confirmOwnerCopyAction(copy.id, copy.actionKey, !decision || decision.status !== "open", now);
    } else if (refused)
      failOwnerCopyAction(copy.id, copy.actionKey, refused.error, /message_not_found/.test(refused.error), now);
    else if (receipt?.state === "suppressed") failOwnerCopyAction(copy.id, copy.actionKey, "SUPPRESSED", false, now);
    else if (now - (copy.actionAt ?? now) >= OWNER_COPY_RECEIPT_TIMEOUT_MS)
      failOwnerCopyAction(copy.id, copy.actionKey, "ACTION_RECEIPT_TIMEOUT", false, now);
  }
}

/** The decision's thread, or null when it can no longer be read: copies already posted are still settled. */
function threadOf(decision: Decision): ReturnType<typeof requireDecisionThread> | null {
  try {
    return requireDecisionThread(decision.origin);
  } catch (error) {
    log.warn("Decision thread unreadable for its owner copies", { decisionId: decision.id, error: errorText(error) });
    return null;
  }
}

export async function advanceOwnerCardDecision(
  decisionId: string,
  deps: SlackOwnerCardDependencies = defaults,
): Promise<void> {
  const now = deps.now();
  observe(listOwnerCopies(decisionId), deps, now);
  const decision = deps.getDecision(decisionId);
  const copies = listOwnerCopies(decisionId);
  const thread = decision ? threadOf(decision) : null;
  const record = thread?.record ?? null;
  const sessionName = thread ? (thread.child.name ?? thread.child.sessionKey) : `decision:${decisionId}`;
  const brief = `Decisão · ${record?.initialPrompt ? splitSlackThreadBrief(record.initialPrompt).title : (record?.requestId ?? "thread")}`;

  // Desired vs observed, per live copy with nothing in flight: the smallest action.
  for (const copy of copies) {
    if (copy.phase !== "live" || copy.actionKey || !copy.messageRef) continue;
    const target = ownerCopyTarget(copy, decision, copies, now);
    const key = ownerCopyTargetKey(target);
    if (target.kind !== "delete" && copy.drawnKey === key) {
      if (target.kind === "final" && (!decision || decision.status !== "open")) markOwnerCopyDone(copy.id, now);
      continue;
    }
    const job = buildChannelChatActionJob({
      sessionName,
      requestId: `${ownerCardPostKey(copy.id)}:${key}:${copy.attempts}`,
      target: {
        channel: "slack",
        accountId: copy.accountId,
        instanceId: copy.instanceId,
        chatId: copy.conversationRef,
        actorType: "system",
        suppressPresence: true,
      },
      content:
        target.kind === "delete"
          ? { type: "chat_action", actionId: "message.delete", providerMessageId: copy.messageRef }
          : {
              type: "chat_action",
              actionId: "message.edit",
              providerMessageId: copy.messageRef,
              text: brief,
              threadCard: ownerCardState(decision, target, record?.requestedBy),
            },
    });
    if (!beginOwnerCopyAction(copy.id, key, job.request.idempotencyKey, now)) continue;
    try {
      await handOff(deps, job);
    } catch (error) {
      failOwnerCopyAction(copy.id, job.request.idempotencyKey, errorText(error), false, now);
    }
  }

  // A new copy at the end of the owner's DM, when due.
  if (!decision || !record || !decisionWantsOwnerCopy(decision, now)) return;
  const dm = deps.resolveOwnerDm({ contactId: decision.ownerId!.trim(), instanceId: record.instanceId });
  if (!dm) return;
  const inForce = ownerCopyInForce(decision, copies);
  const anchorTs =
    inForce?.messageRef ?? (record.platformChatId === dm.platformChatId ? record.providerThreadId : null);
  const anchorAt = anchorTs ? slackTsToMs(anchorTs, 0) : null;
  const counted = inForce?.canonicalChatId ?? dm.canonicalChatId;
  const signals = { anchorAt, messagesAfter: anchorAt === null ? 0 : deps.countMessagesAfter(counted, anchorAt) };
  if (!ownerCopyDue(decision, copies, signals, now)) return;
  const copy = insertOwnerCopy(
    decision,
    {
      accountId: record.accountId,
      instanceId: record.instanceId,
      conversationRef: dm.platformChatId,
      canonicalChatId: dm.canonicalChatId,
    },
    ownerCardPostKey,
    now,
  );
  if (!copy) return;
  try {
    await handOff(
      deps,
      buildChannelTextOutboundJob({
        requestId: copy.postKey,
        emitId: copy.postKey,
        idempotencyKey: copy.postKey,
        sessionName,
        text: ownerCardNoticeText(decision),
        target: {
          channel: "slack",
          accountId: copy.accountId,
          instanceId: copy.instanceId,
          chatId: copy.conversationRef,
          canonicalChatId: copy.canonicalChatId,
          actorType: "system",
          suppressPresence: true,
        },
        retainReceipt: true,
      }),
    );
  } catch (error) {
    markOwnerCopyFailed(copy.id, `POST_HANDOFF_FAILED: ${errorText(error)}`, now);
  }
}
