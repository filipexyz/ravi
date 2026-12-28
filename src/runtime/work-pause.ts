import { createHash, randomBytes, randomUUID } from "node:crypto";
import { configStore } from "../config-store.js";
import { ensureLocalInboxSchema, upsertLocalInboxItemInTransaction } from "../inbox/local-db.js";
import { getSession } from "../router/sessions.js";
import { savePendingRetention, recoverPendingRetention } from "./restart-transfer-store.js";
import { restartLedgerDelivered } from "./start-admission-inbox.js";
import { isRestartHandoffTaken, wasRestartEpochConfirmed } from "./restart-handoff.js";
import { logger } from "../utils/logger.js";
import { isScheduledProviderCapacityRetry } from "./provider-capacity-retry.js";
import { RecoveryTargetChanged, isRetryableStartRefusal } from "./start-admission.js";
import {
  getDb,
  type DaemonRestartSessionSnapshotRecord,
  dbListWorkSessionTree,
  dbGetDaemonRestartSessionSnapshot,
  dbGetDaemonRestartPendingMessages,
  dbTryClaimRestartHeldInput,
} from "../router/router-db.js";
import { classifyTurnProvenance } from "./turn-provenance.js";
import { getUnexpiredSession } from "../router/sessions.js";
import { startAgentId } from "../threads/child-agent.js";
import { restartEpochsOwedBy, type RuntimeUserMessage } from "./host-session.js";
import { RETAINED_REQUEST_TTL_MS } from "./retained-request-expiry.js";
import {
  bindRestartContact,
  humanInput,
  restartContactMarker,
  restartRunAllowed,
  runAtKey,
} from "../automation/run-admission.js";
import {
  isBoundToSessionName,
  recoveryTarget,
  heldCommands,
  inheritedContact,
  type InheritedContact,
  restartContact,
  releasedInput,
  type ReleasedInput,
  type RuntimeLaunchPrompt,
} from "./message-types.js";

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

type ReassignedInput = {
  key: string;
  createdAt: number;
  receipt: string;
  originalAgentId: string;
  pendingId: string;
  request: string;
};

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

// The private record itself is terminal across snapshots. No provider acknowledgement
// is implied. A new generation or a new input of identical text has a different key.
function isRetainedInput(key: string, createdAt: number, id: string): boolean {
  return !!getDb()
    .query(`SELECT 1 FROM work_pause_inputs
    WHERE state='recorded' AND admitted=0
      AND session_key=? AND session_created_at=? AND retained_pending_id=?`)
    .get(key, createdAt, id);
}

// Undefined preserves the carrier, including its original identity in the live queue.
// When only a subset survives, the combined body cannot be sent or parsed back into parts.
export function remainingQueueParts(carrier: RuntimeUserMessage): RuntimeUserMessage[] | undefined {
  const parts = carrier.foldedFrom?.length ? carrier.foldedFrom : [carrier];
  const remaining = parts.filter((part) => {
    // A deferred cold start already has a generation, but no executor.
    // Its saved target identifies a terminal decision without granting a launch.
    const owner = part.queueOwner ?? carrier.queueOwner ?? part.restartTarget ?? carrier.restartTarget;
    return !owner || !part.pendingId || !isRetainedInput(owner.sessionKey, owner.createdAt, part.pendingId);
  });
  if (remaining.length === parts.length) return;
  return remaining.map((part) => restoreQueuePart(carrier, part));
}

// A snapshot stores the destination on its carrier. After the dispatcher
// validates it, only the carrier has the in-memory target needed by a new host.
export function restoreQueuePart(carrier: RuntimeUserMessage, part: RuntimeUserMessage): RuntimeUserMessage {
  const target = carrier.launchPrompt?.[recoveryTarget];
  return {
    ...part,
    queueOwner: part.queueOwner ?? carrier.queueOwner,
    restartEpoch: part.restartEpoch ?? carrier.restartEpoch,
    restartTarget: part.restartTarget ?? carrier.restartTarget,
    ...(target && part.launchPrompt && !part.launchPrompt[recoveryTarget]
      ? { launchPrompt: { ...part.launchPrompt, [recoveryTarget]: target } }
      : {}),
  };
}

// No launch envelope, executable state or permission survives reassignment.
// The notice and the private record commit together, including on recovery.
function commitRetainedInputs(inputs: ReassignedInput[]): number {
  ensureLocalInboxSchema();
  const db = getDb();
  return db
    .transaction(() => {
      const insert = db.query(`INSERT INTO work_pause_inputs
      (receipt,session_key,session_created_at,payload,retained_pending_id,state,admitted)
      VALUES (?,?,?,?,?,'recorded',0) ON CONFLICT(receipt) DO NOTHING`);
      let count = 0;
      for (const { receipt, key, createdAt, originalAgentId, pendingId, request } of inputs) {
        if (isRetainedInput(key, createdAt, pendingId)) continue;
        const payload = JSON.stringify({ reason: "agent_changed", originalAgentId, pendingId, request });
        // A pause release keeps its own receipt. Convert that very row, even
        // when the dispatcher has already accepted it for a later handoff.
        const converted = db
          .query(`UPDATE work_pause_inputs SET payload=?,retained_pending_id=?,state='recorded',admitted=0,
          pause_id=NULL,queue_binding=NULL,inherited_run_id=NULL WHERE receipt=? AND session_key=? AND session_created_at=?
          AND state IN ('waiting','claimed','accepted') AND json_extract(queue_binding,'$.pendingId')=?`)
          .run(payload, pendingId, receipt, key, createdAt, pendingId).changes;
        if (!converted && !insert.run(receipt, key, createdAt, payload, pendingId).changes) continue;
        notifyReassigned(receipt, originalAgentId);
        count++;
      }
      return count;
    })
    .immediate();
}

export function recoverReassignedInputs(): void {
  recoverPendingRetention((raw) => {
    const input = JSON.parse(raw) as ReassignedInput;
    if (
      !input ||
      typeof input.request !== "string" ||
      !Number.isSafeInteger(input.createdAt) ||
      ![input.receipt, input.key, input.originalAgentId, input.pendingId].every(
        (value) => typeof value === "string" && value.length > 0,
      )
    )
      throw new Error("Invalid retained input");
    commitRetainedInputs([input]);
  });
}

export function recordReassignedInputs(
  key: string,
  createdAt: number,
  originalAgentId: string,
  successors: readonly RuntimeUserMessage[],
  stopping = false,
): number {
  const inputs: ReassignedInput[] = [];
  for (const carrier of successors) {
    if (reassignedInputAttempted(carrier)) continue;
    for (const atom of carrier.foldedFrom?.length ? carrier.foldedFrom : [carrier]) {
      const { pendingId, launchPrompt: prompt } = atom;
      const target = prompt?.[recoveryTarget] ?? atom.restartTarget;
      if (!pendingId || !prompt || atom.recoveryNotice || reassignedInputAttempted(atom)) continue;
      if (target && (target.sessionKey !== key || target.createdAt !== createdAt)) continue;
      const hint = prompt._sessionSurfaceHintText;
      const request =
        hint && prompt.prompt.startsWith(hint + "\n") ? prompt.prompt.slice(hint.length + 1) : prompt.prompt;
      const receipt =
        atom.pauseReceipt ??
        prompt[releasedInput]?.receipt ??
        prompt._workReceipt ??
        "reassigned:" + JSON.stringify([key, createdAt, pendingId]);
      inputs.push({ key, createdAt, receipt, originalAgentId, pendingId, request });
    }
  }
  if (!inputs.length) return 0;
  try {
    return commitRetainedInputs(inputs);
  } catch (error) {
    // Live retirement leaves the original owner attached. During shutdown
    // the host closes even on error, so hand the same records to boot first.
    if (stopping) {
      try {
        for (const input of inputs) savePendingRetention(JSON.stringify(input));
      } catch (storageError) {
        throw new AggregateError([error, storageError], "No durable copy of reassigned work");
      }
    }
    throw error;
  }
}

type QueueOwner = NonNullable<RuntimeUserMessage["queueOwner"]>;

function matchesQueueOwner(owner: QueueOwner, agentId: string): boolean {
  const config = configStore.getConfig();
  const executor = config.agents[agentId] ?? config.agents[config.defaultAgent];
  return agentId === owner.agentId && executor?.id === owner.executorId;
}

// Stop a published or delayed wake before its old caller can become a new
// turn. The same epoch marker used for pause transfers fences duplicate wakes.
export function retainReassignedSnapshot(
  epoch: string,
  key: string,
  metadata: Record<string, unknown> | undefined,
): boolean {
  const owner = metadata?.queueOwner as QueueOwner | undefined;
  // Boot owns the whole snapshot once it has transferred it. A lost publication
  // receipt can leave an older wake in transit even for a queue saved before launch.
  const db = getDb();
  const transferred = db
    .query("SELECT 1 FROM work_pause_snapshots WHERE restart_epoch=? AND session_key=?")
    .get(epoch, key);
  if (transferred) return true;
  if (!owner) return false;
  if (owner.sessionKey !== key || !owner.agentId || !owner.executorId) return true;
  const current = getSession(key);
  if (!current || current.createdAt !== owner.createdAt) return true;
  if (matchesQueueOwner(owner, current.agentId)) return false;
  const ids = metadata?.currentTurnPendingIds;
  const active = new Set(Array.isArray(ids) ? ids : []);
  db.transaction(() => {
    const saved = dbGetDaemonRestartPendingMessages(epoch, key) as RuntimeUserMessage[];
    const unattempted = saved.flatMap((atom) => {
      if (!atom?.pendingId || !atom.launchPrompt) return [];
      if (!active.has(atom.pendingId)) return [atom];
      return metadata?.currentTurnHandedOff === false ? [{ ...atom, unhandedAfterFailure: true as const }] : [];
    });
    recordReassignedInputs(key, owner.createdAt, owner.agentId, unattempted);
    db.query("INSERT OR IGNORE INTO work_pause_snapshots(restart_epoch,session_key) VALUES(?,?)").run(epoch, key);
  }).immediate();
  return true;
}

export function retainChangedOwner(atom: RuntimeUserMessage, stopping = false): boolean {
  const owner = atom.queueOwner;
  if (!owner) return false;
  const current = getSession(owner.sessionKey);
  if (!current || current.createdAt !== owner.createdAt) return true;
  if (matchesQueueOwner(owner, current.agentId)) return false;
  recordReassignedInputs(owner.sessionKey, owner.createdAt, owner.agentId, [atom], stopping);
  return true;
}

// Check both at reservation and after asynchronous admission/preparation.
// The local pause reader and clones of host-owned snapshots restore this symbol and receipt.
export function retainReleasedInput(prompt?: RuntimeLaunchPrompt): boolean {
  const binding = prompt?.[releasedInput];
  if (!binding || !prompt) return false;
  const { owner, pendingId } = binding;
  if (isRetainedInput(owner.sessionKey, owner.createdAt, pendingId)) return true;
  const current = getSession(owner.sessionKey);
  if (!current || current.createdAt !== owner.createdAt) return true;
  if (matchesQueueOwner(owner, current.agentId)) return false;
  if (binding.recoveryNotice) {
    getDb()
      .query(`UPDATE work_pause_inputs SET state='recorded', admitted=0, queue_binding=NULL,inherited_run_id=NULL, pause_id=NULL, retained_pending_id=?, payload=?
      WHERE receipt=? AND session_key=? AND session_created_at=? AND state IN ('claimed','accepted')
      AND json_extract(queue_binding,'$.pendingId')=?`)
      .run(
        pendingId,
        JSON.stringify({ reason: "agent_changed", pendingId, recoveryNotice: true }),
        binding.receipt,
        owner.sessionKey,
        owner.createdAt,
        pendingId,
      );
    return true;
  }
  const hint = prompt._sessionSurfaceHintText;
  const request = hint && prompt.prompt.startsWith(hint + "\n") ? prompt.prompt.slice(hint.length + 1) : prompt.prompt;
  commitRetainedInputs([
    {
      key: owner.sessionKey,
      createdAt: owner.createdAt,
      originalAgentId: owner.agentId,
      pendingId,
      receipt: binding.receipt,
      request,
    },
  ]);
  return true;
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

export class RejectedRestartScope extends Error {}

// Match the publication, not just the session. Never "repair" an invalid
// exclusion list by dropping entries and expanding the eligible cohort.
export function restartTransferScope(prompt: RuntimeLaunchPrompt): string[] | null {
  const wake = prompt._daemonRestartResume;
  if (!wake || typeof wake.restartEpoch !== "string" || !wake.restartEpoch) return null;
  const owner = wake.destinationAgentId ?? wake.reservationOwner ?? prompt._agentId;
  const excluded = wake.excludePendingIds ?? [];
  if (!Array.isArray(excluded) || !excluded.every((id) => typeof id === "string" && id.length)) return null;
  if (owner === undefined) return excluded.length ? null : [];
  if (
    typeof owner !== "string" ||
    !owner ||
    (wake.reservationOwner !== undefined && wake.reservationOwner !== owner) ||
    (prompt._agentId !== undefined && prompt._agentId !== owner)
  )
    return null;
  return [owner, ...excluded];
}

// Keep the exact envelope locally, including its original authority. Never replay a notification as an instruction,
// a restart prompt as new work, or an action already handed to a provider.
export function holdPausedInput(
  key: string,
  prompt: RuntimeLaunchPrompt,
  opts: { receipt?: string; attempted?: boolean; admitted?: boolean } = {},
): boolean {
  if (retainReleasedInput(prompt)) return true;
  const target = prompt[recoveryTarget];
  if (target && key !== target.sessionKey) throw new RecoveryTargetChanged();
  const pause = blockingPause(key, prompt);
  if (!pause) return false;
  const wake = prompt._daemonRestartResume;
  if (wake && !wake.noticeOnly && wake.sessionKey === key) {
    // The publisher may already have marked the wake delivered before the
    // owner paused. Transfer the actual inputs before acknowledging the wake.
    const scope = restartTransferScope(prompt);
    if (!scope) throw new RejectedRestartScope("invalid_scope");
    // A wrong publication is distinct from reassignment of the original
    // owner. Only reject when both saved and current destinations agree.
    if (scope[0]) {
      const current = getUnexpiredSession(key);
      if (current && current.agentId !== scope[0]) {
        const snapshot = dbGetDaemonRestartSessionSnapshot(wake.restartEpoch, key);
        if (snapshot?.agentId === current.agentId && !snapshot.metadata?.queueOwner) {
          logger.warn("Paused restart rejected", { reason: "destination_mismatch" });
          throw new RejectedRestartScope("destination_mismatch");
        }
      }
    }
    // The live row can disappear before retry. Only the published identity
    // survives both a failed write and a snapshot that predates run IDs.
    const requiredRun = prompt._automationChildRunId;
    if (requiredRun !== undefined && (typeof requiredRun !== "string" || !requiredRun))
      throw new RejectedRestartScope("invalid_execution");
    let disposition: ReturnType<typeof transferPausedRestartInputs>;
    try {
      disposition = transferPausedRestartInputs(wake.restartEpoch, key, scope, requiredRun);
    } catch (cause) {
      throw new PendingRestartTransfer(wake.restartEpoch, key, cause, scope, requiredRun);
    }
    if (disposition === "retained") return true;
    if (disposition === "unverified") {
      logger.warn("Paused restart deferred", { reason: "unverified_target" });
      throw new PendingRestartTransfer(
        wake.restartEpoch,
        key,
        new Error("Unverified restart target"),
        scope,
        requiredRun,
      );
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
    readonly scope: string[],
    readonly requiredRun?: string,
  ) {
    super("Paused restart transfer awaiting storage", { cause });
  }
  retry(): void {
    const result = transferPausedRestartInputs(this.epoch, this.key, this.scope, this.requiredRun);
    if (result === "unverified") throw new Error("Paused restart transfer requires reconciliation");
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

// A refusal is a non-executable pointer into the original snapshot. It settles
// only this publication, never another destination or a different set of IDs.
function refusalReceipt(identity: string) {
  return "restart-refusal:" + createHash("sha256").update(identity).digest("hex");
}

export function restartTransferRefused(identity: string, requiredRun?: string): boolean {
  return !!getDb()
    .query(`SELECT 1 FROM work_pause_inputs WHERE receipt=? AND state='recorded'
      AND json_extract(payload,'$.restartTransfer')=?
      AND (? IS NULL OR json_extract(payload,'$.runId')=?)`)
    .get(refusalReceipt(identity), identity, requiredRun ?? null, requiredRun ?? null);
}

// Called under the same immediate transaction as the transfer. A missing
// snapshot or a wake naming a different owner is not proof of a lost target.
function reconcileRestartLoss(
  snapshot: DaemonRestartSessionSnapshotRecord,
  scope: string[],
): "retained" | "unverified" | undefined {
  const { restartEpoch: epoch, sessionKey: key, metadata } = snapshot;
  const [owner, ...excluded] = scope;
  const current = getSession(key);
  const recorded = metadata?.automationChildRunId;
  const run = runAtKey(key);
  const binding = metadata?.queueOwner as QueueOwner | undefined;
  // A contact captured after visible closure has no execution to lose.
  const lostRun = typeof recorded === "string" && !!recorded && run?.id !== recorded;
  if (
    binding &&
    (binding.sessionKey !== key || !Number.isFinite(binding.createdAt) || !binding.agentId || !binding.executorId)
  )
    return "unverified";
  let reason: string;
  if (!current) reason = "session_gone";
  else if (binding && binding.createdAt !== current.createdAt) reason = "session_replaced";
  else if (binding && !matchesQueueOwner(binding, current.agentId)) {
    // Preserve the existing live queue's retention and notice transaction.
    return undefined;
  } else if (lostRun) reason = "execution_gone";
  else if (run?.surface === "headless" && run.status === "closed" && recorded === run.id) reason = "producer_closed";
  else {
    // No queueOwner on a queued-only capture. The wake alone cannot prove
    // reassignment. Compare the saved agent and the generation on each atom.
    if (binding || !owner || snapshot.agentId !== owner) return undefined;
    const saved = dbGetDaemonRestartPendingMessages(epoch, key) as RuntimeUserMessage[];
    const eligible = saved.filter((atom) => !atom.pendingId || !excluded.includes(atom.pendingId));
    if (!eligible.length) return undefined;
    if (
      !eligible.every(
        (atom) =>
          atom.pendingId && atom.restartTarget?.sessionKey === key && Number.isFinite(atom.restartTarget.createdAt),
      )
    )
      return current.agentId === owner ? undefined : "unverified";
    if (eligible.every((atom) => atom.restartTarget?.createdAt !== current.createdAt)) reason = "session_replaced";
    else {
      if (current.agentId === owner) return undefined;
      if (!eligible.every((atom) => atom.restartTarget?.createdAt === current.createdAt)) return "unverified";
      const active = new Set(Array.isArray(metadata?.currentTurnPendingIds) ? metadata.currentTurnPendingIds : []);
      const unattempted = eligible.flatMap((atom) => {
        if ((run || recorded !== undefined || metadata?.humanContinuation === true) && !humanInput(atom.launchPrompt))
          return [];
        if (!active.has(atom.pendingId)) return [atom];
        return metadata?.currentTurnHandedOff === false ? [{ ...atom, unhandedAfterFailure: true as const }] : [];
      });
      recordReassignedInputs(key, current.createdAt, owner, unattempted);
      reason = "agent_changed";
    }
  }
  const identity = JSON.stringify([epoch, key, ...scope]);
  const payload = JSON.stringify({ restartTransfer: identity, reason, runId: recorded });
  const written = getDb()
    .query(`INSERT INTO work_pause_inputs(receipt,session_key,payload,state,admitted)
      VALUES(?,?,?,'recorded',0)`)
    .run(refusalReceipt(identity), key, payload);
  if (!written.changes) throw new Error("Restart refusal was not recorded");
  return "retained";
}

function transferPausedRestartInputs(
  epoch: string,
  key: string,
  scope: string[],
  requiredRun?: string,
): "retained" | "transferred" | "unverified" {
  const db = getDb();
  const result = db
    .transaction(() => {
      const [owner, ...excluded] = scope;
      if (restartTransferRefused(JSON.stringify([epoch, key, ...scope]), requiredRun)) return "retained" as const;
      // A claim on the same epoch and key cannot settle a different execution.
      const claimed = db
        .query("SELECT 1 FROM work_pause_snapshots WHERE restart_epoch=? AND session_key=?")
        .get(epoch, key);
      if (claimed && requiredRun === undefined) return "retained" as const;
      const snapshot = dbGetDaemonRestartSessionSnapshot(epoch, key);
      if (!snapshot || (requiredRun !== undefined && snapshot.metadata?.automationChildRunId !== requiredRun))
        return "unverified" as const;
      if (claimed) return "retained" as const;
      const disposition = reconcileRestartLoss(snapshot, scope);
      if (disposition) return disposition;
      if (retainReassignedSnapshot(epoch, key, snapshot.metadata)) return "retained" as const;
      if (!snapshot.pendingMessageCount) return "transferred" as const;
      const run = runAtKey(key);
      if (owner ? getUnexpiredSession(key)?.agentId !== owner : !!run) return "unverified" as const;
      const session = db
        .query("SELECT coalesce(name,session_key) AS name, created_at FROM sessions WHERE session_key=?")
        .get(key) as { name: string; created_at: number } | null;
      if (!session) return "unverified" as const;
      const recorded = snapshot.metadata?.automationChildRunId;
      const continuation = snapshot.metadata?.humanContinuation === true && recorded === undefined;
      const prunedContinuation = !run && continuation;
      const messages = dbGetDaemonRestartPendingMessages(epoch, key) as RuntimeUserMessage[];
      if (prunedContinuation) {
        // The run row cannot attest this conversation anymore. Verify the saved
        // destination and generation before taking ownership of the snapshot.
        if (
          !owner ||
          snapshot.agentId !== owner ||
          messages.length !== snapshot.pendingMessageCount ||
          !restartRunAllowed(key, snapshot.metadata)
        )
          return "unverified" as const;
        for (const atom of messages) {
          if (atom?.pendingId && excluded.includes(atom.pendingId)) continue;
          const target = atom?.restartTarget;
          if (
            !atom?.pendingId ||
            !atom.launchPrompt ||
            target?.sessionKey !== key ||
            target.createdAt !== session.created_at ||
            (atom.restoredFor && (atom.restoredFor.sessionKey !== key || atom.restoredFor.agentId !== owner)) ||
            (atom.queueOwner &&
              (atom.queueOwner.sessionKey !== key ||
                atom.queueOwner.createdAt !== session.created_at ||
                !matchesQueueOwner(atom.queueOwner, owner)))
          )
            return "unverified" as const;
        }
      } else if (run || recorded !== undefined) {
        if (
          !run ||
          (run.surface === "headless"
            ? run.status !== "open" || recorded !== run.id
            : !continuation && recorded !== run.id)
        )
          return "unverified" as const;
      }
      if (run || prunedContinuation) {
        // A boot pass may already own the snapshot. Roll back the marker together with the per-input claims.
        if (
          !db.query("INSERT OR IGNORE INTO work_pause_snapshots(restart_epoch,session_key) VALUES(?,?)").run(epoch, key)
            .changes
        )
          return "retained" as const;
      }
      const current = snapshot.metadata?.currentTurnPendingIds;
      const active = new Set(Array.isArray(current) ? current : []);
      for (const atom of messages) {
        const id = atom?.pendingId;
        if (
          !id ||
          excluded.includes(id) ||
          !atom.launchPrompt ||
          (prunedContinuation && !humanInput(atom.launchPrompt)) ||
          atom.restartTarget?.sessionKey !== key ||
          atom.restartTarget.createdAt !== session.created_at ||
          (snapshot.sessionName !== session.name && isBoundToSessionName(atom.launchPrompt))
        )
          continue;
        if (retainChangedOwner(atom)) continue;
        if (run?.surface === "headless") {
          // Keep the producer fence through release, including split cohorts.
          for (const part of [atom, ...(atom.foldedFrom ?? [])]) {
            if (part.launchPrompt) part.launchPrompt._automationChildRunId ??= run.id;
          }
        } else if ((run || prunedContinuation) && !atom.bootstrapInput?.dependency)
          bindRestartContact(atom, key, epoch);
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
            excluded,
            prunedContinuation,
          );
          continue;
        }
        // The generator and pause must compete for the same uncommitted
        // receipt even if another shutdown saved this copy in a later epoch.
        if (!atom.restartReceipt || atom.restartReceipt.committed) atom.restartReceipt = { epoch, key, id };
        // The wait was restored by this restart: it owes this restart's report as a restored input would, and keeps
        // the earlier restart it was already restored for (B25, B26.1, B26.3; COR-B1 of b3b94e5).
        const prior = atom.restoredRestartEpoch;
        if (prior && prior !== epoch)
          atom.earlierRestartEpochs = [...new Set([...(atom.earlierRestartEpochs ?? []), prior])];
        atom.restoredRestartEpoch = epoch;
        transferAtom(
          key,
          atom,
          snapshotAttempted(atom, active.has(atom.pendingId), snapshot.metadata?.currentTurnHandedOff),
          "all",
          undefined,
          atom.restartTarget.createdAt,
        );
      }
    })
    .immediate();
  return result ?? "transferred";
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
  excluded: string[] = [],
  contactsOnly = false,
): void {
  for (const part of carrier.foldedFrom?.length ? carrier.foldedFrom : [carrier]) {
    const id = part.pendingId;
    const prompt = part.launchPrompt;
    const target = prompt?.[recoveryTarget] ?? part.restartTarget;
    if (
      !id ||
      excluded.includes(id) ||
      !prompt ||
      (contactsOnly && !humanInput(prompt)) ||
      part.bootstrapInput ||
      part.retainedSupplement ||
      (target && (target.sessionKey !== key || (createdAt !== undefined && target.createdAt !== createdAt))) ||
      (renamed && isBoundToSessionName(prompt))
    )
      continue;
    // The validated carrier can be the only source of a generation after
    // serialization. Filter each ID before claiming the epoch for the pause.
    const generation = target?.createdAt ?? createdAt;
    if (generation !== undefined && isRetainedInput(key, generation, id)) continue;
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
    if (part !== carrier && publishedEpoch && (contactsOnly || runAtKey(key)))
      bindRestartContact(part, key, publishedEpoch);
    storeTransferredAtom(
      key,
      part.queueOwner || !carrier.queueOwner ? part : { ...part, queueOwner: carrier.queueOwner },
      attempted || !!carrier.replay || !!carrier.yieldedRequest || (part !== carrier && stashedAttempted(part)),
      blockingPause(key, prompt)?.id ?? null,
      undefined,
      generation,
      // The part owes the restart that published it, besides any it already owed (N8 of 52cfd84).
      epoch ? [epoch] : [],
    );
  }
}

// An unblocked successor recovered from an otherwise paused snapshot has no pause id.
// Its original envelope must pass the ordinary dispatch and assignment checks.
function storeInput(
  key: string,
  prompt: RuntimeLaunchPrompt,
  pauseId: string | null,
  opts: {
    receipt?: string;
    attempted?: boolean;
    admitted?: boolean;
    originalCreatedAt?: number;
    binding?: Omit<ReleasedInput, "receipt">;
    pauseReceipt?: string;
    original?: NonNullable<RuntimeLaunchPrompt["_workOriginal"]>;
  },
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
  const binding = opts.binding ?? prompt[releasedInput];
  const previous = opts.pauseReceipt ?? prompt[releasedInput]?.receipt;
  // The agent the input was accepted for and its first queue time travel with it, across repeated pauses (B24, B25).
  const original = {
    // The agent the start runs as is the one it was accepted for: a thread child's chosen agent, else the one the
    // prompt names, else the session's (COR-N1 of b3b94e5; SEG-N1 of 52cfd84).
    agentId:
      binding?.owner.agentId ??
      prompt._workOriginal?.agentId ??
      opts.original?.agentId ??
      startAgentId(
        key,
        (getDb().query("SELECT agent_id FROM sessions WHERE session_key=?").get(key) as { agent_id?: string } | null)
          ?.agent_id,
        prompt._agentId,
      ),
    queuedAt: prompt._workOriginal?.queuedAt ?? opts.original?.queuedAt ?? Date.now(),
    // A credential wait moved into the pause keeps its deadline: the release judges it before any run (B25). A host
    // atom states its own wait (a new wait cleared its confirmation, a new restart added an epoch); a record copied
    // inside its envelope from an earlier pause never overrides it (COR-B1 of b3b94e5).
    ...credentialHold(opts.original ?? prompt._workOriginal),
  };
  // The original receipt remains durable for redelivery. A later fresh hold after release gets its own row.
  // Overwrite any wire field. Only the host symbol can create a saved receipt.
  const marker = prompt[restartContact];
  const live = !marker && opts.admitted && prompt[inheritedContact]?.key === key ? prompt[inheritedContact] : undefined;
  const saved = {
    ...prompt,
    _workReceipt: undefined,
    savedHeldCommands: opts.admitted ? prompt[heldCommands] : undefined,
    // Both saved fields overwrite any JSON input. Only a live host symbol
    // carries an ordinary contact across a pause without a restart snapshot.
    savedInheritedContact: live
      ? {
          key: live.key,
          contactId: live.contactId,
          taskId: live.taskId,
          pendingId: opts.receipt ?? prompt._workRetry?.pendingId ?? live.pendingId,
        }
      : undefined,
    savedRestartContact:
      marker && marker.key === key && !marker.handedOff
        ? { epoch: marker.epoch, pendingId: marker.pendingId }
        : undefined,
  };
  const payload = JSON.stringify({ ...saved, _workOriginal: original });
  const identity = JSON.stringify({ ...saved, _workOriginal: undefined });
  const receipt =
    previous ??
    prompt._workReceipt ??
    (opts.receipt && opts.receipt.startsWith("runtime-start:") ? opts.receipt : undefined) ??
    createHash("sha256")
      .update(JSON.stringify([pauseId, key, opts.receipt, identity]))
      .digest("hex");
  const state = opts.attempted || (pauseId !== null && notice) ? "recorded" : "waiting";
  if (binding) {
    if (binding.owner.sessionKey !== key || !binding.pendingId) throw new RecoveryTargetChanged();
    if (isRetainedInput(key, binding.owner.createdAt, binding.pendingId)) return;
  }
  if (previous && binding) {
    // Do not reopen a recorded receipt, or a row from another launch.
    const db = getDb();
    const identity = [
      previous,
      key,
      binding.owner.createdAt,
      binding.pendingId,
      binding.owner.agentId,
      binding.owner.executorId,
    ] as const;
    const match = `receipt=? AND session_key=? AND session_created_at=? AND json_extract(queue_binding,'$.pendingId')=?
      AND json_extract(queue_binding,'$.owner.agentId')=? AND json_extract(queue_binding,'$.owner.executorId')=?`;
    const updated = db
      .query(`UPDATE work_pause_inputs SET pause_id=?, payload=?, state=?, inherited_run_id=?
      WHERE ${match} AND state IN ('claimed','accepted')`)
      .run(pauseId, payload, state, live?.runId ?? null, ...identity);
    // Repeating a completed transfer is harmless. A missing or unrelated row is not
    // a transfer. Abort the transaction so the source queue still owns this input.
    if (
      updated.changes !== 1 &&
      !db
        .query(`SELECT 1 FROM work_pause_inputs WHERE ${match}
        AND state IN ('waiting','recorded')`)
        .get(...identity)
    )
      throw new Error("Pause receipt no longer owns this input");
    return;
  }
  getDb()
    .query(`INSERT OR IGNORE INTO work_pause_inputs(receipt,pause_id,session_key,payload,state,admitted,inherited_run_id,session_created_at,queue_binding)
    VALUES(?,?,?,?,?,?,?,coalesce(?,(SELECT created_at FROM sessions WHERE session_key=?)),?)`)
    .run(
      receipt,
      pauseId,
      key,
      payload,
      state,
      opts.admitted ? 1 : 0,
      live?.runId ?? null,
      binding?.owner.createdAt ?? prompt[recoveryTarget]?.createdAt ?? opts.originalCreatedAt ?? null,
      key,
      binding
        ? JSON.stringify({ owner: binding.owner, pendingId: binding.pendingId, recoveryNotice: binding.recoveryNotice })
        : null,
    );
}

function hasOrdinaryRestartInput(atom: RuntimeUserMessage): boolean {
  return (
    !atom.restartReceipt &&
    !atom.bootstrapInput &&
    !!atom.launchPrompt &&
    !!atom.pendingId &&
    (!!atom.restartEpoch ||
      !!atom.foldedFrom?.some((part) => part.restartEpoch) ||
      (!!(atom.queueOwner ?? atom.restartTarget) &&
        !!atom.foldedFrom?.length &&
        !isScheduledProviderCapacityRetry(atom.providerCapacityRetry)))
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
  const generation = prompt[recoveryTarget]?.createdAt ?? atom.restartTarget?.createdAt ?? originalCreatedAt;
  const ordinary = hasOrdinaryRestartInput(atom);
  // A boot reconciliation can transfer a cold snapshot without an epoch on
  // the atom. Keep the original ID until the terminal lookup has run.
  if (
    !atom.queueOwner &&
    atom.pendingId &&
    generation !== undefined &&
    !ordinary &&
    isRetainedInput(key, generation, atom.pendingId)
  )
    return true;
  if (receipt && !receipt.committed) {
    if (receipt.key !== key || receipt.id !== atom.pendingId) throw new RecoveryTargetChanged();
    if (!dbTryClaimRestartHeldInput(receipt)) return true;
    // A client id can be allocated before provider handoff. Until a new
    // handoff commits this receipt, the saved attempt classification wins.
    attempted = receipt.attempted ?? attempted;
  }
  if (ordinary) {
    transferOrdinaryRestart(key, undefined, atom, attempted, generation);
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
  owedEpochs: string[] = [],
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
  const held = { ...prompt, [heldCommands]: atom.heldCommands ?? prompt[heldCommands] };
  if (atom[restartContact]) held[restartContact] = atom[restartContact];
  storeInput(key, retry ? { ...held, _workRetry: retry } : held, pauseId, {
    admitted: true,
    attempted: !retry && (attempted || !!atom.replay || !!atom.yieldedRequest),
    binding:
      atom.queueOwner && atom.pendingId
        ? { owner: atom.queueOwner, pendingId: atom.pendingId, recoveryNotice: atom.recoveryNotice }
        : undefined,
    pauseReceipt: atom.pauseReceipt,
    receipt: atom.pendingId ?? fallback,
    originalCreatedAt,
    original: {
      agentId: atom.restoredFor?.agentId,
      queuedAt: atom.queuedAt,
      ...credentialHold({
        credentialDeadline:
          atom.credentialDeadline ??
          (atom.credentialHeld && atom.queuedAt !== undefined ? atom.queuedAt + RETAINED_REQUEST_TTL_MS : undefined),
        credentialAdmittedAt: atom.credentialAdmittedAt,
        restartEpochs: [...new Set([...restartEpochsOwedBy(atom), ...owedEpochs])],
        pendingId: atom.pendingId,
      }),
    },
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
      const run = runAtKey(key);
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
        if (run && run.surface !== "headless" && !atom.bootstrapInput?.dependency) bindRestartContact(atom, key, epoch);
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

// A terminal refusal is retained for inspection. Capacity and uncertain
// failures keep their existing retry and claim semantics.
export class ReleasedContactRejected extends Error {}

// Private to the drain. This only asks admission to report a refusal.
// It must never attest task inheritance or survive serialization.
const unverifiedRelease = Symbol("unverifiedRelease");

export function isReleasedContact(prompt?: RuntimeLaunchPrompt) {
  return !!(prompt && (prompt[restartContact] || prompt[inheritedContact]?.pendingId || unverifiedRelease in prompt));
}

type HeldInput = {
  session_created_at: number;
  queue_binding: string | null;
  receipt: string;
  session_key: string;
  name: string;
  payload: string;
  admitted: number;
  inherited_run_id: string | null;
};
// A start confirmation belongs to the daemon process that confirmed it. A pause record outlives its process: after
// any restart, planned or not, the process that releases it never takes that grace (N1 of 6f17a10, Sonnet).
let confirmingProcess = randomUUID();
/** Test hook: the next release runs as another daemon process. */
export function startNewDaemonProcessForWorkPauseTests(): void {
  confirmingProcess = randomUUID();
}
function withoutForeignConfirmation(prompt: RuntimeLaunchPrompt): RuntimeLaunchPrompt {
  const held = prompt._workOriginal;
  if (held?.credentialAdmittedAt !== undefined && held.credentialAdmittedIn !== confirmingProcess) {
    delete held.credentialAdmittedAt;
    delete held.credentialAdmittedIn;
  }
  return prompt;
}

function credentialHold(
  from: RuntimeLaunchPrompt["_workOriginal"],
): Pick<
  NonNullable<RuntimeLaunchPrompt["_workOriginal"]>,
  "credentialDeadline" | "credentialAdmittedAt" | "credentialAdmittedIn" | "restartEpochs" | "pendingId"
> {
  // An ordinary input restored by a restart keeps the restarts it owes too: while it waits in the pause it still owes
  // them, as it does in the stash, so a sibling wait that expires keeps their report (N8 of 52cfd84).
  if (from?.credentialDeadline === undefined)
    return from?.restartEpochs?.length ? { restartEpochs: [...from.restartEpochs] } : {};
  return {
    credentialDeadline: from.credentialDeadline,
    // A confirmation without its process is one this process made: an atom only carries a confirmation stamped
    // here, or one a release kept because this process made it.
    ...(from.credentialAdmittedAt !== undefined
      ? {
          credentialAdmittedAt: from.credentialAdmittedAt,
          credentialAdmittedIn: from.credentialAdmittedIn ?? confirmingProcess,
        }
      : {}),
    ...(from.restartEpochs?.length ? { restartEpochs: [...from.restartEpochs] } : {}),
    ...(from.pendingId ? { pendingId: from.pendingId } : {}),
  };
}

// One log line per held receipt and process: a pass that skips it again says nothing new. Only a log aid, so it is
// bounded: past the cap it starts over and a held receipt may be logged once more (N4 of b3b94e5).
const heldForAnotherAgent = new Set<string>();
const HELD_FOR_ANOTHER_AGENT_LOG_CAP = 10_000;

function sameAgent(key: string, prompt: RuntimeLaunchPrompt, available?: (agentId: string) => boolean): boolean {
  const expected = prompt._workOriginal?.agentId;
  if (!expected) return true;
  // A removed agent is never replaced by the session's default: the input waits for it (B24 of b3b94e5). The
  // dispatcher, which owns the agent configuration, says which agents exist.
  if (available && !available(expected)) return false;
  // The agent the start will run as, with the runtime's precedence (COR-N1 of b3b94e5; SEG-N1 of 52cfd84).
  const row = getDb().query("SELECT agent_id FROM sessions WHERE session_key=?").get(key) as {
    agent_id?: string;
  } | null;
  return startAgentId(key, row?.agent_id, prompt._agentId) === expected;
}

/** The restarts still owed by the session's other paused inputs that wait to be released (COR-N3, Codex N4 of b3b94e5).
 * Only inputs of the session's current generation count: a row of an earlier generation is never released, so it never
 * keeps a report (N3 of 18eddae). */
export function pausedRestartEpochsOwed(sessionKey: string): string[] {
  const rows = getDb()
    .query(`SELECT i.payload FROM work_pause_inputs i
      JOIN sessions s ON s.session_key=i.session_key AND s.created_at=i.session_created_at
      WHERE i.session_key=? AND i.state='waiting'`)
    .all(sessionKey) as Array<{ payload: string }>;
  return rows.flatMap((row) => (JSON.parse(row.payload) as RuntimeLaunchPrompt)._workOriginal?.restartEpochs ?? []);
}

/** Released inputs this process claimed from the pause and is handing to its start (admission included): no longer
 * waiting in the pause and not yet in the dispatcher's memory. Per session key, the restarts each one owes. */
const releasesInFlight = new Map<string, Map<object, { pendingId?: string; epochs: string[] }>>();

/** The restarts owed by released inputs this process is still handing over from the pause (N1 of 91e182e): the boot
 * and the dispatcher's give-back count them with the pause and the dispatcher's memory, so the move between the two
 * never drops a report. An input being given back never counts for itself: it is skipped by its wait's pending ID
 * (N1 of 76d6111). */
export function releasedRestartEpochsInFlight(sessionKey: string, judged: ReadonlySet<string> = new Set()): string[] {
  return [...(releasesInFlight.get(sessionKey)?.values() ?? [])].flatMap((release) =>
    release.pendingId && judged.has(release.pendingId) ? [] : release.epochs,
  );
}

/**
 * The deadline rule for a released credential wait, owned by the dispatcher. `due` only reads; `settle` consumes the
 * wait with its expiry notice and report give-back, never starting it. `true` when settled.
 */
export interface ReleasedWaitExpiry {
  due(name: string, prompt: RuntimeLaunchPrompt, key: string): boolean;
  settle(name: string, prompt: RuntimeLaunchPrompt, key: string): boolean;
  /** Whether the agent an input was accepted for still exists (B24 of b3b94e5). */
  agentAvailable?(agentId: string): boolean;
}

export async function drainReleasedWork(
  run: (name: string, prompt: RuntimeLaunchPrompt, admitted: boolean, key: string, createdAt: number) => Promise<void>,
  lane?: {
    inLane(name: string, work: () => Promise<void>): Promise<void>;
    busy(name: string): boolean;
    beforeNext(): Promise<void>;
    canClaim(name: string): boolean;
    cursor?: { position: number; id: number };
  },
  expiry?: ReleasedWaitExpiry,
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
    "SELECT receipt,session_key,session_created_at,payload,admitted,inherited_run_id,queue_binding FROM work_pause_inputs WHERE rowid=?",
  );
  const selected: { row: HeldInput; prompt: RuntimeLaunchPrompt; expireOnly?: boolean }[] = [];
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
    const { savedRestartContact, savedInheritedContact, savedHeldCommands, ...stored } = JSON.parse(
      row.payload,
    ) as RuntimeLaunchPrompt & {
      savedHeldCommands?: RuntimeLaunchPrompt["commands"];
      savedInheritedContact?: Omit<InheritedContact, "runId">;
      savedRestartContact?: { epoch: string; pendingId: string };
    };
    const prompt = withoutForeignConfirmation(stored);
    if (row.admitted && Array.isArray(savedHeldCommands)) prompt[heldCommands] = savedHeldCommands;
    if (savedRestartContact)
      prompt[restartContact] = restartContactMarker(
        row.session_key,
        savedRestartContact.epoch,
        savedRestartContact.pendingId,
      );
    else if (row.admitted && row.inherited_run_id && savedInheritedContact) {
      // A late hold during planning predates queue allocation. The original
      // transport receipt is then the first and only input identity.
      prompt[inheritedContact] = {
        ...savedInheritedContact,
        runId: row.inherited_run_id,
        pendingId: savedInheritedContact.pendingId ?? row.receipt,
      };
    }
    if (row.queue_binding !== null) {
      const { owner, pendingId, recoveryNotice } = (JSON.parse(row.queue_binding) ?? {}) as ReleasedInput;
      if (
        !pendingId ||
        !owner?.agentId ||
        !owner.executorId ||
        owner.sessionKey !== row.session_key ||
        owner.createdAt !== row.session_created_at
      ) {
        // Keep the suspect row for reconciliation without blocking other released sessions.
        logger.warn("Skipping inconsistent pause binding", { rowId: id });
        continue;
      }
      prompt[releasedInput] = { owner, pendingId, receipt: row.receipt, recoveryNotice };
    }
    if (blockingPause(row.session_key, prompt)) continue;
    // An input held for an agent the session no longer runs waits without taking a slot of the page, so a full page
    // of them never hides another session's released input (COR-N2 of 80a90e0).
    if (!row.queue_binding && !sameAgent(row.session_key, prompt, expiry?.agentAvailable?.bind(expiry))) {
      // A credential wait keeps its own deadline while it waits for its agent: once due it is settled here, never run
      // nor redirected to the session's current agent (N5 of b3b94e5).
      if (
        expiry &&
        prompt._workOriginal?.credentialDeadline !== undefined &&
        expiry.due(name, prompt, row.session_key)
      ) {
        selected.push({ row, prompt, expireOnly: true });
        last = { position, id };
        if (selected.length === 100) break;
        continue;
      }
      if (!heldForAnotherAgent.has(row.receipt)) {
        if (heldForAnotherAgent.size >= HELD_FOR_ANOTHER_AGENT_LOG_CAP) heldForAnotherAgent.clear();
        heldForAnotherAgent.add(row.receipt);
        logger.info("Released input waits for the agent it was accepted for", {
          sessionKey: row.session_key,
          expectedAgentId: prompt._workOriginal?.agentId,
        });
      }
      continue;
    }
    selected.push({ row, prompt });
    last = { position, id };
    if (selected.length === 100) break;
  }
  if (cursor && !selected.length && cursor.position) {
    Object.assign(cursor, { position: 0, id: 0 });
    return drainReleasedWork(run, lane, expiry);
  }
  let refusals = 0;
  let stopped = false;
  const lostClaim = new Error("Released work lost ownership during claim");
  const batches = new Map<string, (() => Promise<void>)[]>();
  for (const { row, prompt, expireOnly } of selected) {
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
        // Another agent never takes an input accepted for the original one: it stays waiting, with no release (B24).
        // A due wait is claimed only to be settled, whatever agent the session runs (N5 of b3b94e5).
        if (
          !row.queue_binding &&
          !expireOnly &&
          !sameAgent(row.session_key, prompt, expiry?.agentAvailable?.bind(expiry))
        )
          return false;
        const changed =
          db
            .query(`UPDATE work_pause_inputs SET state='claimed'
            WHERE receipt=? AND state='waiting' AND session_key=? AND EXISTS (
              SELECT 1 FROM sessions s WHERE s.session_key=work_pause_inputs.session_key
              AND s.created_at=work_pause_inputs.session_created_at AND coalesce(s.name,s.session_key)=?
            )`)
            .run(row.receipt, row.session_key, name).changes === 1;
        // A stalled write can cross expiry. Throwing rolls the reservation
        // back before the next owner can observe a claimed receipt.
        if (changed && retainReleasedInput(prompt)) return false;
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
      if (expireOnly) {
        // Settling never starts it: consumed when settled, else waiting as before.
        let settled = false;
        try {
          settled = expiry!.settle(name, prompt, row.session_key);
        } finally {
          db.query(`UPDATE work_pause_inputs SET state=? WHERE receipt=? AND state='claimed'`).run(
            settled ? "accepted" : "waiting",
            row.receipt,
          );
        }
        return;
      }
      // Checked again after the claim (the claim's lane check runs inside it), then bound to the start's target: every
      // later start check refuses another agent too (B24, SEG-N1 of 80a90e0).
      if (row.queue_binding) {
        if (retainReleasedInput(prompt)) return;
      } else if (!sameAgent(row.session_key, prompt, expiry?.agentAvailable?.bind(expiry))) {
        db.query("UPDATE work_pause_inputs SET state='waiting' WHERE receipt=? AND state='claimed'").run(row.receipt);
        return;
      }
      // A crash or uncertain handoff stays claimed for inspection, never a blind retry.
      const token = {};
      const owed = prompt._workOriginal?.restartEpochs ?? [];
      if (owed.length) {
        const inFlight =
          releasesInFlight.get(row.session_key) ?? new Map<object, { pendingId?: string; epochs: string[] }>();
        const pendingId = prompt._workOriginal?.pendingId;
        releasesInFlight.set(
          row.session_key,
          inFlight.set(token, { ...(pendingId ? { pendingId } : {}), epochs: [...owed] }),
        );
      }
      try {
        // Old writers persisted the prompt fields but no independent evidence
        // of inheritance. Preserve this row for inspection before a normal
        // intake refusal could be mistaken for a successful transfer.
        if (
          !prompt[restartContact] &&
          !prompt[inheritedContact] &&
          prompt.source?.actorType === "contact" &&
          prompt.taskBarrierTaskId &&
          prompt._inheritedTaskBarrierTaskId
        ) {
          const run = runAtKey(row.session_key);
          if (run?.status === "closed") throw new ReleasedContactRejected("unverified_task_inheritance");
          // An open producer can close while the dispatcher awaits a plan.
          // Its normal intake still strips the unverified task claim.
          if (row.admitted && run) Object.assign(prompt, { [unverifiedRelease]: true });
        }
        // Only the release queue can attest the manual receipt. Never trust
        // a serialized copy. Native readmission reloads the actual envelope.
        if (!row.admitted && prompt._nativeWakeId) prompt._workReceipt = row.receipt;
        await run(name, prompt, !!row.admitted, row.session_key, row.session_created_at);
      } catch (error) {
        if (error instanceof ReleasedContactRejected) {
          logger.info("paused_contact_rejected", {
            sessionKey: row.session_key,
            epoch: prompt[restartContact]?.epoch,
            pendingId: prompt[restartContact]?.pendingId ?? prompt[inheritedContact]?.pendingId ?? row.receipt,
            reason: error.message,
          });
          db.query("UPDATE work_pause_inputs SET state='recorded' WHERE receipt=? AND state='claimed'").run(
            row.receipt,
          );
          return;
        }
        if (!isRetryableStartRefusal(error)) throw error;
        // A start can reject the target after planning. A changed binding cannot wait for reassignment back.
        if (row.queue_binding && retainReleasedInput(prompt)) return;
        refusals++;
        db.query("UPDATE work_pause_inputs SET state='waiting' WHERE receipt=? AND state='claimed'").run(row.receipt);
        return;
      } finally {
        const inFlight = releasesInFlight.get(row.session_key);
        inFlight?.delete(token);
        if (inFlight?.size === 0) releasesInFlight.delete(row.session_key);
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
