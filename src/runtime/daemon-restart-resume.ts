import { hasClosedRunContacts, restartRunAllowed, runAtKey } from "../automation/run-admission.js";
import { createHash } from "node:crypto";
import { hasOpenTurnApprovalForSession } from "../approval/store.js";
import { restartEpochsOwedBy, restoredRestartEpochs, type RuntimeUserMessage } from "./host-session.js";
import { restartEpochTakenByProvider } from "./start-admission-inbox.js";
import {
  dbDeferUpdateQueue,
  dbObserveUpdateApproval,
  RESTART_RESUME_WINDOW_MS,
  dbGetDaemonRestartPendingMessages,
  type DaemonRestartDeliveryKind,
  type DaemonRestartSessionSnapshotRecord,
} from "../router/router-db.js";
import {
  pausedRestartEpochsOwed,
  reconcilePausedSnapshot,
  retainReassignedSnapshot,
  releasedRestartEpochsInFlight,
} from "./work-pause.js";
import { credentialHoldExpired } from "./retained-request-expiry.js";
import { DEFAULT_CRASH_RECOVERY_LEASE_MS } from "./crash-recovery.js";
import { logger } from "../utils/logger.js";
import type { RuntimeTurnAuthorityEnvelope } from "./delivery-queue.js";
import type { MessageTarget, RuntimeLaunchPrompt } from "./message-types.js";
import { resolveRuntimeTurnOrigin } from "./turn-origin.js";
import type { RestartAttemptVerdict } from "./restart-turn-recovery.js";
import type { RuntimeProviderId } from "./types.js";
import { reopenRestartReports } from "./restart-background-tasks.js";

const log = logger.child("daemon");

export const CRASH_RECOVERY_RESTART_RESUME_MODE_METADATA_KEY = "crashRecoveryRestartResumeMode";

/**
 * Where the attempt (at turn start) and the restart snapshot (at shutdown)
 * record the authority envelope of the turn: who it acts for beyond its chat
 * `source` (a relay's `_turnOrigin` narrowing, the message `context`, the
 * approval source). A restart input carries it back, so it never holds more
 * than the turn it resumes.
 */
export const RESTART_TURN_AUTHORITY_METADATA_KEY = "restartTurnAuthority";

type RestartTurnAuthorityFields = Pick<RuntimeLaunchPrompt, "context" | "_turnOrigin" | "_approvalSource">;

export interface RecordedRestartTurnAuthority extends RestartTurnAuthorityFields {
  v: 1;
  /** The turn ran under automation authority (cron, trigger, heartbeat, follow-up): never resumed. */
  automation?: true;
}

export type RestoredRestartTurnAuthority =
  | { ok: true; authority: RestartTurnAuthorityFields }
  | { ok: false; reason: "authority_missing" | "authority_unreadable" | "authority_automation" };

/** JSON-safe record of a turn's authority envelope (no secrets: ids and actor metadata only). */
export function captureRestartTurnAuthority(
  envelope: RuntimeTurnAuthorityEnvelope | null | undefined,
): RecordedRestartTurnAuthority {
  const automation = Boolean(
    envelope?._cron ||
      envelope?._cronAuthority ||
      envelope?._trigger ||
      envelope?._triggerAuthority ||
      envelope?._heartbeat ||
      envelope?._sessionFollowup ||
      envelope?._mcpCall,
  );
  const recorded = {
    v: 1 as const,
    ...(envelope?.context ? { context: envelope.context } : {}),
    ...(envelope?._turnOrigin ? { _turnOrigin: envelope._turnOrigin } : {}),
    ...(envelope?._approvalSource ? { _approvalSource: envelope._approvalSource } : {}),
    ...(automation ? { automation: true as const } : {}),
  };
  return JSON.parse(JSON.stringify(recorded)) as RecordedRestartTurnAuthority;
}

/** Read a recorded authority envelope back; anything absent or malformed fails closed. */
export function restoreRestartTurnAuthority(value: unknown): RestoredRestartTurnAuthority {
  if (value === undefined || value === null) return { ok: false, reason: "authority_missing" };
  const record = asRecord(value);
  if (!record || record.v !== 1) return { ok: false, reason: "authority_unreadable" };
  if (record.automation === true) return { ok: false, reason: "authority_automation" };
  const context = record.context;
  const turnOrigin = record._turnOrigin;
  const approvalSource = record._approvalSource;
  if (context !== undefined && !asRecord(context)) return { ok: false, reason: "authority_unreadable" };
  if (approvalSource !== undefined && !asRecord(approvalSource)) return { ok: false, reason: "authority_unreadable" };
  // The same validation the runtime applies: an origin it would ignore would
  // silently drop the relay narrowing.
  if (turnOrigin !== undefined && resolveRuntimeTurnOrigin(turnOrigin) === null) {
    return { ok: false, reason: "authority_unreadable" };
  }
  return {
    ok: true,
    authority: {
      ...(context !== undefined ? { context: context as RuntimeLaunchPrompt["context"] } : {}),
      ...(turnOrigin !== undefined ? { _turnOrigin: turnOrigin as RuntimeLaunchPrompt["_turnOrigin"] } : {}),
      ...(approvalSource !== undefined
        ? { _approvalSource: approvalSource as RuntimeLaunchPrompt["_approvalSource"] }
        : {}),
    },
  };
}

/**
 * Put the interrupted turn's authority and its recorded chat source on a
 * restart input. The envelope goes first and the source last, like a host-made
 * continuation of the same turn (`host-event-loop`), so the input acts for the
 * same actor and narrowing as the turn it resumes and never more.
 */
export function withRestartTurnAuthority(
  payload: DaemonRestartPrompt,
  authority: RestartTurnAuthorityFields | undefined,
  source: MessageTarget | undefined,
): DaemonRestartPrompt {
  const restored: DaemonRestartPrompt = { ...(authority ?? {}), ...payload };
  if (source) restored.source = source;
  return restored;
}

/** Copy only the reply/actor fields of a recorded chat source. */
export function normalizeRestartResumeSource(source: Record<string, unknown>): MessageTarget | undefined {
  const channel = cleanString(source.channel);
  const accountId = cleanString(source.accountId);
  const chatId = cleanString(source.chatId);
  if (!channel || !accountId || !chatId) {
    return undefined;
  }

  const target: MessageTarget = { channel, accountId, chatId };
  for (const key of [
    "instanceId",
    "threadId",
    "sourceMessageId",
    "canonicalChatId",
    "actorType",
    "contactId",
    "actorAgentId",
    "automationId",
    "platformIdentityId",
    "rawSenderId",
    "normalizedSenderId",
  ] as const) {
    const normalized = cleanString(source[key]);
    if (normalized) {
      (target as unknown as Record<string, unknown>)[key] = normalized;
    }
  }
  if (typeof source.identityConfidence === "number") {
    target.identityConfidence = source.identityConfidence;
  }
  const identityProvenance = asRecord(source.identityProvenance);
  if (identityProvenance) {
    target.identityProvenance = identityProvenance;
  }
  return target;
}

export type CrashRecoveryRestartResumeMode = "continue" | "pending_only" | "skip";

/**
 * `verify_continue` resumes a turn that was interrupted after it started
 * acting. It never replays the original input: the session is told the daemon
 * restarted mid-turn and must check the real state before repeating anything.
 */
export type DaemonRestartResumeMode = CrashRecoveryRestartResumeMode | "verify_continue";

export type DaemonRestartResumeFenceReason =
  | "unsafe_snapshot"
  | "missing_snapshot"
  | "ineligible_snapshot"
  | "resume_loop"
  | "authority_missing"
  | "authority_unreadable"
  | "authority_automation";

export type CrashRecoveryRestartResumeDecision =
  | { mode: "continue"; publish: true; reason: "continue" }
  | { mode: "pending_only"; publish: true; reason: "pending_only" }
  | { mode: "verify_continue"; publish: true; reason: "verify_continue" }
  | { mode: "skip"; publish: false; reason: DaemonRestartResumeFenceReason };

export type DaemonRestartPrompt = RuntimeLaunchPrompt & Record<string, unknown>;

export function resolveCrashRecoveryRestartResumeMode(
  metadata?: Record<string, unknown>,
): CrashRecoveryRestartResumeMode {
  const hasPersistedMode = Boolean(
    metadata && Object.prototype.hasOwnProperty.call(metadata, CRASH_RECOVERY_RESTART_RESUME_MODE_METADATA_KEY),
  );
  const value = metadata?.[CRASH_RECOVERY_RESTART_RESUME_MODE_METADATA_KEY];
  if (value === "continue" || value === "pending_only" || value === "skip") {
    return value;
  }
  if (hasPersistedMode || metadata?.live === true) {
    return "skip";
  }
  return "continue";
}

export function resolveCrashRecoveryRestartResumeDecision(input: {
  metadata?: Record<string, unknown>;
  snapshotPresent: boolean;
  snapshotEligible: boolean;
  pendingMessageCount?: number;
}): CrashRecoveryRestartResumeDecision {
  if (!input.snapshotPresent) {
    return { mode: "skip", publish: false, reason: "missing_snapshot" };
  }
  if (!input.snapshotEligible) {
    return { mode: "skip", publish: false, reason: "ineligible_snapshot" };
  }
  const mode = resolveCrashRecoveryRestartResumeMode(input.metadata);
  if (mode === "skip" && (input.pendingMessageCount ?? 0) > 0) {
    return { mode: "pending_only", publish: true, reason: "pending_only" };
  }
  if (mode === "skip") {
    return { mode, publish: false, reason: "unsafe_snapshot" };
  }
  return mode === "continue"
    ? { mode, publish: true, reason: "continue" }
    : { mode, publish: true, reason: "pending_only" };
}

interface DaemonRestartResumePromptInput {
  excludePendingIds?: string[];
  updateCohortIds?: string[];
  plannedUpdate?: boolean;
  restartEpoch: string;
  reason: string;
  sessionKey: string;
  runtimeProvider?: RuntimeProviderId;
  /** For `verify_continue`: what the interrupted turn had already done. */
  evidence?: string[];
  /** For `verify_continue`: the still-active task the interrupted turn ran under. */
  taskBarrierTaskId?: string;
}

export function buildDaemonRestartResumePrompt(
  input: DaemonRestartResumePromptInput & { mode: "continue" | "pending_only" | "verify_continue" },
): DaemonRestartPrompt;
export function buildDaemonRestartResumePrompt(
  input: DaemonRestartResumePromptInput & { mode: DaemonRestartResumeMode },
): DaemonRestartPrompt | null;
export function buildDaemonRestartResumePrompt(
  input: DaemonRestartResumePromptInput & { mode: DaemonRestartResumeMode },
): DaemonRestartPrompt | null {
  if (input.mode === "skip") {
    return null;
  }

  const pendingOnly = input.mode === "pending_only";
  const runtimeProvider = input.runtimeProvider?.trim() || undefined;
  const taskBarrierTaskId = input.mode === "verify_continue" ? input.taskBarrierTaskId?.trim() || undefined : undefined;
  return {
    ...(taskBarrierTaskId ? { taskBarrierTaskId } : {}),
    prompt: pendingOnly
      ? `[System] Daemon reiniciou (${input.reason}). Processe somente as mensagens pendentes duráveis anexadas; não continue o turn interrompido.`
      : input.mode === "verify_continue"
        ? input.plannedUpdate
          ? updateReconciliationText()
          : buildVerifyContinueText(input.reason, input.evidence ?? [])
        : `[System] Daemon reiniciou (${input.reason}). Continue de onde parou.`,
    deliveryBarrier: "after_response",
    deliveryBarrierSource: "default",
    _daemonRestartResume: {
      restartEpoch: input.restartEpoch,
      sessionKey: input.sessionKey,
      ...(input.excludePendingIds?.length ? { excludePendingIds: input.excludePendingIds } : {}),
      ...(pendingOnly ? { pendingOnly: true } : {}),
      ...(pendingOnly && input.plannedUpdate ? { updateCohortIds: input.updateCohortIds ?? [] } : {}),
      ...(input.plannedUpdate && input.mode === "verify_continue" ? { updateContinuation: true } : {}),
      ...(runtimeProvider ? { runtimeProvider: runtimeProvider as RuntimeProviderId } : {}),
    },
  };
}

function updateReconciliationText(): string {
  return [
    "[System] O update interrompeu um turno autorizado. Confira o último estado durável da sessão, das tarefas, das threads filhas, dos jobs e dos acompanhamentos de CI e release.",
    "Verifique na origem o resultado de cada efeito incerto antes de agir. Se não puder confirmar que falta, não repita.",
    "Respeite cancelamentos, pausas, aprovações, decisões humanas e esperas externas. Preserve os acompanhamentos existentes.",
    "Continue uma única vez só o próximo passo comprovadamente pendente e já autorizado, sem pedir retomada.",
    "Se já terminou, foi entregue, está em andamento ou depende de evento externo, fique em silêncio.",
  ].join(" ");
}

function buildVerifyContinueText(reason: string, evidence: string[]): string {
  return [
    `[System] Daemon reiniciou (${reason}) no meio do teu turno, que foi interrompido${
      evidence.length > 0 ? ` (${evidence.join("; ")})` : ""
    }.`,
    "Antes de repetir qualquer ação, confira o estado real (arquivos, git, PRs, mensagens enviadas, comandos e jobs) e não repita efeito que já aconteceu.",
    "Depois continue o trabalho de onde parou.",
  ].join(" ");
}

/**
 * Restart notice for a session whose resume was fenced. It reports the restart
 * and tells the agent not to continue on its own; the dispatcher never hydrates
 * the fenced snapshot's pending work for a `noticeOnly` envelope.
 */
export function buildDaemonRestartNoticePrompt(input: {
  restartEpoch: string;
  reason: string;
  sessionKey: string;
  fenceReason: DaemonRestartResumeFenceReason;
  snapshotMetadata?: Record<string, unknown>;
  runtimeProvider?: RuntimeProviderId;
  /** Other sessions this restart already resumed on their own. */
  resumedSessionNames?: string[];
}): DaemonRestartPrompt {
  const runtimeProvider = input.runtimeProvider?.trim() || undefined;
  const resumedSessionNames = input.resumedSessionNames ?? [];
  return {
    prompt: [
      `[System] Daemon reiniciou (${input.reason}).`,
      describeRestartResumeFence(input.fenceReason, input.snapshotMetadata),
      "Não continue nem repita trabalho interrompido por conta própria: avise o operador sobre o restart e o que ficou pendente, e aguarde instrução.",
      ...(resumedSessionNames.length > 0
        ? [
            `O daemon tenta retomar sozinho o turno interrompido destas sessões (agora ou em até ~${Math.ceil(DEFAULT_CRASH_RECOVERY_LEASE_MS / 60_000)} min, quando o lease do boot anterior expirar), com nota para conferir o estado antes de repetir: ${resumedSessionNames.join(", ")}. Só volta a rodar o turno que tem a autoridade gravada; turno sem ela (por exemplo, gravado antes desta versão) não é retomado e recebe só um aviso. Antes de mandar retomar alguma, confira se ela já voltou.`,
          ]
        : []),
    ].join(" "),
    deliveryBarrier: "after_response",
    deliveryBarrierSource: "default",
    _daemonRestartResume: {
      restartEpoch: input.restartEpoch,
      sessionKey: input.sessionKey,
      noticeOnly: true,
      ...(runtimeProvider ? { runtimeProvider: runtimeProvider as RuntimeProviderId } : {}),
    },
  };
}

function describeRestartResumeFence(
  fenceReason: DaemonRestartResumeFenceReason,
  metadata?: Record<string, unknown>,
): string {
  switch (fenceReason) {
    case "unsafe_snapshot": {
      const evidence = describeUnsafeSnapshotEvidence(metadata);
      return `O turn interrompido não foi retomado automaticamente porque não é seguro repeti-lo${
        evidence.length > 0 ? ` (${evidence.join("; ")})` : ""
      }.`;
    }
    case "missing_snapshot":
      return "Não há snapshot de restart desta sessão, então nenhum trabalho interrompido foi retomado automaticamente.";
    case "ineligible_snapshot":
      return "O snapshot de restart desta sessão está fora da janela de retomada, então nenhum trabalho interrompido foi retomado automaticamente.";
    case "resume_loop":
      return "O turn interrompido já era uma retomada automática de um restart anterior, então não foi retomado de novo, para não entrar em laço.";
    case "authority_missing":
    case "authority_unreadable":
    case "authority_automation":
      return "Não foi possível reconstituir a autoridade do turn interrompido, então ele não foi retomado automaticamente.";
  }
}

function describeUnsafeSnapshotEvidence(metadata?: Record<string, unknown>): string[] {
  const safety = asRecord(metadata?.crashRecoveryReplaySafety);
  const toolName = cleanString(metadata?.currentToolName);
  const terminalStatus = cleanString(metadata?.crashRecoveryTerminalStatus);
  const evidence: string[] = [];
  if (safety?.startedTool === true) {
    evidence.push(toolName ? `ferramenta ${toolName} já iniciada` : "ferramenta já iniciada");
  }
  if (safety?.materializedOutput === true) {
    evidence.push("resposta já emitida");
  }
  if (safety?.inputMutated === true) {
    evidence.push("input alterado durante o turn");
  }
  if (terminalStatus) {
    evidence.push(`turn já finalizado no provider (${terminalStatus})`);
  }
  return evidence;
}

export interface DaemonRestartSessionEventInput {
  updateHeld?: boolean;
  plannedUpdate?: boolean;
  restartEpoch: string;
  reason: string;
  sessionName: string;
  sessionKey: string;
  kind: "caller" | "active";
  snapshot?: DaemonRestartSessionSnapshotRecord;
  snapshotEligible?: boolean;
  /** Sessions this restart already resumed from the crash-recovery ledger. */
  resumedSessionNames?: string[];
}

export interface DaemonRestartSessionEventDeps {
  /** Recheck boot eligibility before a single retry of a partial publication. */
  reloadEligible?(): DaemonRestartSessionSnapshotRecord | undefined;
  hasDelivery(restartEpoch: string, sessionKey: string): boolean;
  markDelivered(input: {
    restartEpoch: string;
    sessionKey: string;
    sessionName: string;
    deliveryKind: DaemonRestartDeliveryKind;
    decisionReason: CrashRecoveryRestartResumeDecision["reason"];
    /** A notice alongside a queued successor only receipts the interrupted attempt. */
    separateNoticeAttemptId?: string;
    pendingNoticeAttemptId?: string;
  }): unknown;
  publish(
    sessionName: string,
    payload: DaemonRestartPrompt,
    decisionReason: CrashRecoveryRestartResumeDecision["reason"],
    options?: { messageId: string; separateNotice?: boolean },
  ): Promise<void>;
  isTerminalTaskSession(sessionName: string, snapshot?: DaemonRestartSessionSnapshotRecord): boolean;
  resolveSource(snapshot?: DaemonRestartSessionSnapshotRecord): MessageTarget | undefined;
  /**
   * Judge the durable attempt a snapshot recorded as interrupted mid-action.
   * Without it, an unsafe snapshot keeps the notice-only path. The delivery
   * ledger reserves the session receipt for any independent queued work.
   */
  updateSessionMatches?(snapshot: DaemonRestartSessionSnapshotRecord): boolean;
  bindUpdateCohort?(snapshot: DaemonRestartSessionSnapshotRecord): string | undefined;
  judgeInterruptedAttempt?(input: { attemptId: string }): RestartAttemptVerdict;
  /** Clock for the credential-hold judgment carried on the envelope. */
  now?(): number;
  /** Tell each origin chat that its held request expired. Never wakes the session. */
  notifyExpiredHolds?(sessionName: string, expired: RuntimeUserMessage[]): void;
  /** The restarts the inputs this process already holds in memory for the session still owe (stash, live queue). */
  liveRestartEpochsOwed?(sessionKey: string): string[];
}

export const DAEMON_RESTART_INTERRUPTED_ATTEMPT_METADATA_KEY = "crashRecoveryAttemptId";

/**
 * The attempt a restart snapshot records as interrupted mid-action, or null.
 * Only an active turn that is not replayable, that the provider had not
 * finished (a terminal turn is consumed and never resurrected) and that is not
 * a scheduled capacity retry (pending-only work) qualifies.
 */
export function resolveRestartSnapshotInterruptedAttemptId(input: {
  turnActive: boolean;
  replayable: boolean;
  terminalTurnConsumed: boolean;
  hasScheduledCapacityRetry: boolean;
  /** A newer message already replaced this turn: its work continues there, not here. */
  superseded?: boolean;
  attemptId: string | undefined;
}): string | null {
  if (
    !input.turnActive ||
    input.replayable ||
    input.terminalTurnConsumed ||
    input.hasScheduledCapacityRetry ||
    input.superseded
  ) {
    return null;
  }
  return input.attemptId ?? null;
}

/**
 * The durable attempt a live snapshot recorded as interrupted after it started
 * acting. The dispatcher only records it for an active, non-replayable turn
 * that the provider had not finished and that is not a scheduled capacity
 * retry; replayable turns keep `continue`.
 */
function snapshotInterruptedAttemptId(snapshot?: DaemonRestartSessionSnapshotRecord): string | undefined {
  const metadata = snapshot?.metadata;
  if (!metadata || metadata.live !== true) return undefined;
  return cleanString(metadata[DAEMON_RESTART_INTERRUPTED_ATTEMPT_METADATA_KEY]);
}

function isRuntimeUserMessage(value: unknown): value is RuntimeUserMessage {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<RuntimeUserMessage>;
  return (
    candidate.type === "user" &&
    candidate.message !== undefined &&
    typeof candidate.message === "object" &&
    (candidate.message as { role?: unknown; content?: unknown }).role === "user" &&
    typeof (candidate.message as { content?: unknown }).content === "string"
  );
}

/** The planner and dispatcher must agree on whether there is work to deliver. */
export function readRestartPendingMessages(
  epoch: string,
  key: string,
  excludeIds: string[] = [],
): RuntimeUserMessage[] {
  const excluded = new Set(excludeIds);
  return dbGetDaemonRestartPendingMessages(epoch, key)
    .filter(isRuntimeUserMessage)
    .filter((message) => !message.pendingId || !excluded.has(message.pendingId));
}

/** Never synthesize work from recency, the fallback caller or a completed turn. */
function eligibleUpdateSnapshot(input: DaemonRestartSessionEventInput, deps: DaemonRestartSessionEventDeps) {
  const snapshot = input.snapshot;
  if (
    !snapshot?.nonIdle ||
    input.snapshotEligible === false ||
    snapshot.restartEpoch !== input.restartEpoch ||
    snapshot.sessionKey !== input.sessionKey ||
    snapshot.sessionName !== input.sessionName ||
    !deps.updateSessionMatches?.(snapshot)
  )
    return;
  return snapshot;
}

function planUpdateSnapshot(
  input: DaemonRestartSessionEventInput,
  deps: DaemonRestartSessionEventDeps,
): {
  decision: CrashRecoveryRestartResumeDecision;
  authority?: RestartTurnAuthorityFields;
  excludePendingIds?: string[];
  updateCohortIds?: string[];
} | null {
  const snapshot = eligibleUpdateSnapshot(input, deps);
  if (!snapshot) return null;
  const meta = snapshot.metadata;
  const pending =
    snapshot.pendingMessageCount > 0 ? readRestartPendingMessages(snapshot.restartEpoch, snapshot.sessionKey) : [];
  const pendingOnly = { mode: "pending_only", publish: true, reason: "pending_only" } as const;
  // A deferred successor never becomes permission to revisit the held turn.
  const excluded = meta?.approvalDeferredExcludeIds;
  if (Array.isArray(excluded)) {
    if (snapshot.stoppedAt < Date.now() - RESTART_RESUME_WINDOW_MS || !excluded.every((id) => typeof id === "string"))
      return null;
    return pending.some((m) => !m.pendingId || !excluded.includes(m.pendingId))
      ? { decision: pendingOnly, excludePendingIds: excluded }
      : null;
  }
  // Terminal, capacity-retry and not-yet-started snapshots already contain
  // only independent envelopes. The dispatcher must not append 'continue'.
  if (
    meta?.turnActive !== true ||
    meta.crashRecoveryTerminalStatus ||
    (meta.crashRecoveryRestartResumeMode === "pending_only" &&
      !snapshotInterruptedAttemptId(snapshot) &&
      !meta.updateAttemptId)
  ) {
    return pending.length ? { decision: pendingOnly } : null;
  }
  const safety = asRecord(meta.crashRecoveryReplaySafety);
  const currentIds = Array.isArray(meta.currentTurnPendingIds)
    ? meta.currentTurnPendingIds.filter((id): id is string => typeof id === "string" && id.length > 0)
    : [];
  const held = input.updateHeld || meta.updateHold || meta.pendingAbort || meta.currentTurnSuperseded;
  const attemptId =
    cleanString(meta.updateAttemptId) ??
    snapshotInterruptedAttemptId(snapshot) ??
    (safety?.durableBinding === "active" && safety.replayable === true ? deps.bindUpdateCohort?.(snapshot) : undefined);
  if (!held && pending.length && safety?.durableBinding === "none" && safety.replayable === true && !attemptId) {
    return { decision: pendingOnly };
  }
  const verdict = !held && attemptId ? deps.judgeInterruptedAttempt?.({ attemptId }) : undefined;
  if (verdict?.kind === "resume") {
    // Only the host's replay-safe original cohort may be delivered as-is.
    // Otherwise send a new reconciliation turn and keep the original out.
    if (
      pending.length &&
      safety?.replayable === true &&
      verdict.attempt.metadata?.toolEffectFence === "host_write_ahead" &&
      !verdict.attempt.startedTool &&
      !verdict.attempt.materializedOutput &&
      !verdict.attempt.metadata?.inputMutated
    ) {
      return { decision: pendingOnly, updateCohortIds: currentIds };
    }
    return {
      decision: { mode: "verify_continue", publish: true, reason: "verify_continue" },
      authority: verdict.authority,
      excludePendingIds: currentIds,
    };
  }
  if (
    (safety?.replayable === false || currentIds.length > 0) &&
    pending.some((message) => !message.pendingId || !currentIds.includes(message.pendingId))
  ) {
    return { decision: pendingOnly, excludePendingIds: currentIds };
  }
  if (held && pending.length && !currentIds.length) {
    log.warn("Retaining ambiguous update input without physical turn IDs", {
      sessionKey: snapshot.sessionKey,
      restartEpoch: snapshot.restartEpoch,
    });
  }
  if (!held && !attemptId && pending.length && safety?.durableBinding === "active" && safety.replayable === true) {
    return { decision: { mode: "skip", publish: false, reason: "authority_unreadable" } };
  }
  if (verdict?.kind === "notice" && verdict.fenceReason !== "resume_loop") {
    return { decision: { mode: "skip", publish: false, reason: verdict.fenceReason } };
  }
  return null;
}

function restartPublicationId(kind: "loop-notice" | "pending", epoch: string, sessionKey: string, attemptId: string) {
  const digest = createHash("sha256")
    .update(JSON.stringify([epoch, sessionKey, attemptId]))
    .digest("hex");
  return `restart-${kind}-${digest}`;
}

export type DaemonRestartSessionEventOutcome =
  | { status: "skipped_update" }
  | { status: "already_delivered" }
  | { status: "skipped_closed_run" }
  | { status: "skipped_terminal_task" }
  | { status: "paused" }
  /** Every queued input was a credential hold past its deadline: nothing to deliver. */
  | { status: "skipped_expired" }
  | {
      status: "delivered" | "receipt_pending";
      deliveryKind: DaemonRestartDeliveryKind;
      decision: CrashRecoveryRestartResumeDecision;
    }
  | {
      /** Only one of a loop notice and its queued successor was published. */
      status: "partial";
      /** Set when the queue publication itself failed after the notice. */
      mayHaveRun?: boolean;
      deliveryKind: DaemonRestartDeliveryKind;
      decision: CrashRecoveryRestartResumeDecision;
    }
  | {
      status: "failed";
      mayHaveRun: boolean;
      deliveryKind: DaemonRestartDeliveryKind;
      decision: CrashRecoveryRestartResumeDecision;
    };

/**
 * Deliver the post-restart event for one session. A fenced resume still
 * produces a notice, and the delivery ledger records only what was actually
 * published, tagged with whether it was a resume or a notice.
 */
export async function deliverDaemonRestartSessionEvent(
  input: DaemonRestartSessionEventInput,
  deps: DaemonRestartSessionEventDeps,
): Promise<DaemonRestartSessionEventOutcome> {
  const outcome = await deliverRestartEventOnce(input, deps);
  if (outcome.status !== "partial" || !input.snapshot) return outcome;
  // Only retry from a fresh eligible snapshot with a receipt for the
  // successful publication. A failed receipt write is ambiguous.
  const remaining = deps.reloadEligible?.();
  const attemptId = snapshotInterruptedAttemptId(input.snapshot);
  if (
    !remaining ||
    remaining.sessionKey !== input.sessionKey ||
    remaining.restartEpoch !== input.restartEpoch ||
    !attemptId ||
    snapshotInterruptedAttemptId(remaining) !== attemptId ||
    (remaining.metadata?.loopNoticePendingFor !== attemptId && remaining.metadata?.loopNoticeDeliveredFor !== attemptId)
  )
    return outcome;
  return deliverRestartEventOnce({ ...input, snapshot: remaining }, deps);
}

async function deliverRestartEventOnce(
  input: DaemonRestartSessionEventInput,
  deps: DaemonRestartSessionEventDeps,
): Promise<DaemonRestartSessionEventOutcome> {
  const { restartEpoch, sessionName, sessionKey, kind, snapshot } = input;
  const logContext = { restartEpoch, restartReason: input.reason, sessionName, sessionKey, kind };

  const queueDelivered = deps.hasDelivery(restartEpoch, sessionKey);
  const attemptId = snapshotInterruptedAttemptId(snapshot);
  // A successor can already have started. Preserve the original notice verdict
  // without judging the superseded attempt again or authorizing another resume.
  const retryNotice =
    !input.plannedUpdate &&
    queueDelivered &&
    input.snapshotEligible !== false &&
    snapshot?.restartEpoch === restartEpoch &&
    snapshot.sessionKey === sessionKey &&
    attemptId &&
    snapshot.metadata?.loopNoticePendingFor === attemptId &&
    snapshot.metadata.loopNoticeDeliveredFor !== attemptId;
  if (queueDelivered && !retryNotice) {
    log.info("Restart resume event already delivered", logContext);
    return { status: "already_delivered" };
  }

  if (
    snapshot?.restartEpoch === restartEpoch &&
    snapshot.sessionKey === sessionKey &&
    input.snapshotEligible !== false &&
    retainReassignedSnapshot(restartEpoch, sessionKey, snapshot.metadata)
  )
    return { status: "paused" };

  const contactsOnly = () =>
    input.snapshotEligible !== false &&
    !retryNotice &&
    !!snapshot?.pendingMessageCount &&
    hasClosedRunContacts(sessionKey, restartEpoch, snapshot.metadata?.automationChildRunId);
  const producerRejected = !restartRunAllowed(sessionKey, snapshot?.metadata);
  if (producerRejected && !contactsOnly()) return { status: "skipped_closed_run" };
  const producer = runAtKey(sessionKey);
  const runId = producer?.status === "open" ? producer.id : undefined;

  if (deps.isTerminalTaskSession(sessionName, snapshot)) {
    log.info("Skipping restart resume event for terminal task session", {
      ...logContext,
      taskBarrierTaskId: cleanString(snapshot?.metadata?.currentTaskBarrierTaskId) ?? null,
    });
    return { status: "skipped_terminal_task" };
  }

  // A mixed snapshot cannot be represented by one continuation. Transfer ownership once,
  // without claiming a channel delivery or synthesizing a new turn for an interrupted attempt.
  if (
    reconcilePausedSnapshot(
      restartEpoch,
      sessionKey,
      () =>
        input.snapshotEligible === false || !snapshot?.pendingMessageCount
          ? []
          : dbGetDaemonRestartPendingMessages(restartEpoch, sessionKey),
      snapshot?.metadata?.currentTurnPendingIds,
      snapshot?.metadata?.currentTurnHandedOff,
    )
  )
    return { status: "paused" };

  let decision = resolveCrashRecoveryRestartResumeDecision({
    metadata: snapshot?.metadata,
    snapshotPresent: Boolean(snapshot),
    snapshotEligible: input.snapshotEligible ?? true,
    pendingMessageCount: snapshot?.pendingMessageCount,
  });
  let evidence: string[] = [];
  const snapshotAuthority = restoreRestartTurnAuthority(snapshot?.metadata?.[RESTART_TURN_AUTHORITY_METADATA_KEY]);
  let authority: RestartTurnAuthorityFields | undefined;
  let loopNoticeAttemptId: string | undefined;
  const interruptedAttemptId =
    !input.plannedUpdate && (decision.reason === "unsafe_snapshot" || decision.reason === "pending_only")
      ? attemptId
      : undefined;
  let excludePendingIds: string[] | undefined;
  let updateCohortIds: string[] | undefined;
  if (input.plannedUpdate) {
    const plan = planUpdateSnapshot(input, deps);
    // Even a successor with its own authority reclaims the same runtime
    // context slot. Keep it in SQLite until the original caller is settled.
    if (hasOpenTurnApprovalForSession(sessionKey, Date.now())) {
      if (eligibleUpdateSnapshot(input, deps)) dbObserveUpdateApproval(restartEpoch, sessionKey);
      // The approval can open after judgment. Recompute with the hold in
      // force so even a previously replayable cohort stays excluded.
      const held = planUpdateSnapshot({ ...input, updateHeld: true }, deps);
      if (held?.decision.mode === "pending_only")
        dbDeferUpdateQueue(restartEpoch, sessionKey, held.excludePendingIds ?? []);
      log.info("Skipping planned update delivery", {
        ...logContext,
        reason: "approval_pending",
        queueDeferred: held?.decision.mode === "pending_only",
      });
      return { status: "skipped_update" };
    }
    if (!plan) {
      const meta = snapshot?.metadata;
      const reason = !eligibleUpdateSnapshot(input, deps)
        ? "ineligible_snapshot"
        : input.updateHeld || meta?.updateHold || meta?.pendingAbort || meta?.currentTurnSuperseded
          ? "held"
          : meta?.crashRecoveryTerminalStatus
            ? "terminal"
            : meta?.turnActive !== true
              ? "idle"
              : "no_eligible_input";
      log.info("Skipping planned update delivery", { ...logContext, reason });
      return { status: "skipped_update" };
    }
    decision = plan.decision;
    authority = plan.authority;
    excludePendingIds = plan.excludePendingIds;
    updateCohortIds = plan.updateCohortIds;
  } else if (producerRejected) {
    decision = { mode: "pending_only", publish: true, reason: "pending_only" };
  } else if (retryNotice) {
    decision = { mode: "skip", publish: false, reason: "resume_loop" };
    loopNoticeAttemptId = attemptId;
  } else if (interruptedAttemptId && deps.judgeInterruptedAttempt) {
    const verdict = deps.judgeInterruptedAttempt({ attemptId: interruptedAttemptId });
    log.info("Restart snapshot interrupted attempt verdict", {
      ...logContext,
      attemptId: interruptedAttemptId,
      verdict: verdict.kind === "skip" ? `skip:${verdict.reason}` : verdict.kind,
    });
    if (verdict.kind === "resume") {
      decision = { mode: "verify_continue", publish: true, reason: "verify_continue" };
      evidence = describeUnsafeSnapshotEvidence(snapshot?.metadata);
      authority = verdict.authority;
    } else if (verdict.kind === "notice" && !decision.publish) {
      decision = { mode: "skip", publish: false, reason: verdict.fenceReason };
    } else if (verdict.kind === "notice" && verdict.fenceReason === "resume_loop" && decision.mode === "pending_only") {
      loopNoticeAttemptId = interruptedAttemptId;
    }
  }
  if (decision.mode === "continue") {
    // A continuation carries the interrupted turn's own authority envelope. A
    // snapshot without a readable one (written before this release, or
    // malformed) never continues the turn: its durable queued messages, which
    // carry their own envelopes, are still redelivered (`pending_only`), and
    // only a snapshot with nothing queued becomes a notice.
    if (snapshotAuthority.ok) {
      authority = snapshotAuthority.authority;
    } else if ((snapshot?.pendingMessageCount ?? 0) > 0) {
      decision = { mode: "pending_only", publish: true, reason: "pending_only" };
    } else {
      decision = { mode: "skip", publish: false, reason: snapshotAuthority.reason };
    }
  } else if (decision.mode !== "verify_continue" && snapshotAuthority.ok) {
    authority = snapshotAuthority.authority;
  }
  // B26: the boot drops credential holds already past their deadline before it
  // publishes. A hold that expires later is dropped by the dispatcher, which then
  // gives the restart's task report back to the native wake.
  const holdsJudgedAt = deps.now?.() ?? Date.now();
  let queueOnlyExpired = false;
  if (decision.publish && (snapshot?.pendingMessageCount ?? 0) > 0) {
    const queued = readRestartPendingMessages(restartEpoch, sessionKey, excludePendingIds);
    const expired = queued.filter((message) =>
      credentialHoldExpired({ ...message, credentialAdmittedAt: undefined }, holdsJudgedAt),
    );
    if (expired.length) {
      excludePendingIds = [
        ...(excludePendingIds ?? []),
        ...expired.flatMap((message) => (message.pendingId ? [message.pendingId] : [])),
      ];
      queueOnlyExpired = decision.mode === "pending_only" && expired.length === queued.length;
      deps.notifyExpiredHolds?.(sessionName, expired);
      // Earlier restarts that restored these holds took the report through their receipts; with the holds gone,
      // those reports go back to this boot's native recovery, unless another queued input still owes them (B26.3).
      // A surviving input owes the epochs it was restored for, held or ordinary, and so does each folded part of a
      // composed atom: the same rule the dispatcher applies when a hold expires later (COR-N2).
      // An input of the session's current generation still waiting in the pause owes its restarts too: their reports stay
      // with the epochs until it runs or expires, as in the dispatcher (CDX-B26.3 of 18eddae).
      // The reads below are inside the try: a read that fails gives nothing back, and the report stays with its epoch
      // (COR-N3 of 6f17a10).
      try {
        const stillOwed = new Set([
          ...queued.filter((m) => !expired.includes(m)).flatMap(restartEpochsOwedBy),
          ...pausedRestartEpochsOwed(sessionKey),
          // A released input already back in this process's memory (it waits for a credential again, or runs) owes
          // them too, though it is neither in the snapshot nor waiting in the pause (CDX-B26.3 of 0f649a8, order A).
          ...(deps.liveRestartEpochsOwed?.(sessionKey) ?? []),
          // A released input between the pause and memory still owes its restarts (N1 of 91e182e).
          ...releasedRestartEpochsInFlight(sessionKey),
        ]);
        reopenRestartReports({
          sessionKey,
          // An epoch whose turn the provider already ran delivered its report: it never reopens (B26.3).
          restartEpochs: expired
            .flatMap(restoredRestartEpochs)
            .filter((epoch) => !stillOwed.has(epoch) && !restartEpochTakenByProvider(sessionKey, epoch)),
          currentEpoch: restartEpoch,
        });
      } catch (error) {
        log.error("Could not give an expired hold's earlier restart report back", { ...logContext, error });
      }
    }
  }
  const runtimeProvider = snapshot?.runtimeProvider as RuntimeProviderId | undefined;
  const source = deps.resolveSource(snapshot);
  let noticePending = false;
  let noticeDelivered = !!loopNoticeAttemptId && snapshot?.metadata?.loopNoticeDeliveredFor === loopNoticeAttemptId;
  if (loopNoticeAttemptId && !noticeDelivered) {
    const notice = buildDaemonRestartNoticePrompt({
      restartEpoch,
      reason: input.reason,
      sessionKey,
      fenceReason: "resume_loop",
      snapshotMetadata: snapshot?.metadata,
      runtimeProvider,
      resumedSessionNames: input.resumedSessionNames,
    });
    if (runId) notice._automationChildRunId = runId;
    const messageId = restartPublicationId("loop-notice", restartEpoch, sessionKey, loopNoticeAttemptId);
    const noticeContext = { ...logContext, loopNoticeAttemptId };
    try {
      await deps.publish(sessionName, withRestartTurnAuthority(notice, authority, source), "resume_loop", {
        messageId,
        separateNotice: true,
      });
      noticeDelivered = true;
    } catch (error) {
      noticePending = true;
      log.error("Failed to publish restart loop notice", { ...noticeContext, error });
    }
    if (noticeDelivered) {
      try {
        const recorded = deps.markDelivered({
          restartEpoch,
          sessionKey,
          sessionName,
          deliveryKind: "notice",
          decisionReason: "resume_loop",
          separateNoticeAttemptId: loopNoticeAttemptId,
        });
        if (recorded === false) log.warn("Restart loop notice published but no snapshot row changed", noticeContext);
      } catch (error) {
        log.error("Restart loop notice published but its receipt write failed", { ...noticeContext, error });
      }
    }
    if (retryNotice) return { status: noticeDelivered ? "delivered" : "partial", deliveryKind: "notice", decision };
  }
  if (queueOnlyExpired) {
    // Nothing deliverable: no resume, no receipt, so lost tasks keep their own wake.
    log.info("Restart queue held only expired credential holds; not waking the session", logContext);
    return { status: "skipped_expired" };
  }
  let deliveryKind: DaemonRestartDeliveryKind;
  let payload: DaemonRestartPrompt;
  if (decision.publish) {
    deliveryKind = "resume";
    payload = buildDaemonRestartResumePrompt({
      restartEpoch,
      reason: input.reason,
      sessionKey,
      mode: decision.mode,
      plannedUpdate: input.plannedUpdate,
      excludePendingIds,
      updateCohortIds,
      runtimeProvider,
      evidence,
      taskBarrierTaskId: cleanString(snapshot?.metadata?.currentTaskBarrierTaskId),
    });
  } else {
    deliveryKind = "notice";
    log.warn("Restart resume fenced by crash recovery; delivering restart notice instead", {
      ...logContext,
      fenceReason: decision.reason,
    });
    payload = buildDaemonRestartNoticePrompt({
      restartEpoch,
      reason: input.reason,
      sessionKey,
      fenceReason: decision.reason,
      snapshotMetadata: snapshot?.metadata,
      runtimeProvider,
      resumedSessionNames: input.resumedSessionNames,
    });
  }

  if (!restartRunAllowed(sessionKey, snapshot?.metadata)) {
    if (!contactsOnly()) return { status: "skipped_closed_run" };
    decision = { mode: "pending_only", publish: true, reason: "pending_only" };
    deliveryKind = "resume";
    payload = buildDaemonRestartResumePrompt({
      restartEpoch,
      reason: input.reason,
      sessionKey,
      mode: "pending_only",
      runtimeProvider,
      plannedUpdate: input.plannedUpdate,
      excludePendingIds,
      updateCohortIds,
    });
  } else {
    payload = withRestartTurnAuthority(payload, authority, source);
    if (runId) payload._automationChildRunId = runId;
  }

  const eventContext = { ...logContext, deliveryKind, decisionReason: decision.reason };
  try {
    log.info(deliveryKind === "resume" ? "Publishing restart resume event" : "Publishing restart notice", {
      ...eventContext,
      sourceActorType: source?.actorType ?? null,
      sourceContactId: source?.contactId ?? null,
    });
    // After an ambiguous ACK the stream can already contain the queue.
    // A successor starting may change the verdict before the second pass.
    if (interruptedAttemptId && decision.mode === "pending_only") {
      await deps.publish(sessionName, payload, decision.reason, {
        messageId: restartPublicationId("pending", restartEpoch, sessionKey, interruptedAttemptId),
      });
    } else {
      await deps.publish(sessionName, payload, decision.reason);
    }
  } catch (error) {
    log.error("Failed to publish restart event; leaving it unrecorded", { ...eventContext, error });
    const mayHaveRun = (error as { mayHaveRun?: boolean } | null)?.mayHaveRun !== false;
    if (noticeDelivered) return { status: "partial", deliveryKind, decision, mayHaveRun };
    return { status: "failed", deliveryKind, decision, mayHaveRun };
  }

  try {
    deps.markDelivered({
      restartEpoch,
      sessionKey,
      sessionName,
      deliveryKind,
      decisionReason: decision.reason,
      ...(noticePending ? { pendingNoticeAttemptId: loopNoticeAttemptId } : {}),
    });
  } catch (error) {
    log.error("Restart event published but its delivery record failed", { ...eventContext, error });
    return { status: "receipt_pending", deliveryKind, decision };
  }
  log.info(deliveryKind === "resume" ? "Restart resume event published" : "Restart notice published", eventContext);
  return { status: noticePending ? "partial" : "delivered", deliveryKind, decision };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function cleanString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}
