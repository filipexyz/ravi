import { getDb } from "../router/router-db.js";

/**
 * The agent a thread child was asked to run as (`create-thread --agent`), or null when it runs as its parent's
 * agent. Read from the thread request, the record that outlives a reset.
 *
 * Every path that resolves a session's agent from something other than the session itself (the route of a message
 * that arrives in the thread, the agent a queued prompt names) asks this first: without it, the next message in the
 * thread would hand the child back to the parent's agent (`getOrCreateSession` follows the agent it is given) and
 * drop its provider session.
 */
export function chosenThreadChildAgentId(sessionKey: string): string | null {
  if (!sessionKey.includes(":thread:")) return null;
  const row = getDb()
    .prepare(
      "SELECT child_agent_id FROM slack_thread_lifecycle WHERE child_session_key = ? AND child_agent_id IS NOT NULL ORDER BY created_at DESC, request_id DESC LIMIT 1",
    )
    .get(sessionKey) as { child_agent_id: string | null } | undefined;
  return row?.child_agent_id ?? null;
}
