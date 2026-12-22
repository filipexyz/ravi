/**
 * The owner's decisions as one Slack app's Home sees them: the same rows the core model (`ownerHomeDecisions`) turns
 * into the Decisões tab, already narrowed to this app's account and instance IN THE QUERY, before any limit. A page of
 * another workspace's decisions can never push this workspace's out of the list or out of the counts.
 *
 * A decision belongs here when it was asked in a task or in a thread of this
 * account under one of this instance's names (slug or canonical id). A thread of another account or instance is
 * "elsewhere": never listed, only counted while open. A thread with no record has no provable scope and is omitted.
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
  /** Open decisions of this workspace, oldest first (all of them the read reached). */
  readonly open: Decision[];
  /** How many open decisions of this workspace the read reached: `open`'s length. */
  readonly openTotal: number;
  /** Open decisions of the same person asked in another workspace, in the same read. */
  readonly openElsewhere: number;
  /** The read stopped at its cap: both counts are then floors ("N+"), never exact. */
  readonly openCapped: boolean;
  /** The last ones this person answered personally (their message or their click is the source), newest first. */
  readonly answered: Decision[];
  /** The last replaced ones, newest first. */
  readonly closed: Decision[];
}

/** Open decisions one read reaches; this workspace's come first, so another's never push them out. */
export const SLACK_OWNER_HOME_OPEN_READ_CAP = 500;

/**
 * One read for the open decisions: the list and its counts come from the same rows (no separate COUNT), so the panel
 * never says "1" next to an empty list. This workspace's rows sort first, then the oldest.
 */
export function listSlackOwnerHomeDecisions(
  ownerId: string,
  scope: SlackOwnerHomeDecisionScope,
  limits: { answered: number; closed: number },
): SlackOwnerHomeDecisionRows {
  const db = getDb();
  const instanceIds = [...new Set(scope.instanceIds)];
  const names = instanceIds.length ? instanceIds.map(() => "?").join(",") : "NULL";
  const from = `
    FROM decisions d
    LEFT JOIN slack_thread_lifecycle t ON d.origin_type = 'thread' AND t.request_id = d.origin_id
    WHERE d.owner_type = 'human' AND d.owner_id = ?
      AND (d.origin_type = 'task' OR t.request_id IS NOT NULL)`;
  const here = `(d.origin_type = 'task' OR (t.account_id = ? AND t.instance_id IN (${names})))`;
  const hereParams = [scope.accountId, ...instanceIds];
  const rows = (where: string, order: string, limit: number) =>
    (
      db
        .query(`SELECT d.* ${from} AND ${here} AND ${where} ORDER BY ${order} LIMIT ?`)
        .all(ownerId, ...hereParams, Math.max(1, limit)) as DecisionRow[]
    ).map(decisionFromRow);
  const openRows = db
    .query(
      `SELECT d.*, CASE WHEN ${here} THEN 1 ELSE 0 END AS owner_home_here ${from} AND d.status = 'open'
       ORDER BY owner_home_here DESC, d.asked_at ASC, d.id ASC LIMIT ?`,
    )
    .all(...hereParams, ownerId, SLACK_OWNER_HOME_OPEN_READ_CAP + 1) as Array<
    DecisionRow & { owner_home_here: number }
  >;
  const openCapped = openRows.length > SLACK_OWNER_HOME_OPEN_READ_CAP;
  const reached = openRows.slice(0, SLACK_OWNER_HOME_OPEN_READ_CAP);
  const open = reached.filter((row) => row.owner_home_here === 1).map(decisionFromRow);
  return {
    open,
    openTotal: open.length,
    openElsewhere: reached.length - open.length,
    openCapped,
    answered: rows(
      "d.status = 'answered' AND d.source_message_id IS NOT NULL",
      "d.answered_at DESC, d.id DESC",
      limits.answered,
    ),
    closed: rows("d.status = 'superseded'", "d.updated_at DESC, d.id DESC", limits.closed),
  };
}
