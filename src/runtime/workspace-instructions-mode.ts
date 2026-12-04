import { findSlackThreadLifecycleByChildSession } from "../channels/slack/thread-lifecycle-store.js";
import { logger } from "../utils/logger.js";

const log = logger.child("runtime:workspace-instructions");

/**
 * Where a session's workspace instructions come from.
 * - `load`: the session's own working directory, as always. A thread child asked for with `create-thread --agent`
 *   runs as that agent, in that agent's directory, so its instructions load this way too.
 * - `skip`: none (`create-thread --clean-context`).
 */
export type WorkspaceInstructionsSource = { mode: "load" } | { mode: "skip"; reason?: string };

/** The provider-facing switch: any source other than the session's own directory turns native discovery off. */
export function providerWorkspaceInstructions(source: WorkspaceInstructionsSource): "load" | "skip" {
  return source.mode === "load" ? "load" : "skip";
}

/**
 * The workspace-instruction source of a session. Only a thread child asked for with `--clean-context` differs from
 * `load`; the choice lives on the thread request, which outlives a reset.
 */
export function resolveSessionWorkspaceInstructions(sessionKey: string): WorkspaceInstructionsSource {
  if (!sessionKey.includes(":thread:")) return { mode: "load" };
  let record: ReturnType<typeof findSlackThreadLifecycleByChildSession>;
  try {
    record = findSlackThreadLifecycleByChildSession(sessionKey);
  } catch (error) {
    // The thread request could not be read: it may have asked for a clean workspace, so the session starts without
    // workspace instructions rather than with ones it may not have wanted, and the trace and the log say why.
    const cause = error instanceof Error ? error.message : String(error);
    log.warn("Could not read the thread request; starting without workspace instructions", { sessionKey, cause });
    return { mode: "skip", reason: `thread request unreadable: ${cause}` };
  }
  return record?.workspaceInstructions === "skip" ? { mode: "skip" } : { mode: "load" };
}
