import {
  dbJobExecutionId,
  dbGetDaemonRestartPendingMessages,
  dbGetDaemonRestartSessionSnapshot,
  getDb,
} from "../router/router-db.js";
import { createHash } from "node:crypto";
import type { RuntimeUserMessage } from "../runtime/host-session.js";
import {
  inheritedContact,
  restartContact,
  type RestartContact,
  type RuntimeLaunchPrompt,
} from "../runtime/message-types.js";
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
  if (expected !== undefined)
    return (
      run?.id === expected &&
      (run.status === "open" ||
        (run.status === "closed" && run.surface !== "headless" && metadata?.activeHumanTurn === true))
    );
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

// A transport redelivery can arrive after an unrelated start drained the
// contact and its pending ID left the live queue. Keep that fact with the
// snapshot. The same ID in a later epoch is independent. Only the host attaches
// this marker, never a producer or the serialized snapshot.
export function bindRestartContact(message: RuntimeUserMessage, key: string, epoch: string) {
  if (!message.pendingId || !humanInput(message.launchPrompt)) return;
  message[restartContact] = restartContactMarker(key, message.savedRestartEpoch ?? epoch, message.pendingId);
  delete message.savedRestartEpoch;
}

// A recapture of an outstanding atom keeps its original receipt. An
// independent capture of the same ID starts its own epoch.
export function restartContactMarker(key: string, epoch: string, pendingId: string): RestartContact {
  return {
    key,
    epoch,
    pendingId,
    path: "$.contactHandoffs.p" + createHash("sha256").update(pendingId).digest("hex"),
    handedOff: false,
  };
}

// A pause releases a host-owned contact through ordinary dispatcher intake.
// Verify the binding against the original snapshot before trusting it again.
export function matchesReleasedContact(key: string, prompt: RuntimeLaunchPrompt): boolean {
  const marker = prompt[restartContact];
  if (!marker || marker.handedOff || restartContactConsumed(prompt, key) || !humanInput(prompt)) return false;
  if (prompt._workRetry && prompt._workRetry.pendingId !== marker.pendingId) return false;
  return dbGetDaemonRestartPendingMessages(marker.epoch, key).some((raw) => {
    const atom = raw as RuntimeUserMessage | null;
    if (!atom) return false;
    // Pause splits a steering cohort. Only the matching original part can
    // attest its contact and task, even for the carrier's own pending ID.
    return (atom.foldedFrom?.length ? atom.foldedFrom : [atom]).some((part) => {
      const saved = part.launchPrompt;
      return (
        part.pendingId === marker.pendingId &&
        !!saved &&
        humanInput(saved) &&
        saved.source?.contactId === prompt.source?.contactId &&
        saved.taskBarrierTaskId === prompt.taskBarrierTaskId &&
        saved._inheritedTaskBarrierTaskId === prompt._inheritedTaskBarrierTaskId
      );
    });
  });
}

// Keep the check and claim on the same execution, even if retention
// runs while the dispatcher or generator awaits preparation.
const availableContact = `restart_epoch = ? AND session_key = ? AND json_extract(metadata_json, ?) IS NULL
  AND (json_extract(metadata_json, '$.automationChildRunId') IS NULL OR EXISTS (
    SELECT 1 FROM automation_child_runs r
    WHERE r.child_session_key = daemon_restart_session_snapshots.session_key
    AND r.id = json_extract(daemon_restart_session_snapshots.metadata_json, '$.automationChildRunId')
  ))`;

export function restartContactConsumed(message: Pick<RuntimeUserMessage, typeof restartContact>, key: string): boolean {
  const marker = message[restartContact];
  if (!marker) return false;
  if (marker.key !== key) return true;
  // A provider retry of the very same atom retains its own delivery identity.
  if (marker.handedOff) return false;
  return !getDb()
    .query(`SELECT 1 FROM daemon_restart_session_snapshots
    WHERE ${availableContact}`)
    .get(marker.epoch, key, marker.path);
}

// Only called after all yielding preparation and final vetoes, immediately
// before handing the cohort to the adapter. Commit the entire cohort or none.
export function commitRestartContacts(messages: RuntimeUserMessage[], key: string, transferNotes?: () => void) {
  const markers = messages.flatMap((message) => {
    const marker = message[restartContact];
    return marker && !marker.handedOff ? [marker] : [];
  });
  if (!markers.length) return transferNotes?.();
  const db = getDb();
  db.transaction(() => {
    const claim = db.query(`UPDATE daemon_restart_session_snapshots
      SET metadata_json = json_set(COALESCE(metadata_json, '{}'), ?, 1)
      WHERE ${availableContact}`);
    for (const marker of markers) {
      if (key !== marker.key || !claim.run(marker.path, marker.epoch, key, marker.path).changes)
        throw new Error("Restored contact no longer available for handoff");
    }
    // The note ledger uses the same database. Roll back both sides on a failed transfer.
    transferNotes?.();
  }).immediate();
  for (const marker of markers) marker.handedOff = true;
}

export function interruptedContactAtClose(key: string, epoch: string, id?: string) {
  const run = runAtKey(key);
  if (!run || run.status !== "closed" || run.surface === "headless" || (id !== undefined && id !== run.id))
    return false;
  const metadata = dbGetDaemonRestartSessionSnapshot(epoch, key)?.metadata;
  return metadata?.activeHumanTurn === true && metadata.automationChildRunId === run.id;
}

/**
 * A native task outcome names the automation execution that ran when the task started (B2 of #1500). The
 * check is on the origin's key, separately from the destination: the origin must still hold that very
 * execution (a pruned or replaced run fences the outcome), and an origin with no execution (`null`) must not
 * have gained one since. Returns the execution the destination expects (only when it is the origin itself),
 * `undefined` when the wake carries no origin, and `false` to refuse.
 */
function nativeTaskOriginRun(
  key: string,
  prompt: Partial<RuntimeLaunchPrompt> | undefined,
  run: Run | null,
): string | undefined | false {
  const wake = prompt?._backgroundTask;
  if (!wake || wake.originAutomationRunId === undefined) return undefined;
  const originKey = wake.originSessionKey ?? key;
  const originRun = originKey === key ? run : runAtKey(originKey);
  const origin = wake.originAutomationRunId;
  if (origin === null) return originRun ? false : undefined;
  if (typeof origin !== "string" || originRun?.id !== origin) return false;
  if (originKey !== key) return undefined;
  // The producer field and the origin are the same fact; two different executions prove neither.
  if (prompt?._automationChildRunId !== undefined && prompt._automationChildRunId !== origin) return false;
  return origin;
}

export function acceptsRunInput(key: string, prompt?: Partial<RuntimeLaunchPrompt>): boolean {
  const run = runAtKey(key);
  if (prompt?.[restartContact] && restartContactConsumed(prompt, key)) return false;
  const inherited = prompt?.[inheritedContact];
  if (
    inherited &&
    (!run ||
      inherited.key !== key ||
      inherited.runId !== run.id ||
      run.surface === "headless" ||
      inherited.taskId !== prompt?.taskBarrierTaskId ||
      inherited.taskId !== prompt?._inheritedTaskBarrierTaskId ||
      inherited.contactId !== prompt?.source?.contactId ||
      !humanInput(prompt) ||
      (inherited.pendingId && prompt?._workRetry && prompt._workRetry.pendingId !== inherited.pendingId))
  )
    return false;
  const jobId = prompt?._jobOutcome?.jobId;
  const nativeOrigin = nativeTaskOriginRun(key, prompt, run);
  if (nativeOrigin === false) return false;
  const expected =
    prompt?._automationChildRunId === undefined && typeof jobId === "string"
      ? dbJobExecutionId(jobId)
      : (prompt?._automationChildRunId ?? nativeOrigin);
  const restart = prompt?._daemonRestartResume;
  if (
    restart?.sessionKey &&
    restart.sessionKey !== key &&
    (run || runAtKey(restart.sessionKey) || missingHeadless(restart.sessionKey))
  )
    return false;
  if (expected !== undefined && run?.id !== expected) return false;
  if (!run) return !missingHeadless(key);
  if (run.status === "open") return true;
  if (
    run.surface !== "headless" &&
    restart?.sessionKey === key &&
    interruptedContactAtClose(key, restart.restartEpoch, run.id)
  )
    return true;
  if (expected !== undefined) return false;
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
