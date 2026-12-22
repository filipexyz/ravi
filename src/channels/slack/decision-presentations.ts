import { resolveVerifiedSenderOwner } from "../../approval/grantor.js";
import { isSlackHumanUserId, listOwnedPlatformIdentities } from "../../contacts.js";
import { decisionCardDecisions } from "../../decisions/card-view.js";
import { isInstallationOwner } from "../../decisions/org-tag.js";
import { resolveDecisionThread } from "../../decisions/service.js";
import { decisionAttribution, decisionRetirement, getDecision } from "../../decisions/store.js";
import type { Decision } from "../../decisions/types.js";
import { type EgressGuardContext, guardEgressText, readChatEgressPolicy } from "../../knowledge/egress/guard.js";
import type { OwnerHomeDecisions } from "../../ops/owner-home.js";
import { dbGetChat, getDb } from "../../router/router-db.js";
import { runThreadMutation } from "../../threads/schema-fence.js";
import { logger } from "../../utils/logger.js";
import { SlackApiError, SlackTransportError, type SlackWebApiClient } from "./client.js";
import "./grantors.js";
import {
  type DecisionEditEvidence,
  deferAppliedDecisionEdit,
  issuedDecisionEdit,
  releaseDecisionEdit,
  reserveDecisionEdit,
  retryDecisionEdits,
} from "./decision-edit-retry.js";
import { decisionOriginLink, originBlock, privateCardLayout } from "./decision-origin.js";
import type { SlackThreadLifecycleRecord } from "./thread-lifecycle-store.js";
import type { SlackEventPayload, SlackSocketEnvelope } from "./types.js";

const MAX_ATTEMPTS = 5;
const EDIT_REFUSED = 5;
const backoff = (attempts: number) => 60_000 * 2 ** Math.min(attempts, 4);

type Scope = { accountId: string; connectionInstanceId?: string; instanceAliases: readonly string[] };
type Client = Pick<SlackWebApiClient, "postMessage" | "postEphemeral" | "updateMessage">;
interface Presentation {
  id: string;
  decision_id: string;
  revision: number;
  surface: "thread" | "origin";
  state: string;
  recipient: string | null;
  conversation: string | null;
  message_id: string | null;
  editable: number;
  /** 0 settled, 1 ready, 2 in flight, 3 outcome unknown, 4 safety edit claimed, 5 edits refused. Only 1 sends controls. */
  refresh_pending: number;
  /** Only editable DMs store this list. Null there means the question was withheld. Never persist the rendered content. */
  visible_option_ids: string | null;
  attempts: number;
  account_id: string | null;
  instance_id: string | null;
  edit_attempts: number;
}

function recipient(decision: Decision, thread: SlackThreadLifecycleRecord, scope: Scope) {
  if (!decision.ownerId || decision.ownerType !== "human") return null;
  const users = new Set(
    listOwnedPlatformIdentities({ channel: "slack", instanceIds: scope.instanceAliases })
      .filter(
        (i) => i.ownerType === "contact" && i.ownerId === decision.ownerId && isSlackHumanUserId(i.platformUserId),
      )
      .map((i) => i.platformUserId.toUpperCase()),
  );
  const [senderId] = users;
  if (users.size !== 1 || !senderId) return null;
  const actor = resolveVerifiedSenderOwner({
    channel: "slack",
    senderId,
    accountId: scope.accountId,
    instanceId: thread.instanceId,
  });
  if (actor?.ownerType !== "contact" || actor.ownerId !== decision.ownerId) return null;
  // Never turn an arbitrary --owner into authority to contact a person elsewhere.
  const participant = getDb()
    .query(`SELECT c.chat_type AS kind FROM chats c JOIN chat_participants p ON p.chat_id=c.id
    WHERE c.id=? AND c.channel='slack' AND c.instance_id=? AND c.platform_chat_id=?
    AND p.status='active' AND p.contact_id=? AND p.normalized_platform_user_id=?`)
    .get(thread.rootCanonicalChatId ?? null, thread.instanceId, thread.platformChatId, decision.ownerId, senderId) as {
    kind: string;
  } | null;
  if (!participant && !isInstallationOwner(decision.ownerId)) return null;
  return { user: senderId, dm: participant?.kind === "dm" && /^D[A-Z0-9]+$/.test(thread.platformChatId) };
}

/** The form must never reconstruct omitted effects from the serialized ask. */
export function visibleDecisionContent(decision: Decision, channel: string, link?: string) {
  // Null is a filtered question. Undefined defers delivery and prevents a form from being recorded.
  try {
    const guard = readChatEgressPolicy("slack", channel);
    const content = projectContent(decision, guard);
    if (!content) return null;
    return { ...content, link: link && (!guard || guardEgressText(link, guard).text === link) ? link : undefined };
  } catch (error) {
    logger.warn("Decision output policy unavailable", { cause: error instanceof Error ? error.name : "unknown" });
    return undefined;
  }
}

function projectContent(decision: Decision, guarded: EgressGuardContext | null) {
  const allowed = (value: string) => !guarded || guardEgressText(value, guarded).text === value;
  const choice = decision.choice;
  const question = choice?.question ?? decision.ask;
  if (!allowed(question)) return null;
  if (!choice) return { question, choice: null };
  const options = choice.options.filter((o) => allowed(o.label) && allowed(o.fullText));
  const optionNumbers = options.map((option) => choice.options.indexOf(option) + 1);
  const rec = choice.recommendation;
  const recommendation =
    rec && allowed(rec.text) && (!rec.optionId || options.some((o) => o.id === rec.optionId)) ? rec : null;
  return { question, optionNumbers, choice: options.length ? { ...choice, options, recommendation } : null };
}

/** Apply the originating chat's policy only to the bounded, workspace-scoped Home list. */
export function guardDecisionHome(
  home: OwnerHomeDecisions,
  origins: ReadonlyMap<string, { decision: Decision; channel: string } | "task">,
): OwnerHomeDecisions {
  type HomeItem = OwnerHomeDecisions["pending" | "answered" | "closed"][number];
  function project<T extends HomeItem>(item: T): T {
    const origin = origins.get(item.id);
    if (origin === "task") return item;
    // If a thread disappeared after the scoped query, fail the read before publishing any unfiltered text.
    if (!origin?.channel) throw new Error("Missing decision conversation for Slack Home");
    const guard = readChatEgressPolicy("slack", origin.channel);
    if (!guard) return item;
    const content = projectContent(origin.decision, guard);
    const options = (content?.choice?.options ?? []).map((o) => ({
      id: o.id,
      label: o.label,
      recommended: content?.choice?.recommendation?.optionId === o.id,
    }));
    const ref = "thread" in item ? item.thread : null;
    const selected = origin.decision.answerChoiceId;
    const hideAnswer = !content || (selected && !options.some((o) => o.id === selected));
    return {
      ...item,
      question: content ? item.question : "Pergunta indisponível nesta conversa.",
      ...("options" in item ? { options } : {}),
      ...(ref
        ? {
            thread: {
              ...ref,
              title: guardEgressText(ref.title, guard).text,
              answerHere: !!content && ref.answerHere,
            },
          }
        : {}),
      ...("answer" in item
        ? { answer: hideAnswer ? "Resposta indisponível" : guardEgressText(item.answer, guard).text }
        : {}),
    };
  }
  return {
    ...home,
    pending: home.pending.map(project),
    answered: home.answered.map(project),
    closed: home.closed.map(project),
  };
}

function guardedDecision(decision: Decision, content: ReturnType<typeof visibleDecisionContent>) {
  const view = decisionCardDecisions([decision])[0]!;
  const question = content?.question.trim().split("\n")[0]?.slice(0, 2900) || "Decisão";
  const options = view.options?.map((o) => {
    const visible = content?.choice?.options.some((option) => option.id === o.id);
    // Keep original action positions even when an earlier effect is withheld.
    return visible
      ? { ...o, recommended: content?.choice?.recommendation?.optionId === o.id }
      : { ...o, label: "Opção indisponível", fullText: "", recommended: false, contentWithheld: true };
  });
  return { ...view, question, questionWithheld: !content, options };
}

function originLink({ record, chat }: NonNullable<ReturnType<typeof resolveDecisionThread>>) {
  const root = record.rootCanonicalChatId ? dbGetChat(record.rootCanonicalChatId) : null;
  return decisionOriginLink(record, chat, root);
}

export function privateDecisionBlocks(decision: Decision, id: string, channel: string, link?: string) {
  const content = visibleDecisionContent(decision, channel, link);
  if (content === undefined) return null;
  const view = guardedDecision(decision, content);
  if (view.questionWithheld)
    return {
      blocks: [
        {
          type: "section" as const,
          text: { type: "plain_text" as const, text: "Pergunta indisponível nesta conversa.", emoji: false },
        },
      ],
      visibleOptionIds: null,
      linked: false,
    };
  const blocks = privateCardLayout(view, id, content?.link);
  const { options } = view;
  const visibleOptionIds = options?.filter((o) => !o.contentWithheld).map((o) => o.id) ?? [];
  return { blocks, visibleOptionIds, linked: !!content?.link };
}

function answeredRevision(decision: Decision, row: Presentation) {
  return decision.status === "answered" && decision.revision === row.revision + 1;
}

function retiredRevision(decision: Decision, row: Presentation) {
  return decision.status === "superseded" && decision.answeredAt === null && decision.revision === row.revision;
}

/** Only for the verified recipient of the matching private receipt. No free answer or actor labels. */
function privateStatus(decision: Decision): string {
  const when =
    new Date(decision.answeredAt ?? decision.updatedAt).toISOString().slice(0, 16).replace("T", " ") + " UTC";
  const retired = decisionRetirement(decision);
  if (retired) {
    const status = {
      acknowledged: "Reconhecida sem resposta",
      closed: "Encerrada sem resposta",
      replaced: "Substituída sem resposta",
    };
    return status[retired] + "\n" + when;
  }
  const attribution = decisionAttribution(decision);
  const model = attribution?.model ? " (" + attribution.model + ")" : "";
  const who = {
    owner_card: "Você respondeu pelo cartão",
    ravi: "Ravi" + model + " respondeu por conta própria",
    ravi_recorded:
      "Ravi" +
      model +
      (attribution?.sourceExtent === "whole"
        ? " registrou sua mensagem completa"
        : " registrou um trecho da sua mensagem"),
    operator: "Resposta do operador local",
  };
  return (attribution ? who[attribution.kind] : "Autoria não registrada") + "\n" + when;
}

function verifiedReceipt(decision: Decision, row: Presentation, scope: Scope) {
  if (row.account_id !== scope.accountId || row.surface !== "origin" || !row.editable) return null;
  // A definite loss of subscription removes permission to restate content. Read errors still propagate.
  const binding = resolveDecisionThread(decision.origin);
  if (!binding) return null;
  const { record } = binding;
  if (
    record.instanceId !== row.instance_id ||
    record.accountId !== scope.accountId ||
    !scope.instanceAliases.includes(record.instanceId) ||
    record.platformChatId !== row.conversation
  )
    return null;
  const target = recipient(decision, record, scope);
  if (!target?.dm || target.user !== row.recipient) return null;
  return binding;
}

/**
 * A closing edit may have overtaken this upgrade, even if Slack lost the reply.
 * Invalidate *its* claim as well as any closed receipt. Only the presentation is
 * rearmed. The decision stays final and the next editor rechecks what it may show.
 */
function settleRefresh(row: Presentation, uncertain: boolean, limitedUntil: number) {
  // A definitive rate limit cannot have applied the upgrade. Settle its lease and persist
  // the deadline together, even if an event already consumed the original refresh phase.
  if (limitedUntil) {
    mutate(
      `UPDATE decision_presentations SET edit_not_before=MAX(edit_not_before,?),
         next_attempt_at=MAX(edit_not_before,?,CASE WHEN refresh_pending=2 THEN 0 ELSE next_attempt_at END),
         refresh_pending=0
       WHERE id=? AND account_id=? AND instance_id=? AND conversation IS ? AND message_id IS ?`,
      limitedUntil,
      limitedUntil,
      row.id,
      row.account_id,
      row.instance_id,
      row.conversation,
      row.message_id,
    );
    return;
  }
  mutate(
    `UPDATE decision_presentations SET refresh_pending=?,state='sent',next_attempt_at=edit_not_before,
       edit_attempts=CASE WHEN state='failed' THEN 0 ELSE edit_attempts END
     WHERE id=? AND account_id=? AND instance_id=? AND conversation IS ? AND message_id IS ?
       AND (state IN ('sent','closed') OR (state='failed' AND edit_attempts>=? AND ?=0))
       AND refresh_pending IN (2,4)`,
    uncertain ? 3 : 0,
    row.id,
    row.account_id,
    row.instance_id,
    row.conversation,
    row.message_id,
    MAX_ATTEMPTS,
    Number(uncertain),
  );
}

/** A timed-out request may still apply later. Treat its exact Slack edit as
 * evidence to reconcile, never as authority to answer or choose a destination. */
export function decisionRefreshEvidence(
  event: SlackEventPayload,
  account: string,
  instance: string,
  local?: { botId: string; userId: string } | null,
) {
  if (
    event.type !== "message" ||
    event.subtype !== "message_changed" ||
    typeof event.channel !== "string" ||
    !event.channel.startsWith("D")
  )
    return;
  const message = event.message as { ts?: string; blocks?: unknown[]; bot_id?: unknown; user?: unknown } | undefined;
  if (typeof message?.ts !== "string" || !Array.isArray(message.blocks)) return;
  // Reject known foreign edits before scope lookup or storage. Never wait for auth.test
  // here. Missing author metadata still requires an exact match against the saved receipt.
  if (
    local &&
    ((message.bot_id != null && message.bot_id !== local.botId) ||
      (message.user != null && message.user !== local.userId))
  )
    return;
  const marker = (message.blocks[1] as { block_id?: unknown } | undefined)?.block_id;
  return issuedDecisionEdit(account, instance, marker, event.channel, message.ts);
}

export function observeDecisionRefresh(evidence: DecisionEditEvidence, scope: Scope) {
  if (!scope.instanceAliases.length) return;
  // No await or callback while this connection has a different timeout. Both the ACK
  // path and the retry batch must yield to a second writer instead of blocking the socket.
  const db = getDb();
  const { timeout } = db.query("PRAGMA busy_timeout").get() as { timeout: number };
  db.exec("PRAGMA busy_timeout = 0");
  try {
    // Only transient exhaustion leaves the marker armed. Consuming it and granting
    // one new budget is atomic, so even a crash before marker cleanup cannot replay it.
    runThreadMutation(
      db,
      `UPDATE decision_presentations SET refresh_pending=0,state='sent',next_attempt_at=edit_not_before,
         edit_attempts=CASE WHEN state='failed' THEN 0 ELSE edit_attempts END
       WHERE id=? AND account_id=? AND instance_id IN (${scope.instanceAliases.map(() => "?").join(",")})
         AND conversation=? AND message_id=? AND editable=1 AND surface='origin'
         AND (state IN ('sent','closed') OR (state='failed' AND edit_attempts>=?))
         AND refresh_pending IN (2,3,4)`,
      evidence.id,
      scope.accountId,
      ...scope.instanceAliases,
      evidence.channel,
      evidence.ts,
      MAX_ATTEMPTS,
    );
  } finally {
    db.exec(`PRAGMA busy_timeout = ${timeout}`);
  }
}

// Only these outcomes prove the submitted upgrade could not have applied.
// In particular, Slack allows partial application on internal_error and fatal_error.
const receiptRefusals = new Set(["cant_update_message", "edit_window_closed", "channel_not_found", "is_archived"]);
const payloadRefusals = new Set(["invalid_blocks", "msg_too_long", "invalid_attachments", "block_mismatch"]);

/** Upgrade an existing DM once, without a new post or a second delivery ledger. */
async function refreshOpenReceipt(decision: Decision, row: Presentation, scope: Scope, client: Client) {
  // Reserve the original receipt against concurrent refresh and closure. A crash leaves closure eligible after the lease.
  const lease = Date.now() + 60_000;
  if (
    !mutate(
      `UPDATE decision_presentations SET refresh_pending=2,next_attempt_at=?
     WHERE id=? AND state='sent' AND refresh_pending=1 AND next_attempt_at<=?
     AND EXISTS (SELECT 1 FROM decisions d WHERE d.id=decision_id AND d.status='open'
       AND d.revision=decision_presentations.revision AND d.owner_id=?)`,
      lease,
      row.id,
      Date.now(),
      decision.ownerId,
    )
  )
    return;
  let uncertain = false;
  let applied = false;
  let terminal: "missing" | "refused" | undefined;
  let limitedUntil = 0;
  let issued: ReturnType<typeof reserveDecisionEdit>;
  try {
    if (!row.message_id || !row.conversation || !row.visible_option_ids || !row.instance_id) return;
    const binding = verifiedReceipt(decision, row, scope);
    if (!binding) return;
    const link = originLink(binding);
    if (!link) return;
    const card = privateDecisionBlocks(decision, row.id, row.conversation, link);
    if (!card?.linked || JSON.stringify(card.visibleOptionIds) !== row.visible_option_ids) return;
    // Recipient lookup can overlap a revision change. Never send a superseded projection.
    if (
      !getDb()
        .query(`SELECT 1 FROM decisions WHERE id=? AND status='open' AND revision=? AND owner_id=?`)
        .get(row.decision_id, row.revision, decision.ownerId)
    )
      return;
    issued = reserveDecisionEdit(scope.accountId, scope.connectionInstanceId ?? row.instance_id, {
      id: row.id,
      channel: row.conversation,
      ts: row.message_id,
    });
    if (!issued) return;
    const { blockId } = issued;
    const request = {
      signal: AbortSignal.timeout(30_000),
      channel: row.conversation,
      ts: row.message_id,
      text: "Decisão para você",
      blocks: card.blocks.map((block, index) => (index === 1 ? { ...block, block_id: blockId } : block)),
    };
    uncertain = true;
    const receipt = await client.updateMessage(request);
    if (receipt.channel !== row.conversation || receipt.ts !== row.message_id || receipt.messageId !== row.message_id)
      throw new Error("Slack returned a different decision receipt during refresh");
    applied = true;
    uncertain = false;
  } catch (error) {
    if (error instanceof SlackTransportError && error.details?.mayHaveRun === false) uncertain = false;
    if (error instanceof SlackApiError) {
      const code = error.slackError;
      if (code === "ratelimited") limitedUntil = Date.now() + Math.max(backoff(0), error.retryAfterMs ?? 0);
      if (code === "message_not_found") terminal = "missing";
      else if (receiptRefusals.has(code)) terminal = "refused";
      if (limitedUntil || terminal || payloadRefusals.has(code)) uncertain = false;
    }
    throw error;
  } finally {
    let settled = false;
    try {
      if (terminal) {
        // Keep the original DM actionable while its question is open. A refusal
        // to edit cannot undo delivery or a close that already succeeded.
        mutate(
          `UPDATE decision_presentations SET
             state=CASE WHEN ? THEN 'closed' ELSE state END,
             refresh_pending=CASE WHEN state='sent' AND NOT ? THEN ${EDIT_REFUSED} ELSE 0 END,
             next_attempt_at=0
           WHERE ${receiptAddress} AND state IN ('sent','closed','failed')`,
          Number(terminal === "missing"),
          Number(terminal === "missing"),
          ...receiptKeys(row),
        );
      } else settleRefresh(row, uncertain, limitedUntil);
      settled = true;
    } finally {
      if (issued && !uncertain) {
        // The exact reply itself confirms application, even if no edit event follows.
        if (applied && !settled) deferAppliedDecisionEdit(issued.reservation);
        else releaseDecisionEdit(issued.reservation);
      }
    }
  }
}

/** Only restate content this very DM already showed and may still show. Never copy answer text. */
function receiptBlocks(decision: Decision, row: Presentation, scope: Scope, status: string) {
  const plain = (text: string) => ({ type: "plain_text" as const, text, emoji: false });
  const neutral = [{ type: "section" as const, text: plain(status) }];
  if (
    !(answeredRevision(decision, row) || retiredRevision(decision, row)) ||
    row.surface !== "origin" ||
    !row.visible_option_ids ||
    !row.conversation
  )
    return neutral;
  const binding = verifiedReceipt(decision, row, scope);
  if (!binding) return neutral;
  const content = visibleDecisionContent(decision, row.conversation, originLink(binding));
  const view = guardedDecision(decision, content);
  if (view.questionWithheld) return neutral;
  const summary = privateStatus(decision);
  if (retiredRevision(decision, row)) return [{ type: "section" as const, text: plain(summary) }];
  const shown: unknown = JSON.parse(row.visible_option_ids);
  const selected = view.options?.find((o) => o.id === decision.answerChoiceId);
  const choice =
    selected && !selected.contentWithheld && Array.isArray(shown) && shown.includes(selected.id)
      ? selected.fullText
      : null;
  return [
    { type: "section" as const, text: plain(view.question) },
    ...(content?.link ? [originBlock(content.link)] : []),
    { type: "context" as const, elements: [plain(choice ? status + " · " + choice : status), plain(summary)] },
  ];
}

function mutate(sql: string, ...args: (string | number | null)[]) {
  return runThreadMutation(getDb(), sql, ...args).changes;
}

const receiptAddress = "id=? AND conversation=? AND message_id=? AND account_id=? AND instance_id=?";
function receiptKeys(row: Presentation) {
  return [row.id, row.conversation, row.message_id, row.account_id, row.instance_id];
}

function closeEditedReceipt(row: Presentation) {
  const keys = receiptKeys(row);
  // A late acknowledgement of the first close cannot cancel a corrective edit.
  mutate(
    `UPDATE decision_presentations SET state='closed',next_attempt_at=? WHERE state='sent' AND ${receiptAddress} AND refresh_pending=?`,
    Date.now() + 60_000,
    ...keys,
    row.refresh_pending,
  );
  if (
    !getDb()
      .query(`SELECT 1 FROM decision_presentations WHERE state='closed' AND ${receiptAddress}`)
      .get(...keys)
  )
    throw new Error("Decision receipt closure not saved");
}

function saveCloseFailure(row: Presentation, lease: number, error: unknown) {
  const keys = receiptKeys(row);
  const api = error instanceof SlackApiError ? error : undefined;
  const missing = api?.slackError === "message_not_found";
  const permanent = api && receiptRefusals.has(api.slackError);
  // These replies describe the message itself. A newer claim cannot make it editable.
  if (missing || permanent) {
    mutate(
      `UPDATE decision_presentations SET state=?, refresh_pending=0
       WHERE ${receiptAddress} AND (state='sent' OR (state IN ('failed','closed') AND refresh_pending IN (2,3,4)))`,
      missing ? "closed" : "failed",
      ...keys,
    );
    if (!missing) logger.warn("Private decision receipt edit refused", { presentation: row.id });
    return;
  }

  // A rejected payload may have been superseded by a new policy or projection.
  if (api && payloadRefusals.has(api.slackError)) {
    mutate(
      `UPDATE decision_presentations SET state='failed',refresh_pending=0
       WHERE ${receiptAddress} AND state='sent' AND edit_attempts=? AND refresh_pending=? AND next_attempt_at=?`,
      ...keys,
      row.edit_attempts,
      row.refresh_pending,
      lease,
    );
    logger.warn("Private decision receipt payload refused", { presentation: row.id });
    return;
  }

  const now = Date.now();
  const retryAfter = api?.retryAfterMs ?? 0;
  const limited = api?.slackError === "ratelimited" || retryAfter > 0;
  const deadline = limited ? now + (retryAfter || backoff(0)) : 0;
  const next = Math.max(now + backoff(row.edit_attempts), deadline);
  const exhausted = row.edit_attempts + 1 >= MAX_ATTEMPTS;
  // Only the current editor owns the failure count. An older response can still
  // extend the minimum retry time, without replacing the current lease or backoff.
  const owned = mutate(
    `UPDATE decision_presentations SET state=?, edit_attempts=edit_attempts+1,
       edit_not_before=MAX(edit_not_before,?), next_attempt_at=MAX(edit_not_before,?)
     WHERE ${receiptAddress} AND state='sent' AND edit_attempts=? AND refresh_pending=? AND next_attempt_at=?`,
    exhausted ? "failed" : "sent",
    deadline,
    next,
    ...keys,
    row.edit_attempts,
    row.refresh_pending,
    lease,
  );
  if (!owned && limited) {
    mutate(
      `UPDATE decision_presentations SET edit_not_before=MAX(edit_not_before,?)
       WHERE ${receiptAddress}`,
      deadline,
      ...keys,
    );
  }
  logger.warn("Private decision receipt edit failed", { presentation: row.id, exhausted: Boolean(owned && exhausted) });
}

async function present(row: Presentation, scope: Scope, client: Client, recordFailure: (label: string) => void) {
  const decision = getDecision(row.decision_id);
  if (!decision || decision.origin.type !== "thread") return;
  const current = decision.status === "open" && decision.revision === row.revision;
  if (!current) {
    if (row.state === "sent" && row.editable) {
      if (!row.message_id || !row.conversation) throw new Error("Incomplete saved decision receipt");
      // Use only the saved receipt in its original workspace, even if the waiting session was detached.
      if (row.account_id !== scope.accountId || !row.instance_id || !scope.instanceAliases.includes(row.instance_id))
        return;
      if (row.refresh_pending === EDIT_REFUSED) {
        mutate(
          `UPDATE decision_presentations SET state='failed', refresh_pending=0
           WHERE ${receiptAddress} AND state='sent' AND refresh_pending=${EDIT_REFUSED}`,
          ...receiptKeys(row),
        );
        return;
      }
      // Edits, unlike posts, can be replayed after a lost response. Address only the original receipt.
      const lease = Date.now() + 60_000;
      if (
        !mutate(
          `UPDATE decision_presentations SET next_attempt_at=? WHERE id=? AND state='sent' AND next_attempt_at<=?
             AND edit_not_before<=? AND refresh_pending=? AND edit_attempts=? AND edit_attempts<? AND conversation=? AND message_id=? AND account_id=? AND instance_id=?`,
          lease,
          row.id,
          Date.now(),
          Date.now(),
          row.refresh_pending,
          row.edit_attempts,
          MAX_ATTEMPTS,
          row.conversation,
          row.message_id,
          row.account_id,
          row.instance_id,
        )
      )
        return;
      const text = answeredRevision(decision, row) ? "Decisão respondida" : "Pergunta encerrada";
      const blocks = receiptBlocks(decision, row, scope, text);
      try {
        const receipt = await client.updateMessage({ channel: row.conversation, ts: row.message_id, text, blocks });
        if (
          receipt.channel !== row.conversation ||
          receipt.ts !== row.message_id ||
          receipt.messageId !== row.message_id
        )
          throw new Error("Slack returned a different decision receipt");
        closeEditedReceipt(row);
        return;
      } catch (error) {
        recordFailure("decision-receipt-edit");
        saveCloseFailure(row, lease, error);
        return;
      }
    }
    mutate(
      "UPDATE decision_presentations SET state='closed',refresh_pending=0 WHERE id=? AND state=? AND refresh_pending=?",
      row.id,
      row.state,
      row.refresh_pending,
    );
    return;
  }
  if (row.state === "sent" && row.refresh_pending === 1) {
    await refreshOpenReceipt(decision, row, scope, client);
    return;
  }
  if (row.state !== "pending") return;
  const binding = resolveDecisionThread(decision.origin);
  const record = binding?.record;
  if (record && (record.accountId !== scope.accountId || !scope.instanceAliases.includes(record.instanceId))) return;
  const target = record?.providerThreadId ? recipient(decision, record, scope) : null;
  const card =
    binding && record?.providerThreadId && target
      ? privateDecisionBlocks(decision, row.id, record.platformChatId, originLink(binding))
      : null;
  if (!record?.providerThreadId || !target || !card) {
    const exhausted = row.attempts + 1 >= MAX_ATTEMPTS;
    mutate(
      "UPDATE decision_presentations SET state=?,next_attempt_at=?,attempts=attempts+1 WHERE id=? AND state='pending' AND attempts=?",
      exhausted ? "failed" : "pending",
      Date.now() + backoff(row.attempts),
      row.id,
      row.attempts,
    );
    if (exhausted || !row.attempts)
      logger.warn(
        target ? "Decision policy unavailable before delivery" : "No verified decision recipient in this conversation",
        { presentation: row.id },
      );
    return;
  }
  const channel = record.platformChatId;
  const editable = row.surface === "origin" && target.dm;
  const { blocks, visibleOptionIds } = card;
  const visibleIds = editable && visibleOptionIds ? JSON.stringify(visibleOptionIds) : null;
  // A process loss after this commit is ambiguous. Never reclaim a post by lease expiry.
  if (
    !mutate(
      `UPDATE decision_presentations SET state='sending',account_id=?,instance_id=?,recipient=?,conversation=?,editable=?,visible_option_ids=?,attempts=attempts+1,next_attempt_at=?
    WHERE id=? AND state='pending' AND next_attempt_at<=? AND attempts=? AND attempts<? AND EXISTS
    (SELECT 1 FROM decisions d WHERE d.id=decision_id AND d.status='open' AND d.revision=decision_presentations.revision AND d.owner_id=?)`,
      record.accountId,
      record.instanceId,
      target.user,
      channel,
      Number(editable),
      visibleIds,
      Date.now() + 120000,
      row.id,
      Date.now(),
      row.attempts,
      MAX_ATTEMPTS,
      decision.ownerId,
    )
  )
    return;
  const input = { channel, blocks, text: "Decisão para você" };
  try {
    const result = editable
      ? await client.postMessage({ ...input, clientMsgId: row.id, unfurlLinks: false, unfurlMedia: false })
      : await client.postEphemeral({
          ...input,
          user: target.user,
          ...(row.surface === "thread" ? { threadTs: record.providerThreadId } : {}),
        });
    if (result.channel !== channel || !result.messageId) throw new Error("Missing decision presentation receipt");
    if (
      !mutate(
        "UPDATE decision_presentations SET state='sent',message_id=?,next_attempt_at=0 WHERE id=? AND state IN ('sending','unknown')",
        result.messageId,
        row.id,
      )
    )
      throw new Error("Decision presentation receipt not saved");
  } catch (error) {
    recordFailure("decision-post");
    const limited = error instanceof SlackApiError && error.slackError === "ratelimited";
    const unsent = error instanceof SlackTransportError && error.details?.mayHaveRun === false;
    const safeRetry = limited || unsent;
    const state =
      safeRetry && row.attempts + 1 < MAX_ATTEMPTS
        ? "pending"
        : safeRetry || error instanceof SlackApiError
          ? "failed"
          : "unknown";
    const delay =
      limited && error.retryAfterMs !== undefined ? Math.max(1000, error.retryAfterMs) : backoff(row.attempts);
    mutate(
      "UPDATE decision_presentations SET state=?,next_attempt_at=? WHERE id=? AND state='sending'",
      state,
      Date.now() + delay,
      row.id,
    );
    logger.warn("Private decision post did not return a receipt", { presentation: row.id, state });
  }
}

/** Finish the current receipt on drain, leaving every unclaimed row for the next runner. */
export async function reconcilePrivateDecisions(
  scope: Scope,
  client: Client,
  accepting: () => boolean = () => true,
  recordFailure: (label: string) => void = () => {},
) {
  if (!scope.instanceAliases.length || !accepting()) return;
  if (!retryDecisionEdits(scope, accepting, observeDecisionRefresh)) return;
  const rows = getDb()
    .query(`SELECT p.* FROM decision_presentations p JOIN decisions d ON d.id=p.decision_id
    JOIN slack_thread_lifecycle t ON t.request_id=d.origin_id
    WHERE t.account_id=? AND t.instance_id IN (${scope.instanceAliases.map(() => "?").join(",")}) AND p.next_attempt_at<=? AND p.edit_not_before<=?
    AND (p.account_id IS NULL OR (p.account_id=t.account_id AND p.instance_id=t.instance_id))
    AND (p.state IN ('pending','sending') OR (p.state='sent' AND (p.refresh_pending=1 OR d.revision<>p.revision OR d.status<>'open'))
      OR (p.state='closed' AND p.refresh_pending IN (2,3) AND p.editable=1 AND (d.revision<>p.revision OR d.status<>'open')))
    ORDER BY p.next_attempt_at,p.rowid LIMIT 20`)
    .all(scope.accountId, ...scope.instanceAliases, Date.now(), Date.now()) as Presentation[];
  for (const row of rows) {
    if (!accepting()) break;
    try {
      if (row.state === "sending")
        mutate("UPDATE decision_presentations SET state='unknown' WHERE id=? AND state='sending'", row.id);
      else {
        if (row.state === "closed") {
          // An interrupted or unconfirmed upgrade may have applied without a message_changed event.
          // Reassert closure once. Keep listening for positive evidence even after this bounded pass.
          if (
            !mutate(
              `UPDATE decision_presentations SET state='sent',refresh_pending=4
            WHERE id=? AND state='closed' AND refresh_pending=? AND next_attempt_at<=?
            AND conversation=? AND message_id=? AND account_id=? AND instance_id=?`,
              row.id,
              row.refresh_pending,
              Date.now(),
              row.conversation,
              row.message_id,
              row.account_id,
              row.instance_id,
            )
          )
            continue;
          row.state = "sent";
          row.refresh_pending = 4;
        }
        await present(row, scope, client, recordFailure);
      }
    } catch (error) {
      recordFailure("decision-reconciliation");
      mutate(
        "UPDATE decision_presentations SET next_attempt_at=? WHERE id=? AND state=? AND refresh_pending=?",
        Date.now() + Math.max(60_000, error instanceof SlackApiError ? (error.retryAfterMs ?? 0) : 0),
        row.id,
        row.state,
        row.refresh_pending,
      );
      logger.warn("Private decision reconciliation deferred", {
        presentation: row.id,
        cause: error instanceof Error ? error.name : "unknown",
      });
    }
  }
}

function action(envelope: SlackSocketEnvelope) {
  const payload = envelope.payload as
    | {
        type?: string;
        actions?: { action_id?: string; value?: string }[];
        trigger_id?: string;
        user?: { id?: string };
        channel?: { id?: string };
        container?: { type?: string; channel_id?: string; message_ts?: string };
        message?: { ts?: string };
      }
    | undefined;
  const button = payload?.actions?.[0];
  return envelope.type === "interactive" &&
    payload?.type === "block_actions" &&
    payload.actions?.length === 1 &&
    button &&
    /^ravi_private_decision(?:_[1-6])?$/.test(button.action_id ?? "")
    ? { payload, button }
    : null;
}

export function isPrivateDecisionAction(envelope: SlackSocketEnvelope) {
  return Boolean(action(envelope));
}

/** Only the receipt of the message actually tapped can lead to the existing, verified form. */
export function privateDecisionClick(envelope: SlackSocketEnvelope, scope: Scope) {
  const hit = action(envelope);
  if (!hit) return null;
  const { button, payload } = hit;
  const match = /^([a-f0-9-]{36})(?::([a-z0-9][a-z0-9_-]{0,31}))?$/.exec(button.value ?? "");
  if (!match || payload.container?.type !== "message" || !payload.trigger_id) return null;
  const row = getDb().query("SELECT * FROM decision_presentations WHERE id=?").get(match[1]!) as Presentation | null;
  if (
    !row ||
    row.account_id !== scope.accountId ||
    !row.instance_id ||
    !scope.instanceAliases.includes(row.instance_id) ||
    !row.recipient ||
    !row.message_id ||
    !row.conversation ||
    row.recipient !== payload.user?.id ||
    row.conversation !== (payload.channel?.id ?? payload.container.channel_id) ||
    row.message_id !== (payload.container.message_ts ?? payload.message?.ts) ||
    (payload.message?.ts && payload.message.ts !== row.message_id) ||
    (payload.container.channel_id && payload.container.channel_id !== row.conversation)
  )
    return null;
  const d = getDecision(row.decision_id);
  if (!d || d.origin.type !== "thread") return null;
  const record = resolveDecisionThread(d.origin)?.record;
  if (!record) return { unavailable: true as const, triggerId: payload.trigger_id };
  if (
    record.accountId !== scope.accountId ||
    !scope.instanceAliases.includes(record.instanceId) ||
    record.platformChatId !== row.conversation ||
    record.instanceId !== row.instance_id
  )
    return null;
  const optionId = match[2] ?? null;
  const current = d.status === "open" && d.revision === row.revision;
  const answered = answeredRevision(d, row);
  const matchesAction = optionId
    ? d.choice?.options[Number(button.action_id?.split("_").at(-1)) - 1]?.id === optionId
    : button.action_id === "ravi_private_decision";
  const target = recipient(d, record, scope);
  const verified = matchesAction && target?.user === row.recipient && (!row.editable || target.dm);
  if (current && (row.state !== "sent" || !verified)) return null;
  const showReceipt =
    (answered || retiredRevision(d, row)) && verified && (row.state === "sent" || row.state === "closed");
  // A stale tap can outlive both the original policy and the DM edit. Check the saved conversation again.
  if (showReceipt && ((row.editable && !row.visible_option_ids) || !visibleDecisionContent(d, row.conversation)))
    return { unavailable: true as const, triggerId: payload.trigger_id };
  return {
    answered: answered && showReceipt,
    receiptStatus: showReceipt ? privateStatus(d) : null,
    userId: row.recipient,
    triggerId: payload.trigger_id,
    decisionId: d.id,
    revision: row.revision,
    optionId,
  };
}
