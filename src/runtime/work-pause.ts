import { configStore } from "../config-store.js";
import { ensureLocalInboxSchema, upsertLocalInboxItemInTransaction } from "../inbox/local-db.js";
import { isCurrentTaskDispatch } from "../tasks/dispatch-validity.js";
import { dbGetActiveAssignment } from "../tasks/task-db.js";
import { createHash, randomBytes } from "node:crypto";
import { restartLedgerDelivered } from "./start-admission-inbox.js";
import { isRestartHandoffTaken, wasRestartEpochConfirmed } from "./restart-handoff.js";
import { logger } from "../utils/logger.js";
import { isScheduledProviderCapacityRetry } from "./provider-capacity-retry.js";
import { RecoveryTargetChanged, isRetryableStartRefusal } from "./start-admission.js";
import {
  getDb,
  dbListWorkSessionTree,
  dbGetDaemonRestartSessionSnapshot,
  dbGetDaemonRestartPendingMessages,
  dbTryClaimRestartHeldInput,
} from "../router/router-db.js";
import { classifyTurnProvenance } from "./turn-provenance.js";
import type { RuntimeUserMessage } from "./host-session.js";
import { isBoundToSessionName, recoveryTarget, type RuntimeLaunchPrompt } from "./message-types.js";

type Pause = { surface?: string; id: string; root: string; owner: string; since: number; scope: "all" | "here" };
type Result = { id?: string; reply: string; stopped?: string[]; resumed?: boolean };

export function sessionKeyForWork(name: string): string {
  return (
    (getDb().query("SELECT session_key FROM sessions WHERE name=?").get(name) as { session_key: string } | null)
      ?.session_key ?? name
  );
}

function activePause(key: string): Pause | null {
  return getDb()
    .query(`SELECT p.* FROM work_pause_members m JOIN work_pauses p ON p.id=m.pause_id
    WHERE m.session_key=? AND p.ended IS NULL ORDER BY (m.session_key=p.root AND p.scope='all'),p.since LIMIT 1`)
    .get(key) as Pause | null;
}

export function isPendingWorkPaused(parent: string, createdAt: number): boolean {
  const pause = activePause(parent);
  return !!pause && (pause.scope === "here" || pause.root !== parent || createdAt <= pause.since);
}

export function isWorkPaused(key?: string | null): boolean {
  return !!key && !!activePause(key);
}

export function hasPausedWork(key: string): boolean {
  return (
    isWorkPaused(key) ||
    !!getDb()
      .query(`SELECT 1 FROM work_pause_assignments a
    JOIN work_pauses p ON p.id=a.pause_id WHERE a.executor_key=? AND p.ended IS NULL`)
      .get(key)
  );
}

// Only a raw control on a trusted inbound can become a command. Never parse a model-facing envelope.
export function workControl(text: string): { _workControl?: string } {
  const command = text.trim().toLowerCase();
  return /^!(?:pause(?: all)?|paused|resume [a-f0-9]{12})$/.test(command) ? { _workControl: command } : {};
}

// Commit the stop effect separately. A NAK before this point must retry the stop, not the transition.
export function completeWorkStop(receipt: string): void {
  getDb().query("UPDATE work_control_receipts SET result=json_remove(result,'$.stopped') WHERE receipt=?").run(receipt);
}

function describe(pause: Pause): Result {
  const scope =
    pause.scope === "all"
      ? "Automação desta conversa e frentes abertas pausadas. Novos pedidos aqui continuam livres."
      : "Trabalho desta sessão pausado.";
  return { id: pause.id, reply: `${scope} Para retomar, envie !resume ${pause.id}.` };
}

// Called only after checking the platform sender. Both transitions and the inbound receipt commit together.
// Overlapping pauses are independent. Releasing a parent never releases a child's earlier hold.
export function applyWorkControl(
  root: string,
  owner: string,
  receipt: string,
  command: string,
  now = Date.now(),
  surface = "",
): Result {
  const db = getDb();
  return db
    .transaction((): Result => {
      const old = db.query("SELECT result FROM work_control_receipts WHERE receipt=?").get(receipt) as {
        result: string;
      } | null;
      if (old) {
        const saved = JSON.parse(old.result) as Result;
        if (
          saved.stopped &&
          !db.query("SELECT 1 FROM work_pauses WHERE id=? AND root=? AND ended IS NULL").get(saved.id!, root)
        )
          delete saved.stopped;
        return saved;
      }
      const save = (result: Result) => {
        db.query("INSERT INTO work_control_receipts(receipt,result) VALUES(?,?)").run(
          receipt,
          JSON.stringify({ id: result.id, reply: result.reply, stopped: result.stopped }),
        );
        return result;
      };
      const here = db.query("SELECT * FROM work_pauses WHERE root=? AND ended IS NULL").get(root) as Pause | null;
      if (here && (here.surface !== surface || here.owner !== owner))
        return save({ reply: "Use a conversa e o responsável que iniciaram esta pausa." });
      if (command === "!paused")
        return save(
          here
            ? describe(here)
            : {
                reply: isWorkPaused(root)
                  ? "Pausa herdada. Consulte a conversa que iniciou a pausa."
                  : "Nenhuma pausa ativa aqui.",
              },
        );
      if (command.startsWith("!resume ")) {
        const id = command.slice(8);
        if (!here || here.id !== id || here.owner !== owner)
          return save({ reply: "Essa pausa não está ativa para você aqui." });
        const changed = db
          .query("UPDATE work_pauses SET ended=? WHERE id=? AND root=? AND owner=? AND ended IS NULL")
          .run(now, id, root, owner);
        if (!changed.changes) return save({ reply: "Pausa já encerrada." });
        const counts = db
          .query("SELECT count(*) AS n FROM work_pause_inputs WHERE pause_id=? AND state='recorded'")
          .get(id) as { n: number };
        return save({
          id,
          resumed: true,
          reply: `Pausa encerrada. ${counts.n} avisos ou execuções anteriores ficaram registrados, sem repetição. Pedidos pendentes seguem pela fila.`,
        });
      }
      if (command !== "!pause" && command !== "!pause all") throw new Error("Invalid work control");
      const scope = command === "!pause all" ? "all" : "here";
      if (here && (scope === "here" || here.scope === "all")) return save(describe(here));
      const id = here?.id ?? randomBytes(6).toString("hex");
      if (here) db.query("UPDATE work_pauses SET scope='all',since=? WHERE id=?").run(now, id);
      else
        db.query("INSERT INTO work_pauses(id,root,owner,since,scope,surface) VALUES(?,?,?,?,?,?)").run(
          id,
          root,
          owner,
          now,
          scope,
          surface,
        );
      const keys = scope === "here" ? [root] : dbListWorkSessionTree(root);
      const insert = db.query("INSERT OR IGNORE INTO work_pause_members(pause_id,session_key) VALUES(?,?)");
      for (const key of keys) insert.run(id, key);
      const stopped = new Set(keys);
      if (scope === "all") {
        db.query(`INSERT OR IGNORE INTO work_pause_assignments(assignment_id,pause_id,executor_key)
          SELECT e.assignment_id,m.pause_id,e.executor_key FROM work_task_edges e
          JOIN work_pause_members m ON m.session_key=e.parent_key WHERE m.pause_id=?`).run(id);
        const scoped = db.query("SELECT executor_key FROM work_pause_assignments WHERE pause_id=?").all(id) as {
          executor_key: string;
        }[];
        for (const row of scoped) stopped.add(row.executor_key);
      }
      return save({ ...describe({ id, root, owner, since: now, scope }), stopped: [...stopped] });
    })
    .immediate();
}

// Restart attempts retain the task barrier even when the original prompt is gone.
// Match the frozen executor and task, never every task on this worker.
function taskPause(key: string, taskId: string): Pause | null {
  const db = getDb();
  if (!db.query("SELECT 1 FROM work_pause_assignments WHERE executor_key=? LIMIT 1").get(key)) return null;
  return db
    .query(`SELECT p.* FROM work_pause_assignments w
    JOIN work_pauses p ON p.id=w.pause_id JOIN task_assignments a ON a.id=w.assignment_id
    WHERE w.executor_key=? AND a.task_id=? AND p.ended IS NULL LIMIT 1`)
    .get(key, taskId) as Pause | null;
}

export function isRestartWorkPaused(key: string, taskId: string | null): boolean {
  return isWorkPaused(key) || (!!taskId && !!taskPause(key, taskId));
}

export function blockingPause(key: string, prompt: RuntimeLaunchPrompt): Pause | null {
  const assignment =
    prompt._taskAssignmentId ??
    prompt._taskAssigneeInput?.assignmentId ??
    (prompt._taskRuntime ? prompt._taskReportAssignmentId : undefined);
  if (assignment) {
    const scope = getDb()
      .query(`SELECT p.* FROM work_pause_assignments a JOIN work_pauses p ON p.id=a.pause_id
      WHERE a.assignment_id=? AND p.ended IS NULL LIMIT 1`)
      .get(assignment) as Pause | null;
    if (scope) return scope;
  } else if (prompt.taskBarrierTaskId) {
    const scope = taskPause(key, prompt.taskBarrierTaskId);
    if (scope) return scope;
  }
  const origin = prompt._turnOrigin;
  const source =
    (origin?.producer === "session-relay" ? origin.session?.key : undefined) ??
    prompt._slackThreadLifecycle?.childSessionKey ??
    (prompt._taskRuntime ? prompt._taskReportSourceSessionKey : undefined) ??
    prompt._observationNotice?.sourceSessionKey ??
    prompt._observation?.sourceSessionKey;
  if (source && source !== key) {
    const from = activePause(source);
    if (
      from &&
      !(
        from.scope === "all" &&
        source === from.root &&
        origin?.producer === "session-relay" &&
        (origin.action === "send" || origin.action === "execute" || origin.action === "ask")
      )
    )
      return from;
  }
  const pause = activePause(key);
  if (!pause) return null;
  if (
    pause.scope === "all" &&
    pause.root === key &&
    source &&
    source !== key &&
    !isWorkPaused(source) &&
    getDb().query("SELECT 1 FROM sessions WHERE session_key=? AND created_at>?").get(source, pause.since)
  )
    return null;
  // Only fresh direct human requests on the orchestrator are outside a snapshot of its previous work.
  if (
    pause.scope === "all" &&
    pause.root === key &&
    prompt.context &&
    prompt.context.timestamp > pause.since &&
    !prompt._decisionDeliveryId &&
    !prompt._taskAssignmentId &&
    !prompt._taskAssigneeInput &&
    !prompt._turnOrigin &&
    !prompt._slackThreadLifecycle &&
    classifyTurnProvenance({ prompt }).origin === "human"
  )
    return null;
  return pause;
}

export function workInputRecorded(receipt: string): boolean {
  return !!getDb().query("SELECT 1 FROM work_pause_inputs WHERE receipt=?").get(receipt);
}

// Only an independently admitted assignment has a normal revalidation route.
// Preserve the frozen task bytes. No fields from the old runtime can become
// authority, an approval target, or part of the next agent's prompt.
function admittedSuccessor(key: string, prompt: RuntimeLaunchPrompt): RuntimeLaunchPrompt | undefined {
  if (!prompt._taskAssignmentId || !prompt.taskBarrierTaskId || prompt.source || prompt._decisionDeliveryId) return;
  if (!prompt._agentId || configStore.getConfig().agents[prompt._agentId]?.id !== prompt._agentId) return;
  const assignment = dbGetActiveAssignment(prompt.taskBarrierTaskId);
  if (
    assignment?.id !== prompt._taskAssignmentId ||
    assignment.executionStatus !== "admitted" ||
    !isCurrentTaskDispatch(key, prompt)
  )
    return;
  const row = getDb().query("SELECT dispatch_payload_json FROM task_assignments WHERE id=?").get(assignment.id) as {
    dispatch_payload_json: string | null;
  } | null;
  if (!row?.dispatch_payload_json) return;
  const frozen = JSON.parse(row.dispatch_payload_json) as RuntimeLaunchPrompt;
  if (
    frozen.prompt !== prompt.prompt ||
    frozen._agentId !== prompt._agentId ||
    frozen._taskSessionKey !== key ||
    frozen._taskAssignmentId !== assignment.id ||
    frozen.taskBarrierTaskId !== prompt.taskBarrierTaskId ||
    JSON.stringify(frozen._thread) !== JSON.stringify(prompt._thread)
  )
    return;
  return frozen;
}

type ReassignedInput = { originalAgentId: string; pendingId: string; request: string; reason: "agent_changed" };
const REASSIGNED_TASK = "reassigned-task:";

function notifyReassigned(receipt: string, owner: string): void {
  const id = createHash("sha256").update(receipt).digest("hex");
  upsertLocalInboxItemInTransaction({
    sourceDomain: "system",
    sourceType: "runtime_agent_changed",
    sourceId: id,
    dedupeKey: "runtime-agent-changed:" + id,
    title: "Pedido retido após troca de agente",
    summary:
      "A autorização anterior não vale para o novo agente. Confira o destino e solicite um novo envio autorizado.",
    assignedToAgentId: owner,
    status: "open",
    priority: "high",
    actorType: "system",
    metadata: { reason: "agent_changed" },
  });
}

/** The receipt, original owner and content stay local. Only a separately
 * admitted task can enter the existing conditional release queue. */
export function recordReassignedInputs(
  key: string,
  createdAt: number,
  originalAgentId: string,
  successors: readonly RuntimeUserMessage[],
): number {
  if (!successors.length) return 0;
  ensureLocalInboxSchema();
  const db = getDb();
  return db
    .transaction(() => {
      const insert = db.query(`INSERT INTO work_pause_inputs
      (receipt, session_key, session_created_at, payload, state, admitted)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(receipt) DO NOTHING`);
      let count = 0;
      for (const carrier of successors) {
        if (reassignedInputAttempted(carrier)) continue;
        for (const atom of carrier.foldedFrom?.length ? carrier.foldedFrom : [carrier]) {
          const { pendingId, launchPrompt: prompt } = atom;
          const target = prompt?.[recoveryTarget];
          if (!pendingId || !prompt || reassignedInputAttempted(atom)) continue;
          if (target && (target.sessionKey !== key || target.createdAt !== createdAt)) continue;
          const hint = prompt._sessionSurfaceHintText;
          const request =
            hint && prompt.prompt.startsWith(hint + "\n") ? prompt.prompt.slice(hint.length + 1) : prompt.prompt;
          const record: ReassignedInput = { reason: "agent_changed", originalAgentId, pendingId, request };
          const task = prompt._agentId !== originalAgentId && target && admittedSuccessor(key, prompt);
          const receipt = prompt._taskAssignmentId
            ? REASSIGNED_TASK + JSON.stringify([key, createdAt, prompt._taskAssignmentId])
            : (prompt._workReceipt ?? "reassigned:" + JSON.stringify([key, createdAt, pendingId]));
          const payload = task ? { ...task, reassignment: record } : record;
          if (
            !insert.run(receipt, key, createdAt, JSON.stringify(payload), task ? "waiting" : "recorded", task ? 1 : 0)
              .changes
          )
            continue;
          if (!task) notifyReassigned(receipt, originalAgentId);
          count++;
        }
      }
      return count;
    })
    .immediate();
}

export function reassignedInputAttempted(atom: RuntimeUserMessage): boolean {
  return (
    stashedAttempted(atom) ||
    !!atom.replay ||
    !!atom.yieldedRequest ||
    !!atom.restartReceipt?.attempted ||
    !!atom.restartReceipt?.committed
  );
}

// Keep the exact envelope locally, including its original authority. Never replay a notification as an instruction,
// a restart prompt as new work, or an action already handed to a provider.
export function holdPausedInput(
  key: string,
  prompt: RuntimeLaunchPrompt,
  opts: { receipt?: string; attempted?: boolean; admitted?: boolean } = {},
): boolean {
  const target = prompt[recoveryTarget];
  if (target && key !== target.sessionKey) throw new RecoveryTargetChanged();
  const pause = blockingPause(key, prompt);
  if (!pause) return false;
  const wake = prompt._daemonRestartResume;
  if (wake && !wake.noticeOnly && wake.sessionKey === key) {
    // The publisher may already have marked the wake delivered before the
    // owner paused. Transfer the actual inputs before acknowledging the wake.
    try {
      transferPausedRestartInputs(wake.restartEpoch, key);
    } catch (cause) {
      throw new PendingRestartTransfer(wake.restartEpoch, key, cause);
    }
  }
  storeInput(key, prompt, pause.id, opts);
  return true;
}

// Publication is already marked in SQLite. The transport can expire before
// space is available, so retain the transfer itself, never a new instruction.
export class PendingRestartTransfer extends Error {
  constructor(
    readonly epoch: string,
    readonly key: string,
    cause: unknown,
  ) {
    super("Paused restart transfer awaiting storage", { cause });
  }
  retry(): void {
    transferPausedRestartInputs(this.epoch, this.key);
  }
}

// A blocked restart can reach a planned snapshot without a live host. Use
// the same per-input evidence there as in the in-memory pause transfer.
export function stashedAttempted(message: RuntimeUserMessage): boolean {
  return !!message.clientMessageId && !message.unhandedAfterFailure;
}

export function snapshotAttempted(atom: RuntimeUserMessage, current: boolean, handedOff: unknown): boolean {
  return current ? handedOff !== false : stashedAttempted(atom);
}

function transferPausedRestartInputs(epoch: string, key: string): void {
  const db = getDb();
  db.transaction(() => {
    const snapshot = dbGetDaemonRestartSessionSnapshot(epoch, key);
    if (!snapshot) return;
    const session = db
      .query("SELECT coalesce(name,session_key) AS name, created_at FROM sessions WHERE session_key=?")
      .get(key) as { name: string; created_at: number } | null;
    if (!session) return;
    const current = snapshot.metadata?.currentTurnPendingIds;
    const active = new Set(Array.isArray(current) ? current : []);
    for (const raw of dbGetDaemonRestartPendingMessages(epoch, key)) {
      const atom = raw as RuntimeUserMessage;
      const id = atom?.pendingId;
      if (
        !id ||
        !atom.launchPrompt ||
        atom.restartTarget?.sessionKey !== key ||
        atom.restartTarget.createdAt !== session.created_at ||
        (snapshot.sessionName !== session.name && isBoundToSessionName(atom.launchPrompt))
      )
        continue;
      // Ordinary inputs have no credential deadline. The publication is
      // already durable, so transfer their ownership before the wake ACK.
      // Bootstrap inputs have their own admission and validation protocol.
      if (atom.credentialDeadline === undefined && !atom.restartReceipt) {
        if (atom.bootstrapInput || atom.retainedSupplement) continue;
        transferOrdinaryRestart(
          key,
          epoch,
          atom,
          snapshotAttempted(atom, active.has(id), snapshot.metadata?.currentTurnHandedOff),
          atom.restartTarget.createdAt,
          snapshot.sessionName !== session.name,
        );
        continue;
      }
      // The generator and pause must compete for the same uncommitted
      // receipt even if another shutdown saved this copy in a later epoch.
      if (!atom.restartReceipt || atom.restartReceipt.committed) atom.restartReceipt = { epoch, key, id };
      transferAtom(
        key,
        atom,
        snapshotAttempted(atom, active.has(atom.pendingId), snapshot.metadata?.currentTurnHandedOff),
        "all",
        undefined,
        atom.restartTarget.createdAt,
      );
    }
  }).immediate();
}

// Call under the same write transaction as storeInput. Transferring
// ownership is not a provider event. A folded body can include inputs
// already consumed by another copy, so keep only the original owed parts.
function transferOrdinaryRestart(
  key: string,
  publishedEpoch: string | undefined,
  carrier: RuntimeUserMessage,
  attempted: boolean,
  createdAt?: number,
  renamed = false,
): void {
  for (const part of carrier.foldedFrom?.length ? carrier.foldedFrom : [carrier]) {
    const id = part.pendingId;
    const prompt = part.launchPrompt;
    const target = prompt?.[recoveryTarget] ?? part.restartTarget;
    if (
      !id ||
      !prompt ||
      part.bootstrapInput ||
      part.retainedSupplement ||
      (target && (target.sessionKey !== key || (createdAt !== undefined && target.createdAt !== createdAt))) ||
      (renamed && isBoundToSessionName(prompt))
    )
      continue;
    // A new snapshot republishes all parts under one epoch. In a live
    // fold the restored parts keep their own epochs and fresh ones have none.
    const epoch = publishedEpoch ?? part.restartEpoch;
    if (epoch) {
      if (
        isRestartHandoffTaken(key, id, { restartEpoch: epoch, replay: false, attempt: part.restartAttempt }) ||
        wasRestartEpochConfirmed(key, id, epoch) ||
        restartLedgerDelivered({ sessionKey: key, restartEpoch: epoch, pendingId: id })
      )
        continue;
      if (!dbTryClaimRestartHeldInput({ epoch, key, id })) continue;
    }
    storeTransferredAtom(
      key,
      part,
      attempted || !!carrier.replay || !!carrier.yieldedRequest || (part !== carrier && stashedAttempted(part)),
      blockingPause(key, prompt)?.id ?? null,
      undefined,
      target?.createdAt ?? createdAt,
    );
  }
}

// An unblocked successor recovered from an otherwise paused snapshot has no pause id.
// Its original envelope must pass the ordinary dispatch and assignment checks.
function storeInput(
  key: string,
  prompt: RuntimeLaunchPrompt,
  pauseId: string | null,
  opts: { receipt?: string; attempted?: boolean; admitted?: boolean; originalCreatedAt?: number },
): void {
  const origin = prompt._turnOrigin;
  const notice =
    prompt._daemonRestartResume ||
    prompt._resumeStashedMessages ||
    prompt._trigger ||
    prompt._cron ||
    prompt._heartbeat ||
    prompt._sessionFollowup ||
    prompt._observation ||
    prompt._observationNotice ||
    prompt._jobOutcome ||
    prompt._mcpCall ||
    prompt._taskAssigneeInput?.kind === "checkpoint" ||
    prompt._taskRuntime ||
    prompt._backgroundTask ||
    (prompt._slackThreadLifecycle &&
      origin?.action !== "session.bootstrap" &&
      !(
        prompt._slackThreadLifecycle.eventType === "thread.message" &&
        origin?.producer === "session-relay" &&
        origin.action === "execute"
      )) ||
    (origin?.producer === "session-relay" && ["answer", "inform"].includes(origin.action)) ||
    (origin?.producer === "channel" && origin.action === "session.return");
  // The original receipt remains durable for redelivery. A later fresh hold after release gets its own row.
  const payload = JSON.stringify({ ...prompt, _workReceipt: undefined });
  const receipt =
    prompt._workReceipt ??
    (opts.receipt && opts.receipt.startsWith("runtime-start:") ? opts.receipt : undefined) ??
    createHash("sha256")
      .update(JSON.stringify([pauseId, key, opts.receipt, payload]))
      .digest("hex");
  getDb()
    .query(`INSERT OR IGNORE INTO work_pause_inputs(receipt,pause_id,session_key,payload,state,admitted,session_created_at)
    VALUES(?,?,?,?,?,?,coalesce(?,(SELECT created_at FROM sessions WHERE session_key=?)))`)
    .run(
      receipt,
      pauseId,
      key,
      payload,
      opts.attempted || (pauseId !== null && notice) ? "recorded" : "waiting",
      opts.admitted ? 1 : 0,
      prompt[recoveryTarget]?.createdAt ?? opts.originalCreatedAt ?? null,
      key,
    );
}

function hasOrdinaryRestartInput(atom: RuntimeUserMessage): boolean {
  return (
    !atom.restartReceipt &&
    !atom.bootstrapInput &&
    !!atom.launchPrompt &&
    !!atom.pendingId &&
    (!!atom.restartEpoch || !!atom.foldedFrom?.some((part) => part.restartEpoch))
  );
}

export function holdPausedAtom(key: string, atom: RuntimeUserMessage, attempted = false): boolean {
  if (!hasOrdinaryRestartInput(atom) && (!atom.restartReceipt || atom.restartReceipt.committed))
    return transferAtom(key, atom, attempted, "blocked");
  if (!blockingPause(key, atom.launchPrompt ?? { prompt: atom.message.content })) return false;
  return getDb()
    .transaction(() => transferAtom(key, atom, attempted, "blocked"))
    .immediate();
}

function transferAtom(
  key: string,
  atom: RuntimeUserMessage,
  attempted: boolean,
  mode: "blocked" | "all",
  fallback?: string,
  originalCreatedAt?: number,
): boolean {
  const prompt = atom.launchPrompt ?? { prompt: atom.message.content };
  const pause = blockingPause(key, prompt);
  if (!pause && mode === "blocked") return false;
  // The in-memory envelope may have refreshed notes. Payload equality is
  // insufficient to identify it. All three callers own a write transaction.
  const receipt = atom.restartReceipt;
  if (receipt && !receipt.committed) {
    if (receipt.key !== key || receipt.id !== atom.pendingId) throw new RecoveryTargetChanged();
    if (!dbTryClaimRestartHeldInput(receipt)) return true;
    // A client id can be allocated before provider handoff. Until a new
    // handoff commits this receipt, the saved attempt classification wins.
    attempted = receipt.attempted ?? attempted;
  }
  if (hasOrdinaryRestartInput(atom)) {
    transferOrdinaryRestart(
      key,
      undefined,
      atom,
      attempted,
      prompt[recoveryTarget]?.createdAt ?? atom.restartTarget?.createdAt ?? originalCreatedAt,
    );
    return true;
  }
  storeTransferredAtom(key, atom, attempted, pause?.id ?? null, fallback, originalCreatedAt);
  return true;
}

function storeTransferredAtom(
  key: string,
  atom: RuntimeUserMessage,
  attempted: boolean,
  pauseId: string | null,
  fallback?: string,
  originalCreatedAt?: number,
): void {
  const prompt = atom.launchPrompt ?? { prompt: atom.message.content };
  // A retry schedule represents the next logical attempt. The previous client id
  // only groups its inputs and is replaced by the generator at provider handoff.
  const retry =
    atom.pendingId &&
    !atom.replay &&
    !atom.yieldedRequest &&
    isScheduledProviderCapacityRetry(atom.providerCapacityRetry)
      ? { pendingId: atom.pendingId, clientMessageId: atom.clientMessageId, state: atom.providerCapacityRetry }
      : undefined;
  storeInput(key, retry ? { ...prompt, _workRetry: retry } : prompt, pauseId, {
    admitted: true,
    attempted: !retry && (attempted || !!atom.replay || !!atom.yieldedRequest),
    receipt: atom.pendingId ?? fallback,
    originalCreatedAt,
  });
}

// Transfer before releasing the slot. No later user prompt is needed to pick up
// exempt successors, and a failed write leaves the in-memory queue intact.
export function scheduleWorkSuccessors(
  key: string,
  messages: RuntimeUserMessage[],
  handedOff = new Set<string>(),
  originalCreatedAt?: number,
): void {
  if (!messages.length) return;
  getDb()
    .transaction(() => {
      for (const atom of messages)
        transferAtom(key, atom, !!atom.pendingId && handedOff.has(atom.pendingId), "all", undefined, originalCreatedAt);
    })
    .immediate();
}

export function reconcilePausedSnapshot(
  epoch: string,
  key: string,
  loadMessages: () => unknown[],
  current: unknown,
  handedOff: unknown,
): boolean {
  const db = getDb();
  if (db.query("SELECT 1 FROM work_pause_snapshots WHERE restart_epoch=? AND session_key=?").get(epoch, key))
    return true;
  if (!hasPausedWork(key)) return false;
  const active = new Set(Array.isArray(current) ? current : []);
  let foreign = 0;
  const reconciled = db
    .transaction(() => {
      if (
        !db.query("INSERT OR IGNORE INTO work_pause_snapshots(restart_epoch,session_key) VALUES(?,?)").run(epoch, key)
          .changes
      )
        return true;
      for (const [index, raw] of loadMessages().entries()) {
        const atom = raw as RuntimeUserMessage;
        if (atom?.type !== "user" || atom.message?.role !== "user" || typeof atom.message.content !== "string")
          throw new Error("Invalid pending restart message");
        // JSON omits the host-only target symbol. A replacement session must
        // never inherit a prepared input when the pause is reconciled at boot.
        if (atom.restartTarget && atom.restartTarget.sessionKey !== key) {
          foreign++;
          continue;
        }
        transferAtom(
          key,
          atom,
          snapshotAttempted(atom, active.has(atom.pendingId), handedOff),
          "all",
          JSON.stringify([epoch, index]),
          atom.restartTarget?.createdAt,
        );
      }
      return true;
    })
    .immediate();
  if (foreign) logger.warn("Skipped foreign inputs in paused restart snapshot", { count: foreign });
  return reconciled;
}

type HeldInput = {
  session_created_at: number;
  receipt: string;
  session_key: string;
  name: string;
  payload: string;
  admitted: number;
};
export async function drainReleasedWork(
  run: (name: string, prompt: RuntimeLaunchPrompt, admitted: boolean, key: string, createdAt: number) => Promise<void>,
  lane?: {
    inLane(name: string, work: () => Promise<void>): Promise<void>;
    busy(name: string): boolean;
    beforeNext(): Promise<void>;
    canClaim(name: string): boolean;
    cursor?: { position: number; id: number };
  },
): Promise<void> {
  const db = getDb();
  // Rank narrow rows before loading payloads. A single busy session cannot fill
  // the first page before another session gets its first turn.
  const ranked = db.query(`WITH ranked AS (
    SELECT i.rowid AS id,coalesce(s.name,s.session_key) AS name,row_number() OVER (PARTITION BY i.session_key ORDER BY i.rowid) AS position
    FROM work_pause_inputs i LEFT JOIN work_pauses p ON p.id=i.pause_id
    JOIN sessions s ON s.session_key=i.session_key AND s.created_at=i.session_created_at
    WHERE (i.pause_id IS NULL OR p.ended IS NOT NULL) AND i.state='waiting'
  ) SELECT id,name,position FROM ranked ORDER BY position,id`);
  const load = db.query(
    "SELECT receipt,session_key,session_created_at,payload,admitted FROM work_pause_inputs WHERE rowid=?",
  );
  const selected: { row: HeldInput; prompt: RuntimeLaunchPrompt }[] = [];
  // Finish the read before scheduling any writes. Stream past paused inputs
  // without sorting the same backlog again for each page.
  // A full page of repeat refusals must not hide the next eligible turn forever.
  // This cursor is only a scheduling hint. Ownership always comes from SQLite.
  const cursor = lane?.cursor;
  let last = { position: 0, id: 0 };
  for (const { id, name, position } of ranked.iterate() as Iterable<{ id: number; name: string; position: number }>) {
    if (cursor && (position < cursor.position || (position === cursor.position && id <= cursor.id))) continue;
    if (lane?.busy(name)) continue;
    const row = { ...(load.get(id) as Omit<HeldInput, "name">), name };
    const prompt = JSON.parse(row.payload) as RuntimeLaunchPrompt;
    if (blockingPause(row.session_key, prompt)) continue;
    selected.push({ row, prompt });
    last = { position, id };
    if (selected.length === 100) break;
  }
  if (cursor && !selected.length && cursor.position) {
    Object.assign(cursor, { position: 0, id: 0 });
    return drainReleasedWork(run, lane);
  }
  let refusals = 0;
  let stopped = false;
  const lostClaim = new Error("Released work lost ownership during claim");
  const batches = new Map<string, (() => Promise<void>)[]>();
  for (const { row, prompt } of selected) {
    delete prompt._modelBrokerTurnId;
    const name = row.name ?? row.session_key;
    const dispatch = async () => {
      if (stopped) return;
      // A queued callback does not own this input. Recheck the host and the
      // exact session generation after the wait, before taking the receipt.
      const claim = db.transaction(() => {
        // Acquiring the writer lock itself can outlast the boot.
        if (lane && !lane.canClaim(name)) {
          stopped = true;
          return false;
        }
        if (sessionKeyForWork(name) !== row.session_key || blockingPause(row.session_key, prompt)) return false;
        const changed =
          db
            .query(`UPDATE work_pause_inputs SET state='claimed'
            WHERE receipt=? AND state='waiting' AND session_key=? AND EXISTS (
              SELECT 1 FROM sessions s WHERE s.session_key=work_pause_inputs.session_key
              AND s.created_at=work_pause_inputs.session_created_at AND coalesce(s.name,s.session_key)=?
            )`)
            .run(row.receipt, row.session_key, name).changes === 1;
        if (changed && row.receipt.startsWith(REASSIGNED_TASK)) {
          // Revalidate under the same write lock as the claim. The ordinary
          // resume_admitted path rechecks again and uses the frozen envelope.
          const stored = prompt as RuntimeLaunchPrompt & { reassignment: ReassignedInput };
          const record = stored.reassignment;
          if (!admittedSuccessor(row.session_key, prompt)) {
            db.query("UPDATE work_pause_inputs SET state='recorded',admitted=0,payload=? WHERE receipt=?").run(
              JSON.stringify(record),
              row.receipt,
            );
            notifyReassigned(row.receipt, record.originalAgentId);
            return false;
          }
        }
        // A stalled write can cross expiry. Throwing rolls the reservation
        // back before the next owner can observe a claimed receipt.
        if (changed && lane && !lane.canClaim(name)) throw lostClaim;
        return changed;
      });
      try {
        if (!claim.immediate()) return;
      } catch (error) {
        if (error !== lostClaim) throw error;
        stopped = true;
        return;
      }
      // A crash or uncertain handoff stays claimed for inspection, never a blind retry.
      try {
        if (row.receipt.startsWith(REASSIGNED_TASK)) {
          delete (prompt as RuntimeLaunchPrompt & { reassignment?: ReassignedInput }).reassignment;
        }
        await run(name, prompt, !!row.admitted, row.session_key, row.session_created_at);
      } catch (error) {
        if (!isRetryableStartRefusal(error)) throw error;
        refusals++;
        db.query("UPDATE work_pause_inputs SET state='waiting' WHERE receipt=? AND state='claimed'").run(row.receipt);
        return;
      }
      db.query("UPDATE work_pause_inputs SET state='accepted' WHERE receipt=? AND state='claimed'").run(row.receipt);
    };
    if (!lane) await dispatch();
    else {
      const batch = batches.get(name) ?? [];
      batch.push(dispatch);
      batches.set(name, batch);
    }
  }
  if (!lane) return;
  // One reservation per session, including across overlapping resume passes.
  // The lane grants the first dispatch turn. Later inputs share the live budget.
  await Promise.all(
    Array.from(batches, ([name, batch]) =>
      lane.inLane(name, async () => {
        for (const [index, dispatch] of batch.entries()) {
          if (stopped) return;
          if (index) await lane.beforeNext();
          await dispatch();
        }
      }),
    ),
  );
  if (cursor && selected.length === 100 && refusals === selected.length) Object.assign(cursor, last);
  else if (cursor && selected.length) Object.assign(cursor, { position: 0, id: 0 });
}
