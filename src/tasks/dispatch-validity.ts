import { getDb } from "../router/router-db.js";
import type { RuntimeLaunchPrompt } from "../runtime/message-types.js";

// Synchronous last check after async preparation, before provider start or yield.
// A receipt proves admission, never that the assignment is still current.
export function isCurrentTaskDispatch(key: string, prompt: RuntimeLaunchPrompt | undefined): boolean {
  if (!prompt?._taskAssignmentId && !prompt?._taskAssigneeInput) return true;
  const assignment = prompt._taskAssignmentId ?? prompt._taskAssigneeInput?.assignmentId;
  if (!assignment || (prompt._taskAssignmentId && prompt._taskAssigneeInput)) return false;
  if (prompt._taskSessionKey !== key || !prompt.taskBarrierTaskId || !prompt._agentId) return false;
  return !!getDb()
    .query(`SELECT 1 FROM task_assignments a JOIN tasks t ON t.id=a.task_id
    JOIN thread_handoffs h ON h.id=a.handoff_id AND h.thread_id=t.thread_id
    JOIN sessions s ON s.session_key=h.target_session_key AND s.agent_id=a.agent_id AND s.name=a.session_name
    WHERE a.id=? AND t.id=? AND a.agent_id=? AND s.session_key=? AND t.status NOT IN ('done','failed')
    AND a.status IN ('assigned','accepted','blocked') AND a.execution_status IN ('accepting','admitted')`)
    .get(assignment, prompt.taskBarrierTaskId, prompt._agentId, key);
}
