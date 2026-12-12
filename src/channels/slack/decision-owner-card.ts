/**
 * Slack adapter for the decision reminder at the end of the installation owner's DM (core: src/decisions/owner-copies.ts).
 *
 * Only the daemon's Slack thread reconciler runs it (one writer). Each pass, page by page until none is left:
 *
 * - a reminder handed to the outbox becomes live once the kept receipt names its message; a final refusal, a receipt
 *   without a message id or a suppressed send fails it with the reason; a post the outbox keeps (`deferred`) is waited
 *   for, late after 10 min, failed after 24 h;
 * - a live reminder still undrawn gets the decision's card drawn on it ONCE (one edit, never repeated), only while the
 *   decision is still open at that revision;
 * - an open, blocking decision of the installation's owner whose place in the DM was pushed up (5 messages, or its thread
 *   lives elsewhere) gets a new reminder: reserved in one write that rechecks the decision and every limit, then posted
 *   at the end of the owner's DM (exactly one DM chat of the thread's instance whose participant is the owner AND the
 *   Slack user that contact owns there; never a guess, never a channel).
 *
 * Nothing is ever edited again or removed. Every write goes through the durable outbound outbox. Text an agent wrote is
 * made inert (no mention, broadcast or hidden link). One decision's failure never stops the others.
 */

import {
  OWNER_COPY_PAGE,
  OWNER_COPY_RECEIPT_TIMEOUT_MS,
  OWNER_COPY_TTL_MS,
  claimOwnerCopyDraw,
  decisionWantsOwnerCopy,
  latestLiveOwnerCopy,
  listOwnerCopies,
  markOwnerCopyFailed,
  markOwnerCopyPosted,
  noteOwnerCopyLate,
  ownerCopyPushedUp,
  pageOwnerCopyCandidates,
  pageOwnerCopyDecisions,
  reserveOwnerCopy,
  type OwnerCopy,
} from "../../decisions/owner-copies.js";
import { decisionCardDecisions } from "../../decisions/card-view.js";
import { isInstallationOwner } from "../../decisions/org-tag.js";
import { ownerConfirmsEveryOption, requireDecisionThread } from "../../decisions/service.js";
import { getDecision } from "../../decisions/store.js";
import type { Decision } from "../../decisions/types.js";
import { getDb } from "../../router/router-db.js";
import { logger } from "../../utils/logger.js";
import { ChannelOutboundPublishHandoffError, publishChannelOutboundJobDurably } from "../outbound-publish-outbox.js";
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
  /** Whether this contact is the installation's owner now (the only person a copy goes to). */
  isOwner: (contactId: string) => boolean;
  now: () => number;
}

const defaults: SlackOwnerCardDependencies = {
  publishOutbound: publishChannelOutboundJobDurably,
  getDecision,
  resolveOwnerDm: resolveSlackOwnerDm,
  getReceipt: getChannelOutboundReceipt,
  getFinalFailure: getChannelOutboundFinalFailure,
  countMessagesAfter: countSlackDmMessagesAfter,
  isOwner: isInstallationOwner,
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

/**
 * Text an agent (or a free answer) wrote, made inert for Slack: the angle brackets that open a mention, a link or a
 * broadcast (`<@U…>`, `<!channel>`, `<url|text>`) and the square brackets of a Markdown link become look-alike
 * characters, so the text reads the same and can never notify anyone or hide a link behind other words.
 */
export function inertSlackText(text: string): string {
  return text.replace(/</g, "‹").replace(/>/g, "›").replace(/\[/g, "［").replace(/]/g, "］");
}

function firstLine(decision: Decision): string {
  return (decision.choice?.question ?? decision.ask.split("\n")[0] ?? "").trim().slice(0, 280);
}

/** The reminder's text (and the DM's notification): stays true whatever happens to the decision afterwards. */
export function ownerCardNoticeText(decision: Decision): string {
  return `Lembrete de decisão: ${inertSlackText(firstLine(decision))}`;
}

/** The drawn card's note: fixed text (the question is shown as plain text in the card's decision blocks and form). */
const OPEN_NOTE = "Lembrete de decisão";

/**
 * The card drawn on a reminder: the question, one button per option, "Outra resposta…". Every option asks the owner to
 * confirm on the form before anything is recorded (an option of risk `none` included): a reminder is never one click.
 */
export function ownerCardState(decision: Decision, requestedBy: string | undefined): SlackThreadCardState {
  const confirmed = { ...decision, choice: ownerConfirmsEveryOption(decision.choice ?? null) } as Decision;
  return {
    status: "waiting",
    note: OPEN_NOTE,
    ...(requestedBy ? { requestedBy } : {}),
    updatedAt: decision.revisedAt,
    decisions: decisionCardDecisions([confirmed]),
  };
}

let running = false;
let again = false;

/**
 * One pass over every decision with a reminder to observe or draw, and every decision that may want one, page by page
 * until none is left. One writer per process: a call while a pass runs makes that pass run once more when it ends.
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
          log.warn("Decision reminder could not advance", { decisionId: id, error: errorText(error) });
        }
      }
      after = ids[ids.length - 1]!;
    }
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** What handing a job to the outbox means: the outbox holds it, the outbox will not send it, or it was not saved. */
type HandOff = "held" | "suppressed" | "not_saved";

/**
 * Every result the durable outbox returns means it saved the job (`published`, or `deferred`: kept and replayed later),
 * except `suppressed` (the egress guard will not send it). A thrown error is "not saved" unless the outbox says the
 * outcome is `unknown` (it may have saved it): then the reminder keeps watching that job's receipt.
 */
async function handOff(deps: SlackOwnerCardDependencies, job: ChannelOutboundJob): Promise<HandOff> {
  try {
    const result = await deps.publishOutbound(job);
    const disposition =
      result && typeof result === "object" && "disposition" in result
        ? (result as { disposition: unknown }).disposition
        : "published";
    return disposition === "suppressed" ? "suppressed" : "held";
  } catch (error) {
    if (error instanceof ChannelOutboundPublishHandoffError && error.evidence.disposition === "unknown") return "held";
    log.warn("Decision reminder handoff not saved", { error: errorText(error) });
    return "not_saved";
  }
}

/** A reminder handed to the outbox: what its kept receipt says now. */
function observe(copy: OwnerCopy, deps: SlackOwnerCardDependencies, now: number): void {
  const receipt = deps.getReceipt(copy.postKey);
  const ts = receipt?.platformMessageId?.trim();
  const refused = deps.getFinalFailure(copy.postKey);
  if (ts) markOwnerCopyPosted(copy.id, ts, now);
  else if (refused) markOwnerCopyFailed(copy.id, `POST_REFUSED: ${refused.error}`, now);
  else if (receipt?.state === "suppressed") markOwnerCopyFailed(copy.id, "POST_SUPPRESSED", now);
  else if (receipt && ACCEPTED.has(receipt.state)) markOwnerCopyFailed(copy.id, "POST_WITHOUT_MESSAGE_ID", now);
  else if (now - copy.postedAt >= OWNER_COPY_TTL_MS) markOwnerCopyFailed(copy.id, "POST_RECEIPT_TIMEOUT", now);
  else if (now - copy.postedAt >= OWNER_COPY_RECEIPT_TIMEOUT_MS) noteOwnerCopyLate(copy.id, "POST_RECEIPT_LATE", now);
}

/** The decision's thread, or null when it can no longer be read. */
function threadOf(decision: Decision): ReturnType<typeof requireDecisionThread> | null {
  try {
    return requireDecisionThread(decision.origin);
  } catch (error) {
    log.warn("Decision thread unreadable for its reminder", { decisionId: decision.id, error: errorText(error) });
    return null;
  }
}

export async function advanceOwnerCardDecision(
  decisionId: string,
  deps: SlackOwnerCardDependencies = defaults,
): Promise<void> {
  const now = deps.now();
  for (const copy of listOwnerCopies(decisionId)) if (copy.phase === "posting") observe(copy, deps, now);
  const decision = deps.getDecision(decisionId);
  const thread = decision ? threadOf(decision) : null;
  const record = thread?.record ?? null;
  const sessionName = thread ? (thread.child.name ?? thread.child.sessionKey) : `decision:${decisionId}`;
  const copies = listOwnerCopies(decisionId);

  // Draw the card once on a reminder whose message is named, while the decision is still open at that revision.
  for (const copy of copies) {
    if (copy.phase !== "live" || copy.drawn || !copy.messageRef) continue;
    const open = decision && decision.status === "open" && decision.revision === copy.revision;
    if (!claimOwnerCopyDraw(copy.id, now) || !open || !decision) continue;
    const brief = `Decisão · ${record?.initialPrompt ? splitSlackThreadBrief(record.initialPrompt).title : (record?.requestId ?? "thread")}`;
    const handed = await handOff(
      deps,
      buildChannelChatActionJob({
        sessionName,
        requestId: `${copy.postKey}:draw`,
        target: {
          channel: "slack",
          accountId: copy.accountId,
          instanceId: copy.instanceId,
          chatId: copy.conversationRef,
          actorType: "system",
          suppressPresence: true,
        },
        content: {
          type: "chat_action",
          actionId: "message.edit",
          providerMessageId: copy.messageRef,
          text: brief,
          threadCard: ownerCardState(decision, record?.requestedBy),
        },
      }),
    );
    if (handed !== "held") markOwnerCopyFailed(copy.id, `DRAW_${handed.toUpperCase()}`, now);
  }

  // A new reminder at the end of the owner's DM, when its place there was pushed up.
  if (!decision || !record || !decisionWantsOwnerCopy(decision, now, deps.isOwner)) return;
  const owner = decision.ownerId!.trim();
  const dm = deps.resolveOwnerDm({ contactId: owner, instanceId: record.instanceId });
  if (!dm) return;
  const latest = latestLiveOwnerCopy(decision, copies);
  const anchorTs = latest?.messageRef ?? (record.platformChatId === dm.platformChatId ? record.providerThreadId : null);
  const anchorAt = anchorTs ? slackTsToMs(anchorTs, 0) : null;
  const counted = latest?.canonicalChatId ?? dm.canonicalChatId;
  const signals = { anchorAt, messagesAfter: anchorAt === null ? 0 : deps.countMessagesAfter(counted, anchorAt) };
  if (!ownerCopyPushedUp(signals)) return;
  const copy = reserveOwnerCopy(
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
  const handed = await handOff(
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
  if (handed === "suppressed") markOwnerCopyFailed(copy.id, "POST_SUPPRESSED", now);
  else if (handed === "not_saved") markOwnerCopyFailed(copy.id, "POST_HANDOFF_NOT_SAVED", now);
}
