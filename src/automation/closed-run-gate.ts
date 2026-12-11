import { getDb } from "../router/router-db.js";
import { logger } from "../utils/logger.js";

const log = logger.child("automation:closed-run-gate");

/**
 * The closed automation child run (cron or trigger run) a session belongs to, or null. A closed run already
 * returned to its parent and never runs another turn: the runtime asks this before it starts or continues a
 * turn for a session (spec cron, "a closed run starts no turn"). Read from the run's durable row, by the
 * session's key and, for a name with no session row left, by the name.
 *
 * A failed read answers null (the session runs as before) and is logged: refusing every turn on a read
 * error would stop all sessions, not only closed runs.
 */
export function findClosedChildRunForSession(input: {
  sessionKey?: string | null;
  sessionName?: string | null;
}): { runId: string; closedAt: number | null } | null {
  try {
    const row = getDb()
      .query<{ id: string; closed_at: number | null }, [string, string]>(
        `SELECT id, closed_at FROM automation_child_runs
         WHERE status = 'closed' AND (child_session_key = ? OR child_session_name = ?)
         ORDER BY updated_at DESC LIMIT 1`,
      )
      .get(input.sessionKey ?? "\u0000", input.sessionName ?? "\u0000");
    return row ? { runId: row.id, closedAt: row.closed_at } : null;
  } catch (error) {
    log.warn("Could not read the automation run of a session; admitting its turn", {
      sessionKey: input.sessionKey ?? null,
      sessionName: input.sessionName ?? null,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}
