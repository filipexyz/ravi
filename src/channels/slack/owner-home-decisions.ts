/**
 * The owner's decisions as one Slack app's Home sees them: the same rows the core model (`ownerHomeDecisions`) turns
 * into the Decisões tab, already narrowed to this app's account and instance IN THE QUERY, before any limit. A page of
 * another workspace's decisions can never push this workspace's out of the list or out of the counts.
 *
 * A decision belongs here when it was asked in a task, in a thread whose record is gone, or in a thread of this
 * account under one of this instance's names (slug or canonical id). A thread of another account or instance is
 * "elsewhere": never listed, only counted while open.
 */

import { decisionFromRow, type DecisionRow } from "../../decisions/store.js";
import type { Decision } from "../../decisions/types.js";
import { getDb } from "../../router/router-db.js";

export interface SlackOwnerHomeDecisionScope {
  readonly accountId: string;
  /** The names this instance goes by; an empty list matches no thread of this app. */
  readonly instanceIds: readonly string[];
}

export interface SlackOwnerHomeDecisionRows {
  /** Open decisions of this workspace, oldest first, up to the limit. */
  readonly open: Decision[];
  /** Every open decision of this workspace (not only the listed ones). */
  readonly openTotal: number;
  /** Open decisions of the same person asked in another workspace. */
  readonly openElsewhere: number;
  /** The last ones this person answered personally (their message or their click is the source), newest first. */
  readonly answered: Decision[];
  /** The last replaced ones, newest first. */
  readonly closed: Decision[];
}

export function listSlackOwnerHomeDecisions(
  ownerId: string,
  scope: SlackOwnerHomeDecisionScope,
  limits: { open: number; answered: number; closed: number },
): SlackOwnerHomeDecisionRows {
  const db = getDb();
  const instanceIds = [...new Set(scope.instanceIds)];
  const names = instanceIds.length ? instanceIds.map(() => "?").join(",") : "NULL";
  const from = `
    FROM decisions d
    LEFT JOIN slack_thread_lifecycle t ON d.origin_type = 'thread' AND t.request_id = d.origin_id
    WHERE d.owner_type = 'human' AND d.owner_id = ?`;
  const here = `(t.request_id IS NULL OR (t.account_id = ? AND t.instance_id IN (${names})))`;
  const params = [ownerId, scope.accountId, ...instanceIds];
  const rows = (where: string, order: string, limit: number) =>
    (
      db
        .query(`SELECT d.* ${from} AND ${here} AND ${where} ORDER BY ${order} LIMIT ?`)
        .all(...params, Math.max(1, limit)) as DecisionRow[]
    ).map(decisionFromRow);
  const count = (where: string) =>
    (db.query(`SELECT COUNT(*) AS n ${from} AND ${where}`).get(...params) as { n: number } | null)?.n ?? 0;
  return {
    open: rows("d.status = 'open'", "d.asked_at ASC, d.id ASC", limits.open),
    openTotal: count(`${here} AND d.status = 'open'`),
    openElsewhere: count(`NOT ${here} AND d.status = 'open'`),
    answered: rows(
      "d.status = 'answered' AND d.source_message_id IS NOT NULL",
      "d.answered_at DESC, d.id DESC",
      limits.answered,
    ),
    closed: rows("d.status = 'superseded'", "d.updated_at DESC, d.id DESC", limits.closed),
  };
}
