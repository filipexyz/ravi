import { dbGetDaemonRestartPendingMessages, dbGetDaemonRestartSessionSnapshot, getDb } from "../router/router-db.js";
import type { RuntimeLaunchPrompt } from "../runtime/message-types.js";
import { classifyTurnProvenance } from "../runtime/turn-provenance.js";

type Run = { id: string; status: string; surface: string };

export function runAtKey(key: string): Run | null {
  return getDb()
    .query<Run, [string]>("SELECT id,status,surface FROM automation_child_runs WHERE child_session_key=?")
    .get(key);
}

// The router can recycle a name. Only the key owns a run. A missing row for
// a reserved headless key means retention won the race, not a new session.
function missingHeadless(key: string) {
  return /^agent:[^:]+:(?:cron|trigger):.+:run:[^:]+$/.test(key);
}

export function humanInput(prompt?: Partial<RuntimeLaunchPrompt>) {
  return (
    !!prompt &&
    !prompt._automationChildRunId &&
    !prompt._jobOutcome &&
    !prompt._daemonRestartResume &&
    classifyTurnProvenance({
      prompt:
        prompt.taskBarrierTaskId && prompt.taskBarrierTaskId === prompt._inheritedTaskBarrierTaskId
          ? { ...prompt, taskBarrierTaskId: undefined }
          : prompt,
      source: prompt.source,
    }).origin === "human"
  );
}

export function restartRunAllowed(key: string, metadata?: Record<string, unknown> | null) {
  const run = runAtKey(key);
  const expected = metadata?.automationChildRunId;
  if (expected !== undefined) return run?.id === expected && run.status === "open";
  if (!run) return !missingHeadless(key);
  return run.status === "open" || (run.surface !== "headless" && metadata?.humanContinuation === true);
}

// The producer can close after capture or even after publication. Only a durable
// contact atom, on the same visible execution, can justify a pending-only drain.
export function hasClosedRunContacts(key: string, epoch: string, expected?: unknown) {
  const run = runAtKey(key);
  if (!run || run.status !== "closed" || run.surface === "headless" || (expected !== undefined && expected !== run.id))
    return false;
  const stored = dbGetDaemonRestartSessionSnapshot(epoch, key)?.metadata?.automationChildRunId;
  if (stored !== undefined && stored !== run.id) return false;
  return dbGetDaemonRestartPendingMessages(epoch, key).some((atom) =>
    humanInput((atom as { launchPrompt?: RuntimeLaunchPrompt } | null)?.launchPrompt),
  );
}

export function acceptsRunInput(key: string, prompt?: Partial<RuntimeLaunchPrompt>): boolean {
  const run = runAtKey(key);
  const expected = prompt?._automationChildRunId;
  const restart = prompt?._daemonRestartResume;
  if (
    restart?.sessionKey &&
    restart.sessionKey !== key &&
    (run || runAtKey(restart.sessionKey) || missingHeadless(restart.sessionKey))
  )
    return false;
  if (expected !== undefined) return run?.id === expected && run.status === "open";
  if (!run) return !missingHeadless(key);
  if (run.status === "open") return true;
  if (run.surface === "headless") return false;
  // A visible session can outlive its automation. Never infer a human
  // continuation from a delivery address or a restart prompt alone.
  if (restart)
    return (
      dbGetDaemonRestartSessionSnapshot(restart.restartEpoch, key)?.metadata?.humanContinuation === true ||
      (restart.pendingOnly === true && hasClosedRunContacts(key, restart.restartEpoch))
    );
  return humanInput(prompt);
}
