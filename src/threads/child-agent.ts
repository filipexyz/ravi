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

/**
 * The agent a start of this session runs as, with the runtime's own precedence: a thread child that runs as the agent
 * it was asked for keeps it, else the agent the prompt names, else the session's. A paused input records and is
 * checked against this agent, never against one the start would not use (SEG-N1 of 52cfd84).
 */
export function startAgentId(
  sessionKey: string,
  sessionAgentId: string | null | undefined,
  promptAgentId: string | undefined,
): string | undefined {
  const chosen = chosenThreadChildAgentId(sessionKey);
  if (chosen && sessionAgentId === chosen) return chosen;
  return promptAgentId ?? sessionAgentId ?? undefined;
}
