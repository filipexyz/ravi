import { findSlackThreadLifecycleByChildSession } from "../channels/slack/thread-lifecycle-store.js";
import { logger } from "../utils/logger.js";

const log = logger.child("runtime:workspace-instructions");

export type WorkspaceInstructionsMode = "load" | "skip";

/**
 * Whether a session's runtime loads the workspace's instruction files. `skip` only for a
 * thread child asked for with `create-thread --clean-context`; every other session loads
 * them as before. The mode lives on the thread request, which outlives a session reset.
 */
export function resolveSessionWorkspaceInstructions(sessionKey: string): WorkspaceInstructionsMode {
  if (!sessionKey.includes(":thread:")) return "load";
  try {
    return findSlackThreadLifecycleByChildSession(sessionKey)?.workspaceInstructions === "skip" ? "skip" : "load";
  } catch (error) {
    // The thread request could not be read: the session keeps the normal behavior, and the log says why.
    log.warn("Could not read the thread request; loading the workspace instructions", {
      sessionKey,
      error: error instanceof Error ? error.message : String(error),
    });
    return "load";
  }
}

/**
 * The Claude setting sources of a session: a clean-context session drops `project`, which is
 * where Claude reads the workspace's CLAUDE.md and project settings from.
 */
export function settingSourcesForWorkspaceInstructions(
  sources: ("user" | "project")[] | undefined,
  mode: WorkspaceInstructionsMode,
): ("user" | "project")[] {
  const resolved = sources ?? ["project"];
  return mode === "skip" ? resolved.filter((source) => source !== "project") : resolved;
}
