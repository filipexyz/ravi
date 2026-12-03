import { findSlackThreadLifecycleByChildSession } from "../channels/slack/thread-lifecycle-store.js";
import { expandHome, getAgent, loadRouterConfig } from "../router/index.js";
import { logger } from "../utils/logger.js";

const log = logger.child("runtime:workspace-instructions");

/**
 * Where a session's workspace instructions come from.
 * - `load`: the session's own working directory, as always.
 * - `skip`: none (`create-thread --clean-context`).
 * - `agent`: another agent's workspace, read only for instructions (`create-thread --workspace-from`). The
 *   session's working directory, and so the file boundary of a limited person, stays its own.
 */
export type WorkspaceInstructionsSource =
  | { mode: "load" }
  | { mode: "skip"; reason?: string }
  | { mode: "agent"; agentId: string; cwd: string };

/** The provider-facing switch: any source other than the session's own directory turns native discovery off. */
export function providerWorkspaceInstructions(source: WorkspaceInstructionsSource): "load" | "skip" {
  return source.mode === "load" ? "load" : "skip";
}

/**
 * The workspace-instruction source of a session. Only a thread child asked for with `--clean-context` or
 * `--workspace-from` differs from `load`; the choice lives on the thread request, which outlives a reset.
 */
export function resolveSessionWorkspaceInstructions(sessionKey: string): WorkspaceInstructionsSource {
  if (!sessionKey.includes(":thread:")) return { mode: "load" };
  let record: ReturnType<typeof findSlackThreadLifecycleByChildSession>;
  try {
    record = findSlackThreadLifecycleByChildSession(sessionKey);
  } catch (error) {
    // The thread request could not be read: it may have asked for a clean or chosen workspace, so the session
    // starts without workspace instructions rather than with the parent's, and the trace and the log say why.
    const cause = error instanceof Error ? error.message : String(error);
    log.warn("Could not read the thread request; starting without workspace instructions", { sessionKey, cause });
    return { mode: "skip", reason: `thread request unreadable: ${cause}` };
  }
  if (record?.workspaceAgentId) {
    const agent = getAgent(record.workspaceAgentId) ?? loadRouterConfig().agents[record.workspaceAgentId] ?? null;
    if (agent?.cwd) return { mode: "agent", agentId: record.workspaceAgentId, cwd: expandHome(agent.cwd) };
    // The chosen agent is gone: no instructions, never the parent's workspace the caller asked to avoid.
    log.warn("The workspace agent of this thread no longer exists; starting without workspace instructions", {
      sessionKey,
      workspaceAgentId: record.workspaceAgentId,
    });
    return { mode: "skip", reason: `workspace agent not found: ${record.workspaceAgentId}` };
  }
  return record?.workspaceInstructions === "skip" ? { mode: "skip" } : { mode: "load" };
}
