import { resolveVerifiedSenderOwner } from "../../approval/grantor.js";
import { isSlackHumanUserId, listOwnedPlatformIdentities } from "../../contacts.js";
import { decisionCardDecisions } from "../../decisions/card-view.js";
import { isInstallationOwner } from "../../decisions/org-tag.js";
import { requireDecisionThread } from "../../decisions/service.js";
import { getDecision } from "../../decisions/store.js";
import type { Decision } from "../../decisions/types.js";
import { guardedSessionForChat, guardTextForGuardedSession } from "../../knowledge/egress/guard.js";
import { getDb } from "../../router/router-db.js";
import { runThreadMutation } from "../../threads/schema-fence.js";
import { logger } from "../../utils/logger.js";
import { SlackApiError, type SlackWebApiClient } from "./client.js";
import "./grantors.js";
import { decisionBlocks } from "./thread-card.js";
import type { SlackThreadLifecycleRecord } from "./thread-lifecycle-store.js";
import type { SlackSocketEnvelope } from "./types.js";

type Scope = { accountId: string; instanceAliases: readonly string[] };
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
  attempts: number;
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

export function privateDecisionBlocks(decision: Decision, id: string, channel: string) {
  const guarded = guardedSessionForChat("slack", channel);
  const guard = (s: string) => (guarded ? guardTextForGuardedSession(s, guarded).text : s);
  const view = decisionCardDecisions([decision])[0]!;
  const question = view.question ?? decision.ask.trim().split("\n")[0]!;
  const safe = guard(question);
  const options = view.options?.map((o) => {
    const label = guard(o.label);
    const fullText = guard(o.fullText);
    return { ...o, label, fullText, contentWithheld: label !== o.label || fullText !== o.fullText };
  });
  const blocks = decisionBlocks([{ ...view, question: safe, questionWithheld: safe !== question, options }], id);
  if (!options?.length)
    blocks.unshift({
      type: "section",
      text: { type: "plain_text", text: safe.slice(0, 2900) || "Decisão", emoji: false },
    });
  return blocks;
}

function mutate(sql: string, ...args: (string | number | null)[]) {
  return runThreadMutation(getDb(), sql, ...args).changes;
}

async function present(row: Presentation, scope: Scope, client: Client) {
  const decision = getDecision(row.decision_id);
  if (!decision || decision.origin.type !== "thread") return;
  const current = decision.status === "open" && decision.revision === row.revision;
  if (!current) {
    if (row.state === "sent" && row.editable && row.message_id && row.conversation) {
      // Edits, unlike posts, can be replayed after a lost response. Address only the original receipt.
      if (
        !mutate(
          "UPDATE decision_presentations SET next_attempt_at=? WHERE id=? AND state='sent' AND next_attempt_at<=?",
          Date.now() + 60000,
          row.id,
          Date.now(),
        )
      )
        return;
      const text =
        decision.status === "answered" && decision.revision === row.revision + 1
          ? "Decisão respondida"
          : "Pergunta encerrada";
      try {
        await client.updateMessage({
          channel: row.conversation,
          ts: row.message_id,
          text,
          blocks: [{ type: "section", text: { type: "plain_text", text } }],
        });
      } catch (error) {
        if (!(error instanceof SlackApiError && error.slackError === "message_not_found")) throw error;
      }
    }
    mutate("UPDATE decision_presentations SET state='closed' WHERE id=? AND state=?", row.id, row.state);
    return;
  }
  if (row.state !== "pending") return;
  const { record } = requireDecisionThread(decision.origin);
  if (
    record.accountId !== scope.accountId ||
    !scope.instanceAliases.includes(record.instanceId) ||
    !record.providerThreadId
  )
    return;
  const target = recipient(decision, record, scope);
  if (!target) {
    mutate(
      "UPDATE decision_presentations SET next_attempt_at=?,attempts=attempts+1 WHERE id=? AND state='pending'",
      Date.now() + 60000,
      row.id,
    );
    if (!row.attempts) logger.warn("No verified decision recipient in this conversation", { presentation: row.id });
    return;
  }
  const channel = record.platformChatId;
  const editable = row.surface === "origin" && target.dm;
  const blocks = privateDecisionBlocks(decision, row.id, channel);
  // A process loss after this commit is ambiguous. Never reclaim a post by lease expiry.
  if (
    !mutate(
      `UPDATE decision_presentations SET state='sending',recipient=?,conversation=?,editable=?,attempts=attempts+1,next_attempt_at=?
    WHERE id=? AND state='pending' AND next_attempt_at<=? AND EXISTS
    (SELECT 1 FROM decisions d WHERE d.id=decision_id AND d.status='open' AND d.revision=decision_presentations.revision AND d.owner_id=?)`,
      target.user,
      channel,
      Number(editable),
      Date.now() + 120000,
      row.id,
      Date.now(),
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
    mutate(
      "UPDATE decision_presentations SET state='sent',message_id=?,next_attempt_at=0 WHERE id=? AND state IN ('sending','unknown')",
      result.messageId,
      row.id,
    );
  } catch (error) {
    const state =
      error instanceof SlackApiError ? (error.slackError === "ratelimited" ? "pending" : "failed") : "unknown";
    mutate(
      "UPDATE decision_presentations SET state=?,next_attempt_at=? WHERE id=? AND state='sending'",
      state,
      Date.now() + 60000,
      row.id,
    );
    logger.warn("Private decision post did not return a receipt", { presentation: row.id, state });
  }
}

/** Independent of the answer dispatcher. No posting on startup for already delivered, pre-migration questions. */
export async function reconcilePrivateDecisions(scope: Scope, client: Client) {
  if (!scope.instanceAliases.length) return;
  const rows = getDb()
    .query(`SELECT p.* FROM decision_presentations p JOIN decisions d ON d.id=p.decision_id
    JOIN slack_thread_lifecycle t ON t.request_id=d.origin_id
    WHERE t.account_id=? AND t.instance_id IN (${scope.instanceAliases.map(() => "?").join(",")}) AND p.next_attempt_at<=?
    AND (p.state IN ('pending','sending') OR (p.state='sent' AND (d.revision<>p.revision OR d.status<>'open')))
    ORDER BY p.next_attempt_at,p.rowid LIMIT 20`)
    .all(scope.accountId, ...scope.instanceAliases, Date.now()) as Presentation[];
  for (const row of rows) {
    try {
      if (row.state === "sending")
        mutate("UPDATE decision_presentations SET state='unknown' WHERE id=? AND state='sending'", row.id);
      else await present(row, scope, client);
    } catch (error) {
      mutate(
        "UPDATE decision_presentations SET next_attempt_at=? WHERE id=? AND state=?",
        Date.now() + 60000,
        row.id,
        row.state,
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
  const { record } = requireDecisionThread(d.origin);
  if (
    record.accountId !== scope.accountId ||
    !scope.instanceAliases.includes(record.instanceId) ||
    record.platformChatId !== row.conversation
  )
    return null;
  const optionId = match[2] ?? null;
  if (d.status === "open" && d.revision === row.revision) {
    if (row.state !== "sent" || recipient(d, record, scope)?.user !== row.recipient) return null;
    if (
      optionId
        ? d.choice?.options[Number(button.action_id?.split("_").at(-1)) - 1]?.id !== optionId
        : button.action_id !== "ravi_private_decision"
    )
      return null;
  }
  return { userId: row.recipient, triggerId: payload.trigger_id, decisionId: d.id, revision: row.revision, optionId };
}
