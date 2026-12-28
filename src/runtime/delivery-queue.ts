import { acceptsRunInput, commitRestartContacts, restartContactConsumed } from "../automation/run-admission.js";
import { transferBootstrapNotes } from "./start-admission-inbox.js";
import { markRestartTaskReportDelivered } from "./restart-background-tasks.js";
import {
  claimRestartHandoffs,
  registerRestartHandoff,
  isRestartHandoffHeldBy,
  isRestartHandoffTaken,
  isRestartInputConsumed,
  releaseRestartHandoffs,
} from "./restart-handoff.js";
import { getSession, getSessionByName } from "../router/sessions.js";
import { saveMessage } from "../db.js";
import { recordLocalInboxSystemEvent } from "../inbox/local-db.js";
import { isCurrentTaskDispatch } from "../tasks/dispatch-validity.js";
import {
  holdPausedAtom,
  remainingQueueParts,
  restoreQueuePart,
  retainChangedOwner,
  retainReleasedInput,
} from "./work-pause.js";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { type ApprovalRequestType, openApprovalRequestTypesForCaller } from "../approval/store.js";
import { DEFAULT_DELIVERY_BARRIER, type DeliveryBarrier } from "../delivery-barriers.js";
import {
  dbGetContext,
  dbGetContextByKey,
  dbClaimRestartHeldInputs,
  getDb,
  dbRestartHeldInputClaimed,
} from "../router/router-db.js";
import { recordRuntimeTraceEvent, type RuntimeTraceTurnStartResult } from "../session-trace/runtime-trace.js";
import { dbHasActiveTaskForSession } from "../tasks/task-db.js";
import { triggerAuthorityLendsOwner } from "../triggers/authority.js";
import { SESSION_CLONE_SEED_CONTEXT_KIND } from "../sessions/clone-seed-turn.js";
import { logger } from "../utils/logger.js";
import {
  bindQueueOwner,
  getReplayablePendingRuntimeMessages,
  matchesRestoredOwner,
  queueAgentOf,
  markUnhandedAfterFailure,
  restartEpochsOfInput,
  type RuntimeHostStreamingSession,
  type RuntimeMessageTarget,
  type RuntimeUserMessage,
} from "./host-session.js";
import {
  restartContact,
  inheritedContact,
  bootstrapBinding,
  recoveryTarget,
  parentWakeReceipt,
  resolveNativeWake,
  releasedInput,
  boundNotes,
  heldCommands,
  heldNoteId,
  CancelledBootstrapInput,
  retainedSupplement,
  type MessageActorMetadata,
  type RaviCommandPromptMetadata,
  type RuntimeLaunchPrompt,
} from "./message-types.js";

import {
  combineSessionSurfacePromptContents,
  resolvePersistedUserText,
  resolveRuntimePromptText,
} from "./session-surface-hint.js";
import type { RuntimePromptMessage } from "./types.js";
import {
  findRuntimeRestartNotice,
  neutralizeForgedRuntimeNotice,
  type PendingRuntimeRestartNotice,
  type RuntimeRestartNotices,
  withRuntimeRestartNoticeAppended,
} from "./restart-notice.js";
import { isSameRuntimeTurnSurface, runtimeTurnSurfaceKey } from "./turn-surface.js";
import {
  isScheduledProviderCapacityRetry,
  PROVIDER_CAPACITY_EXHAUSTED_MESSAGE,
  PROVIDER_CAPACITY_EXHAUSTED_REASON,
  PROVIDER_CAPACITY_MAX_ELAPSED_MS,
} from "./provider-capacity-retry.js";
import { classifyTurnProvenance } from "./turn-provenance.js";
import { resolveRuntimeTurnOrigin } from "./turn-origin.js";

const log = logger.child("runtime:delivery-queue");

export interface RuntimePromptDeliveryMessage extends Partial<Omit<RuntimeLaunchPrompt, "prompt">> {
  prompt: string;
  deliveryBarrier?: DeliveryBarrier;
  taskBarrierTaskId?: string;
  commands?: RaviCommandPromptMetadata[];
}

/**
 * Barreira efetiva de uma mensagem que chega a uma sessão.
 *
 * Aviso de sistema (retorno de thread, alerta de saúde, handoff) nunca corta o
 * turno em curso: sem barreira explícita, ele espera a resposta terminar. Antes,
 * o retorno `thread.closed` e o alerta `thread.attention` saíam com `after_tool`,
 * o runtime abortava a ferramenta seguinte e o modelo recebia "the user doesn't
 * want to proceed", sem que pessoa alguma tivesse recusado nada (24/11).
 * Só quem pede explicitamente (`deliveryBarrierSource: "explicit"`) pode
 * interromper; mensagem de pessoa segue com o padrão `after_tool`.
 */
export function getRuntimePromptDeliveryBarrier(prompt: RuntimePromptDeliveryMessage): DeliveryBarrier {
  const barrier = prompt.deliveryBarrier ?? DEFAULT_DELIVERY_BARRIER;
  if (isSystemNotice(prompt) && prompt.deliveryBarrierSource !== "explicit" && interruptsTurn(barrier)) {
    return "after_response";
  }
  return barrier;
}

function isSystemNotice(prompt: RuntimePromptDeliveryMessage): boolean {
  return prompt.source?.actorType === "system";
}

function interruptsTurn(barrier: DeliveryBarrier): boolean {
  return barrier === "immediate_interrupt" || barrier === "after_tool";
}

export function createQueuedRuntimeUserMessage(prompt: RuntimePromptDeliveryMessage): RuntimeUserMessage {
  return {
    type: "user",
    message: { role: "user", content: resolveRuntimePromptText(prompt) },
    session_id: "",
    parent_tool_use_id: null,
    deliveryBarrier: getRuntimePromptDeliveryBarrier(prompt),
    deliveryBarrierSource: prompt.deliveryBarrierSource,
    taskBarrierTaskId: prompt.taskBarrierTaskId,
    commands: prompt.commands,
    ...(prompt[heldCommands] ? { heldCommands: prompt[heldCommands] } : {}),
    launchPrompt: cloneRuntimeLaunchPrompt(prompt),
    ...(prompt[restartContact] ? { [restartContact]: prompt[restartContact] } : {}),
    ...(prompt[boundNotes]
      ? {
          noteParts: prompt[boundNotes].parts,
          refreshBoundNotes: prompt[boundNotes].refresh,
          boundNotes: prompt[boundNotes].notes.map(
            ({ prompt, source, context, commands, [heldNoteId]: inboxId, [bootstrapBinding]: binding }) => ({
              inboxId,
              rootReceipt: binding?.dependency,
              prompt,
              source,
              context,
              commands,
            }),
          ),
        }
      : {}),
    ...(prompt[retainedSupplement] ? { retainedSupplement: true as const } : {}),
    ...(prompt[releasedInput] && {
      queueOwner: prompt[releasedInput].owner,
      pauseReceipt: prompt[releasedInput].receipt,
      ...(prompt[releasedInput].recoveryNotice && { recoveryNotice: true as const }),
    }),
    pendingId:
      prompt[releasedInput]?.pendingId ??
      prompt[bootstrapBinding]?.receipt ??
      prompt._workRetry?.pendingId ??
      prompt[restartContact]?.pendingId ??
      prompt[inheritedContact]?.pendingId ??
      // The restart handoff ledger keys on this ID, so it must not repeat inside a session.
      randomUUID().replaceAll("-", "").slice(0, 12),
    ...(prompt._workRetry
      ? {
          providerCapacityRetry: { ...prompt._workRetry.state },
          clientMessageId: prompt._workRetry.clientMessageId,
          replay: false,
        }
      : {}),
    // A paused input released later keeps the time it first queued (B25).
    queuedAt: prompt._workOriginal?.queuedAt ?? Date.now(),
    // A released credential wait keeps its deadline and the restarts it owes: waiting again counts from them (B25).
    ...(prompt._workOriginal?.credentialDeadline !== undefined
      ? { credentialHeld: true as const, credentialDeadline: prompt._workOriginal.credentialDeadline }
      : {}),
    // A start confirmed before the deadline keeps its grace on the start's own atom too, so its first pull judges it
    // as the release did (B1 of c4f0ee1).
    ...(prompt._workOriginal?.credentialDeadline !== undefined &&
    prompt._workOriginal.credentialAdmittedAt !== undefined
      ? { credentialAdmittedAt: prompt._workOriginal.credentialAdmittedAt }
      : {}),
    ...(prompt._workOriginal?.restartEpochs?.length
      ? { earlierRestartEpochs: [...prompt._workOriginal.restartEpochs] }
      : {}),
  };
}

/** Who a turn acts for: what turn-scoped authority is derived from, apart from `source`. */
export type RuntimeTurnAuthorityEnvelope = Pick<
  RuntimeLaunchPrompt,
  | "context"
  | "_bridgeTurnId"
  | "_approvalSource"
  | "_turnOrigin"
  | "_heartbeat"
  | "_cron"
  | "_jobId"
  | "_cronRunId"
  | "_cronReplyExpected"
  | "_cronReplyMissing"
  | "_cronAuthority"
  | "_trigger"
  | "_triggerId"
  | "_triggerAuthority"
  | "_sessionFollowup"
  | "_sessionFollowupCadenceId"
  | "_sessionFollowupRunId"
  | "_mcpCall"
  | "_operatorPrivateReader"
>;

/**
 * Copy the authority envelope of a turn so a host-made continuation of that
 * same turn (inactivity or context recovery) acts for the same actor. Without
 * it the continuation carries the chat surface but no actor, resolves as
 * `missing_contact` and runs with zero capabilities.
 */
export function pickRuntimeTurnAuthorityEnvelope(
  prompt: Partial<RuntimeLaunchPrompt> | null | undefined,
): RuntimeTurnAuthorityEnvelope {
  if (!prompt) return {};
  const envelope: RuntimeTurnAuthorityEnvelope = {};
  if (prompt._bridgeTurnId) envelope._bridgeTurnId = prompt._bridgeTurnId;
  if (prompt.context) envelope.context = { ...prompt.context };
  if (prompt._approvalSource) envelope._approvalSource = { ...prompt._approvalSource };
  if (prompt._turnOrigin) envelope._turnOrigin = prompt._turnOrigin;
  if (prompt._heartbeat) envelope._heartbeat = prompt._heartbeat;
  if (prompt._cron) {
    envelope._cron = prompt._cron;
    if (prompt._jobId) envelope._jobId = prompt._jobId;
    if (prompt._cronRunId) envelope._cronRunId = prompt._cronRunId;
    if (prompt._cronReplyExpected) envelope._cronReplyExpected = true;
    if (prompt._cronReplyMissing) envelope._cronReplyMissing = true;
    if (prompt._cronAuthority) envelope._cronAuthority = { ...prompt._cronAuthority };
  }
  if (prompt._trigger) {
    envelope._trigger = prompt._trigger;
    if (prompt._triggerId) envelope._triggerId = prompt._triggerId;
    if (prompt._triggerAuthority) envelope._triggerAuthority = { ...prompt._triggerAuthority };
  }
  if (prompt._sessionFollowup) {
    envelope._sessionFollowup = prompt._sessionFollowup;
    if (prompt._sessionFollowupCadenceId) envelope._sessionFollowupCadenceId = prompt._sessionFollowupCadenceId;
    if (prompt._sessionFollowupRunId) envelope._sessionFollowupRunId = prompt._sessionFollowupRunId;
  }
  if (prompt._mcpCall) envelope._mcpCall = { ...prompt._mcpCall };
  // Who reads the answer: the operator alone sees a failed turn's cause (set only by the dispatcher).
  if (prompt._operatorPrivateReader === true) envelope._operatorPrivateReader = true;
  return envelope;
}

export function hasIsolatedRuntimeTurnEnvelope(
  prompt:
    | Pick<
        RuntimeLaunchPrompt,
        | "_channelBackend"
        | "_turnOrigin"
        | "_cronRunId"
        | "_triggerAuthority"
        | "_observationNotice"
        | "_daemonRestartResume"
        | "_taskAssigneeInput"
        | "_taskAssignmentId"
      >
    | null
    | undefined,
): boolean {
  return (
    prompt?._daemonRestartResume?.updateContinuation === true ||
    prompt?._taskAssigneeInput !== undefined ||
    prompt?._taskAssignmentId !== undefined ||
    prompt?._channelBackend !== undefined ||
    prompt?._turnOrigin !== undefined ||
    prompt?._cronRunId !== undefined ||
    // An observation notice is its own turn: batched with a person's message, the turn would take
    // one provenance for both (observer turns emit no observation events).
    prompt?._observationNotice !== undefined ||
    // A loop notice must never lend its stop instruction to an independent successor.
    prompt?._daemonRestartResume?.noticeOnly === true ||
    // A trigger fire that lends its owner's authority: no other prompt's text may share its turn.
    triggerAuthorityLendsOwner(prompt?._triggerAuthority)
  );
}

/**
 * A trigger's owner snapshot belongs to the one fire it was published with.
 * Isolation keeps such a fire alone in its turn; should prompts be folded
 * together anyway, the folded turn carries nobody's authority.
 */
export function withoutSharedTriggerAuthority<T extends Pick<RuntimeLaunchPrompt, "_triggerAuthority">>(
  prompt: T,
  foldedPromptCount: number,
): T {
  return foldedPromptCount <= 1 ? prompt : withoutTriggerAuthority(prompt);
}

/** The same prompt with no trigger owner: for text that is not the fire's own. */
export function withoutTriggerAuthority<T extends Pick<RuntimeLaunchPrompt, "_triggerAuthority">>(prompt: T): T {
  if (prompt._triggerAuthority === undefined) return prompt;
  const { _triggerAuthority: _dropped, ...rest } = prompt;
  return rest as T;
}

export interface RuntimeInterruptSuccessorPreparation {
  message: RuntimeUserMessage;
  coalescedMessages: RuntimeUserMessage[];
}

/**
 * Prepare the first releasable successor for an intentional interrupt.
 * Compatible human channel prompts at the front of that lane are folded into
 * one input in their original order so they are neither lost nor replayed
 * later as stale work.
 */
export function prepareRuntimeInterruptSuccessor(
  sessionName: string,
  session: RuntimeHostStreamingSession,
): RuntimeInterruptSuccessorPreparation | null {
  if (session.currentTurnSuperseded || session.interrupted) return null;
  const activePendingIds = new Set(session.currentTurnPendingIds ?? []);
  if (activePendingIds.size === 0) return null;
  // Supersession cannot fold a supplement, note carrier or pending
  // restart receipt into the successor before acknowledgement.
  if (
    session.currentTurnProviderAcknowledged !== true &&
    session.pendingMessages.some(
      (message) =>
        (message.retainedSupplement || message.boundNotes?.length || hasPendingRestartReceipt(message)) &&
        message.pendingId &&
        activePendingIds.has(message.pendingId),
    )
  )
    return null;

  const successors = session.pendingMessages.filter(
    (message) => !message.pendingId || !activePendingIds.has(message.pendingId),
  );
  const activeSource =
    session.currentSource ??
    session.pendingMessages.find(
      (message) => message.pendingId !== undefined && activePendingIds.has(message.pendingId),
    )?.launchPrompt?.source ??
    (session.suppressChatEmit ? undefined : session.currentReplyTarget);
  const nextSource = successors[0]?.launchPrompt?.source;
  // An unfinished request must finish on its bound chat before another surface
  // enters the shared transcript. Switching turns early lets the provider answer
  // the old request under the next chat's reply target. Keep FIFO at this boundary;
  // later same-surface input must not jump past a different queued surface.
  if (!isSameRuntimeTurnSurface(activeSource, nextSource)) return null;
  const nextSurfaceIndex = successors.findIndex(
    (message) => !isSameRuntimeTurnSurface(nextSource, message.launchPrompt?.source),
  );
  const sameSurfaceSuccessors = nextSurfaceIndex < 0 ? successors : successors.slice(0, nextSurfaceIndex);
  const eligible = throughFirstSupplement(sessionName, sameSurfaceSuccessors).filter(
    (message) =>
      !isRestartInputTaken(session, message) &&
      shouldInterruptRuntimeForIncoming(
        sessionName,
        session,
        message.deliveryBarrier ?? DEFAULT_DELIVERY_BARRIER,
        message.taskBarrierTaskId,
      ).interrupt,
  );
  if (eligible.length === 0) return null;

  // Preserve FIFO across different actors and authority envelopes. A burst of
  // compatible channel messages at the front of the releasable lane can share
  // one physical provider turn, with the newest envelope owning that turn.
  const prioritized = prioritizeHumanRuntimeMessages(eligible);
  const firstEligible = prioritized[0];
  if (!firstEligible) return null;
  // A restored successor must keep its own envelope and therefore cannot
  // carry an unacknowledged input forward. Leave both queued.
  if (!session.currentTurnProviderAcknowledged && hasPendingRestartReceipt(firstEligible)) return null;
  const compatibilityKey =
    firstEligible.retainedSupplement || firstEligible.boundNotes
      ? null
      : channelSteeringCompatibilityKey(firstEligible);
  const cohort = [firstEligible];
  if (compatibilityKey) {
    for (const candidate of prioritized.slice(1)) {
      if (
        candidate.retainedSupplement ||
        candidate.boundNotes ||
        isRestartInputTaken(session, candidate) ||
        channelSteeringCompatibilityKey(candidate) !== compatibilityKey
      )
        break;
      cohort.push(candidate);
    }
  }

  const interrupting = cohort[cohort.length - 1];
  if (!interrupting?.pendingId) return null;

  // Superseding a turn drops its own input from replay on the assumption that the provider already has it.
  // Until the provider emitted any event for that turn nothing proves it does: a message sent right before
  // another one was lost when the second interrupted the first. Carry the unacknowledged input forward
  // ahead of the successor, as long as it is the same compatible channel stream.
  // A restored input is also unacknowledged until the provider took it in the sense of the ledger (an event that
  // proves consumption): any other event, like the start signal of the session, marks the turn acknowledged for
  // this decision but leaves the input without a receipt, and an input dropped from the successor then is in no
  // snapshot the next stop saves.
  // The in-memory fact that the provider took the turn wins over a held claim: a refused receipt write leaves the
  // claim in place, but the input is not owed to the provider again.
  const stillOwedToRestart = (message: RuntimeUserMessage) =>
    session.restartTurnTaken !== true &&
    restartInputIds(message).some((id) => isRestartHandoffHeldBy(session.sessionKey, id, session));
  const unacknowledgedActive = !compatibilityKey
    ? []
    : session.pendingMessages.filter(
        (message) =>
          message.pendingId !== undefined &&
          activePendingIds.has(message.pendingId) &&
          (session.currentTurnProviderAcknowledged !== true || stillOwedToRestart(message)) &&
          !message.retainedSupplement &&
          !message.boundNotes &&
          // Handing a message to the provider stamps its delivery id; that does not make it a different stream.
          channelSteeringCompatibilityKey({ ...message, clientMessageId: undefined }) === compatibilityKey,
      );
  const activeCount = session.pendingMessages.filter(
    (message) => message.pendingId !== undefined && activePendingIds.has(message.pendingId),
  ).length;
  if (unacknowledgedActive.length > 0 && unacknowledgedActive.length === activeCount) {
    cohort.unshift(...unacknowledgedActive);
  }

  const merged = mergeRuntimeSteeringCohort(cohort, interrupting);
  // Capture proof while the superseded turn still owns its preparation IDs.
  if (merged.foldedFrom)
    markUnhandedAfterFailure(
      session,
      merged.foldedFrom.filter((part) => part.clientMessageId),
    );
  const cohortSet = new Set(cohort);
  const active = session.pendingMessages.filter(
    (message) => message.pendingId !== undefined && activePendingIds.has(message.pendingId),
  );
  const remaining = session.pendingMessages.filter(
    (message) => !cohortSet.has(message) && (!message.pendingId || !activePendingIds.has(message.pendingId)),
  );
  session.pendingMessages = [...active, merged, ...remaining];

  return {
    message: merged,
    // The carried-forward input still belongs to the interrupted turn, which terminalizes it itself.
    coalescedMessages: cohort.filter((message) => message !== interrupting && !unacknowledgedActive.includes(message)),
  };
}

function cloneRuntimeLaunchPrompt(prompt: RuntimePromptDeliveryMessage): RuntimeLaunchPrompt {
  return {
    ...prompt,
    _workRetry: undefined,
    source: prompt.source ? { ...prompt.source } : undefined,
    context: prompt.context ? { ...prompt.context } : undefined,
    _approvalSource: prompt._approvalSource ? { ...prompt._approvalSource } : undefined,
    commands: prompt.commands ? prompt.commands.map((command) => ({ ...command })) : undefined,
  };
}

/** The marks the host puts on an input it runs again, which its parts inherit when the carrier is folded. */
function hostReplayMarks(message: RuntimeUserMessage): Partial<RuntimeUserMessage> {
  return {
    ...(message.silentTurnReplays !== undefined ? { silentTurnReplays: message.silentTurnReplays } : {}),
    ...(message.retainsInputCohort ? { retainsInputCohort: true } : {}),
  };
}

export function mergeRuntimeSteeringCohort(
  cohort: RuntimeUserMessage[],
  interrupting: RuntimeUserMessage,
): RuntimeUserMessage {
  if (cohort.length <= 1) return interrupting;

  // An input is in the composition once. The carried-forward active input can also be a part of a queued group that
  // folded it before (the group it was interrupted into), and listing both would send its text twice.
  const atoms = cohort.flatMap((message) => (message.foldedFrom?.length ? message.foldedFrom : [message]));
  const taken = new Set<string>();
  const distinct = atoms.filter((atom) => {
    if (!atom.pendingId) return true;
    if (taken.has(atom.pendingId)) return false;
    taken.add(atom.pendingId);
    return true;
  });
  const overlapped = distinct.length < atoms.length;
  const content = (overlapped ? distinct : cohort).map((message) => message.message.content).join("\n\n");
  const folded = cohort
    .filter((message) => message !== interrupting)
    .flatMap((message) => [message.pendingId, ...(message.foldedPendingIds ?? [])])
    .filter((id): id is string => Boolean(id));
  // Keep the parts: a composed text cannot be split, but its inputs can be put back one by one.
  // A host replay marks the carrier; once its parts are folded under a new carrier the mark must stay on them,
  // or each part would be judged as a first delivery of the old attempt.
  const listed = new Set<string>();
  const foldedFrom = cohort
    .flatMap((message) =>
      message.foldedFrom
        ? message.foldedFrom.map((part) => ({ ...part, ...hostReplayMarks(message) }))
        : [{ ...message, foldedPendingIds: undefined }],
    )
    .filter((part) => {
      if (!part.pendingId) return true;
      if (listed.has(part.pendingId)) return false;
      listed.add(part.pendingId);
      return true;
    });
  return {
    ...interrupting,
    foldedFrom,
    foldedPendingIds: [...new Set([...(interrupting.foldedPendingIds ?? []), ...folded])],
    message: {
      ...interrupting.message,
      content,
    },
    launchPrompt: interrupting.launchPrompt
      ? withoutSharedTriggerAuthority(
          {
            ...interrupting.launchPrompt,
            prompt: content,
          },
          cohort.length,
        )
      : undefined,
  };
}

function steeringActorIdentity(metadata: MessageActorMetadata) {
  return {
    actorType: metadata.actorType ?? "",
    contactId: metadata.contactId ?? "",
    actorAgentId: metadata.actorAgentId ?? "",
    automationId: metadata.automationId ?? "",
    platformIdentityId: metadata.platformIdentityId ?? "",
    normalizedSenderId: metadata.normalizedSenderId ?? "",
    rawSenderId: metadata.rawSenderId ?? "",
  };
}

function hasPendingRestartReceipt(message: RuntimeUserMessage): boolean {
  return !!message.restartReceipt && !message.restartReceipt.committed;
}

function channelSteeringCompatibilityKey(message: RuntimeUserMessage): string | null {
  // A folded steering input would lose the restored atom's receipt identity.
  if (message[restartContact]) return null;
  const prompt = message.launchPrompt;
  const backend = prompt?._channelBackend;
  const source = prompt?.source;
  const context = prompt?.context;
  const barrier = message.deliveryBarrier ?? DEFAULT_DELIVERY_BARRIER;
  if (
    // A fold keeps only the newest envelope. Each pending restart receipt
    // must survive until its own pause transfer or provider handoff.
    hasPendingRestartReceipt(message) ||
    message.bootstrapInput ||
    prompt?.[bootstrapBinding] ||
    message.retainedSupplement ||
    prompt?.[retainedSupplement] ||
    !backend ||
    !source ||
    !context ||
    prompt._turnOrigin ||
    message.replay === true ||
    message.clientMessageId ||
    (message.heldCommands?.length ?? 0) > 0 ||
    (message.commands?.length ?? 0) > 0 ||
    (prompt.commands?.length ?? 0) > 0 ||
    context.isEditedMessage === true ||
    context.editedMessageId ||
    context.editEventId ||
    (barrier !== "after_tool" && barrier !== "immediate_interrupt") ||
    message.taskBarrierTaskId ||
    prompt._observation ||
    prompt._heartbeat ||
    prompt._cron ||
    prompt._trigger ||
    prompt._sessionFollowup ||
    prompt._mcpCall ||
    prompt._thread ||
    prompt._resumeStashedMessages ||
    prompt._daemonRestartResume
  ) {
    return null;
  }

  const sourceActor = steeringActorIdentity(source);
  const contextActor = steeringActorIdentity(context);
  if (sourceActor.actorType && contextActor.actorType && sourceActor.actorType !== contextActor.actorType) return null;
  const actorType = sourceActor.actorType || contextActor.actorType || "unknown";
  if (actorType !== "contact" && actorType !== "unknown") return null;
  const principal =
    sourceActor.contactId ||
    contextActor.contactId ||
    sourceActor.platformIdentityId ||
    contextActor.platformIdentityId ||
    sourceActor.normalizedSenderId ||
    contextActor.normalizedSenderId ||
    sourceActor.rawSenderId ||
    contextActor.rawSenderId ||
    context.senderId;
  if (!principal) return null;

  return JSON.stringify({
    barrier,
    agentId: prompt._agentId ?? backend.binding.agentId,
    runtimeProviderId: prompt._runtimeProviderId ?? "",
    runtimeModel: prompt._runtimeModel ?? "",
    backend: {
      protocol: backend.protocol,
      schemaVersion: backend.schemaVersion,
      channelInstanceId: backend.binding.channelInstanceId,
      agentId: backend.binding.agentId,
      chatId: backend.binding.chatId,
      sessionId: backend.binding.sessionId,
      target: backend.target,
    },
    source: {
      channel: source.channel,
      accountId: source.accountId,
      instanceId: source.instanceId ?? "",
      chatId: source.chatId,
      threadId: source.threadId ?? "",
      canonicalChatId: source.canonicalChatId ?? "",
      statusAnchorKind: source.statusAnchorKind ?? "",
      suppressPresence: source.suppressPresence ?? false,
      actor: sourceActor,
    },
    context: {
      channelId: context.channelId,
      accountId: context.accountId,
      instanceId: context.instanceId ?? "",
      chatId: context.chatId,
      canonicalChatId: context.canonicalChatId ?? "",
      senderId: context.senderId,
      isGroup: context.isGroup,
      groupId: context.groupId ?? "",
      actor: contextActor,
    },
    principal,
    approvalSource: prompt._approvalSource
      ? {
          channel: prompt._approvalSource.channel,
          accountId: prompt._approvalSource.accountId,
          instanceId: prompt._approvalSource.instanceId ?? "",
          chatId: prompt._approvalSource.chatId,
          threadId: prompt._approvalSource.threadId ?? "",
          actor: steeringActorIdentity(prompt._approvalSource),
        }
      : null,
  });
}

// A different surface can keep human steering queued until the active turn finishes.
// At that boundary, select the same human lane as normal priority dispatch. Only
// the generator may commit a fold: wake/readiness probes must leave the queue intact.
function foldQueuedHumanSteering(session: RuntimeHostStreamingSession, first: RuntimeUserMessage) {
  const key = freshHumanSteeringKey(first);
  if (!key) return;
  const cohort = [first];
  let bytes = Buffer.byteLength(first.message.content);
  for (const candidate of session.pendingMessages.slice(session.pendingMessages.indexOf(first) + 1)) {
    if (retainsAttemptInput(candidate) || candidate.clientMessageId || candidate.yieldedRequest !== undefined) break;
    // A restored input another turn already holds is not composed with the ones still owed.
    if (isRestartInputTaken(session, candidate)) break;
    const provenance = classifyTurnProvenance({ prompt: candidate.launchPrompt });
    if (
      provenance.background &&
      candidate.deliveryBarrier === "after_response" &&
      !candidate.launchPrompt?._channelBackend &&
      !candidate.heldCommands?.length &&
      !candidate.commands?.length &&
      !candidate.launchPrompt?.commands?.length
    )
      continue;
    if (
      freshHumanSteeringKey(candidate) !== key ||
      candidate.launchPrompt?._operatorPrivateReader !== first.launchPrompt?._operatorPrivateReader ||
      !isDeepStrictEqual(candidate.launchPrompt?._approvalSource, first.launchPrompt?._approvalSource)
    )
      break;
    bytes += 2 + Buffer.byteLength(candidate.message.content);
    if (bytes > MAX_QUEUE_BATCH_BYTES || cohort.length >= MAX_QUEUE_BATCH_MESSAGES) break;
    cohort.push(candidate);
  }
  if (cohort.length < 2) return;

  const newest = cohort.at(-1)!;
  const merged = mergeRuntimeSteeringCohort(cohort, newest);
  // History is visible before dispatch. A previous turn may already have acted
  // on some requests, but reading a row alone never acknowledges it.
  const content = combineSessionSurfacePromptContents(cohort.map((message) => message.message.content));
  merged.message.content =
    content +
    "\n\n[queued messages] These messages waited together in chronological order. Check prior results before acting. Address every outstanding request together and do not repeat completed actions or answers.";
  merged.launchPrompt!._runtimePrompt = merged.message.content;
  const selected = new Set(cohort);
  session.pendingMessages = [merged, ...session.pendingMessages.filter((message) => !selected.has(message))];
  return { merged, older: cohort.slice(0, -1) };
}

function freshHumanSteeringKey(message: RuntimeUserMessage): string | null {
  const prompt = message.launchPrompt;
  if (
    !prompt ||
    !message.pendingId ||
    retainsAttemptInput(message) ||
    message.yieldedRequest !== undefined ||
    message.silentTurnReplays ||
    message.deliveryBarrier !== "after_tool" ||
    classifyTurnProvenance({ prompt }).origin !== "human" ||
    prompt._bridgeTurnId ||
    prompt._taskRuntime ||
    prompt._taskAssignmentId ||
    prompt._decisionDeliveryId ||
    prompt._modelBrokerTurnId ||
    prompt._observationNotice ||
    prompt._triggerAuthority ||
    prompt._cronAuthority ||
    prompt._cliDestination ||
    prompt._correlationId
  )
    return null;
  return channelSteeringCompatibilityKey(message);
}

function isGeneratingText(session: RuntimeHostStreamingSession): boolean {
  return !session.done && session.turnActive && !session.compacting && !session.toolRunning;
}

export function canReleaseRuntimeDeliveryBarrier(
  sessionName: string,
  session: RuntimeHostStreamingSession,
  barrier: DeliveryBarrier,
  taskBarrierTaskId?: string,
  hasActiveTask = dbHasActiveTaskForSession(sessionName, taskBarrierTaskId),
): boolean {
  if (session.toolResultDeliveryPending) return false;

  switch (barrier) {
    case "immediate_interrupt":
      if (session.starting || session.compacting) return false;
      if (session.toolRunning && session.currentToolSafety === "unsafe") return false;
      return true;
    case "after_tool":
      return !session.starting && !session.compacting && !session.toolRunning;
    case "after_response":
      return !session.starting && !session.compacting && !session.toolRunning && !isGeneratingText(session);
    case "after_task":
      return (
        !hasActiveTask && !session.starting && !session.compacting && !session.toolRunning && !isGeneratingText(session)
      );
  }
}

/**
 * The message belongs to a delivery that is being retried, so it keeps its cohort apart from later
 * messages: an ambiguously stashed turn (`replay`), a known capacity retry, or a turn re-run after a
 * failure that delivered nothing (`retainsInputCohort`, a credential retry).
 */
function retainsAttemptInput(message: RuntimeUserMessage): boolean {
  return message.replay === true || message.providerCapacityRetry !== undefined || message.retainsInputCohort === true;
}

function collectCorrelationIds(messages: RuntimeUserMessage[]): string[] {
  return messages
    .map((message) => message.launchPrompt?._correlationId)
    .filter((id): id is string => typeof id === "string" && id.length > 0);
}

export function getDeliverableRuntimeMessages(
  sessionName: string,
  session: RuntimeHostStreamingSession,
): RuntimeUserMessage[] {
  if (session.pendingMessages.length === 0) {
    return [];
  }

  const activeTaskByExemption = new Map<string, boolean>();
  const hasTask = (name: string, exempt?: string) => {
    const key = exempt ?? "__default__";
    if (!activeTaskByExemption.has(key)) activeTaskByExemption.set(key, dbHasActiveTaskForSession(name, exempt));
    return activeTaskByExemption.get(key) ?? false;
  };
  const releasable = throughFirstSupplement(sessionName, session.pendingMessages, hasTask).filter(
    (message) =>
      matchesRestoredOwner(message, session) &&
      canReleaseRuntimeDeliveryBarrier(
        sessionName,
        session,
        message.deliveryBarrier ?? DEFAULT_DELIVERY_BARRIER,
        message.taskBarrierTaskId,
        hasTask(sessionName, message.taskBarrierTaskId),
      ),
  );
  const prioritized = prioritizeHumanRuntimeMessages(releasable);
  if (prioritized[0]?.retainedSupplement) return prioritized.slice(0, 1);
  const boundary = prioritized.findIndex((message) => message.updateCohortEpoch !== prioritized[0]?.updateCohortEpoch);
  const deliverable = boundary < 0 ? prioritized : prioritized.slice(0, boundary);
  const reports = getCompatibleProgressReports(deliverable);
  if (reports.length > 1) return reports;
  // These envelopes bind authority to one logical turn. Never let adjacent
  // messages borrow their channel binding or validated internal origin.
  const firstIsolatedTurnIndex = deliverable.findIndex(
    (message) =>
      message.retainedSupplement ||
      message.yieldedRequest !== undefined ||
      hasIsolatedRuntimeTurnEnvelope(message.launchPrompt),
  );
  const envelopeBounded =
    firstIsolatedTurnIndex === 0
      ? deliverable.slice(0, 1)
      : firstIsolatedTurnIndex > 0
        ? deliverable.slice(0, firstIsolatedTurnIndex)
        : deliverable;

  if (envelopeBounded.length <= 1) return envelopeBounded;

  // An ambiguously stashed turn keeps its original delivery identity. Messages
  // that arrived later must wait for that turn to reconcile instead of being
  // folded into a different prompt and accidentally acknowledged with it.
  // Known capacity retries retain their input cohort for the same reason,
  // while still receiving a fresh physical delivery id below.
  const firstIsReplay = envelopeBounded[0] !== undefined && retainsAttemptInput(envelopeBounded[0]);
  let replayBounded: RuntimeUserMessage[];
  if (!firstIsReplay) {
    const firstReplayIndex = envelopeBounded.findIndex(retainsAttemptInput);
    replayBounded = firstReplayIndex < 0 ? envelopeBounded : envelopeBounded.slice(0, firstReplayIndex);
  } else {
    const firstReplayId = envelopeBounded[0]?.clientMessageId;
    const nextAttemptIndex = envelopeBounded.findIndex(
      (message) =>
        !retainsAttemptInput(message) || (firstReplayId !== undefined && message.clientMessageId !== firstReplayId),
    );
    replayBounded = nextAttemptIndex < 0 ? envelopeBounded : envelopeBounded.slice(0, nextAttemptIndex);
  }

  // One physical provider turn has one immutable reply surface. Adjacent
  // messages from another chat or thread wait for the following turn.
  const firstSurface = runtimeTurnSurfaceKey(replayBounded[0]?.launchPrompt?.source);
  const nextSurfaceIndex = replayBounded.findIndex(
    (message, index) => index > 0 && runtimeTurnSurfaceKey(message.launchPrompt?.source) !== firstSurface,
  );
  const surfaceBounded = nextSurfaceIndex < 0 ? replayBounded : replayBounded.slice(0, nextSurfaceIndex);

  // One physical provider turn also has one authority: the turn context is
  // built for a single actor, so a message from another sender waits for the
  // following turn instead of running under this one's identity.
  const firstActor = runtimeTurnActorKey(surfaceBounded[0]?.launchPrompt);
  if (firstActor === null) return surfaceBounded.slice(0, 1);
  const nextActorIndex = surfaceBounded.findIndex(
    (message, index) => index > 0 && runtimeTurnActorKey(message.launchPrompt) !== firstActor,
  );
  return nextActorIndex < 0 ? surfaceBounded : surfaceBounded.slice(0, nextActorIndex);
}

/**
 * Choose work before bounding its envelope. Only known background atoms may
 * be bypassed: unknown senders retain FIFO, and replay/capacity cohorts retain
 * their current logical turn. This never changes a message's authority or lane.
 */
/**
 * The effort of a cloned session's seed turn. The seed only reads the copied history and answers one short
 * line (sessions/clone, `clone-seed-turn.ts`); at the session's effort (xhigh on Claude means max thinking)
 * it spent minutes thinking about history it had no authority to act on (05/12, `nba-console`).
 */
export const CLONE_SEED_TURN_EFFORT = "low" as const;

/**
 * The seed's low effort applies on Claude Code only: there each turn is a new query with its own options, so
 * the next turn returns to the session's effort at no cost. Grok, for example, respawns its transport when
 * the effort changes between turns.
 */
function isCloneSeedClaudeTurn(session: RuntimeHostStreamingSession, deliverable: RuntimeUserMessage[]): boolean {
  return (
    session.queryHandle?.provider === "claude" && deliverable.length > 0 && deliverable.every(isCloneSeedRuntimeMessage)
  );
}

/**
 * Whether the message is a clone's seed: a `session.bootstrap` channel turn whose caller context was issued
 * as a clone seed. The context kind comes from the registry, never from the prompt, so no other prompt can
 * claim the seed's effort. A lookup failure keeps the session's effort.
 */
export function isCloneSeedRuntimeMessage(message: RuntimeUserMessage): boolean {
  const origin = resolveRuntimeTurnOrigin(message.launchPrompt?._turnOrigin);
  if (origin?.producer !== "channel" || origin.action !== "session.bootstrap" || !origin.callerContextId) {
    return false;
  }
  try {
    return dbGetContext(origin.callerContextId)?.kind === SESSION_CLONE_SEED_CONTEXT_KIND;
  } catch (error) {
    log.warn("Could not read the caller context of a bootstrap turn; keeping the session effort", {
      contextId: origin.callerContextId,
      error,
    });
    return false;
  }
}

// An active task may need its assignment or a reply to finish. Keep the
// blocked relay in place, but let the ordinary barrier checks select that
// input. A response/tool wait alone never lets a later message jump the queue.
function throughFirstSupplement(
  sessionName: string,
  messages: RuntimeUserMessage[],
  hasTask = dbHasActiveTaskForSession,
): RuntimeUserMessage[] {
  const index = messages.findIndex(
    (message) =>
      message.retainedSupplement &&
      !(message.deliveryBarrier === "after_task" && hasTask(sessionName, message.taskBarrierTaskId)),
  );
  return index < 0 ? messages : messages.slice(0, index + 1);
}

function prioritizeHumanRuntimeMessages(messages: RuntimeUserMessage[]): RuntimeUserMessage[] {
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]!;
    if (retainsAttemptInput(message) || message.yieldedRequest) break;
    const provenance = classifyTurnProvenance({ prompt: message.launchPrompt });
    if (provenance.origin === "human") {
      // Leave the real pending queue intact: terminal accounting removes only
      // the ids actually yielded, even when the selected atom was not first.
      return index === 0 ? messages : messages.slice(index);
    }
    if (!provenance.background) break;
  }
  return messages;
}

const MAX_QUEUE_BATCH_MESSAGES = 16;
const MAX_QUEUE_BATCH_BYTES = 32 * 1024;

function progressReportEnvelope(message: RuntimeUserMessage): object | null {
  const prompt = message.launchPrompt;
  const lifecycle = prompt?._slackThreadLifecycle;
  const origin = resolveRuntimeTurnOrigin(prompt?._turnOrigin);
  const retainsInput = retainsAttemptInput(message);
  if (
    !prompt ||
    lifecycle?.eventType !== "thread.report" ||
    !lifecycle.requestId ||
    !lifecycle.childSessionKey ||
    !lifecycle.parentSessionKey ||
    origin?.producer !== "channel" ||
    origin.action !== "session.return" ||
    (retainsInput ? !message.clientMessageId : Boolean(message.clientMessageId)) ||
    message.yieldedRequest ||
    message.taskBarrierTaskId ||
    prompt._channelBackend ||
    prompt._bridgeTurnId ||
    prompt._decisionDeliveryId ||
    prompt._taskAssignmentId ||
    prompt._observation ||
    prompt._cron ||
    prompt._trigger ||
    prompt._heartbeat ||
    prompt._sessionFollowup ||
    prompt._mcpCall ||
    (message.heldCommands?.length ?? 0) > 0 ||
    (message.commands?.length ?? 0) > 0 ||
    (prompt.commands?.length ?? 0) > 0
  )
    return null;

  // Ignore only presentation text and the unique report id. Everything else,
  // including callerContextId, actor, target, approval route, model and thread,
  // must be identical. Different delegations never borrow each other's grants.
  const { prompt: _text, _runtimePrompt, _slackThreadLifecycle, ...envelope } = prompt;
  const { eventId: _eventId, ...thread } = lifecycle;
  return {
    envelope,
    thread,
    barrier: message.deliveryBarrier,
    taskBarrierTaskId: message.taskBarrierTaskId,
    // Recovery and capacity retries retain exactly the already handed-off
    // cohort, never a new report arriving under the same authority afterward.
    attemptDeliveryId: retainsInput ? message.clientMessageId : null,
    capacityRetry: message.providerCapacityRetry ?? null,
  };
}

function getCompatibleProgressReports(messages: RuntimeUserMessage[]): RuntimeUserMessage[] {
  const first = messages[0];
  if (!first) return [];
  const envelope = progressReportEnvelope(first);
  if (!envelope) return [];
  const batch = [first];
  let bytes = Buffer.byteLength(first.message.content);
  for (const message of messages.slice(1, MAX_QUEUE_BATCH_MESSAGES)) {
    if (message.retainedSupplement) break;
    const next = progressReportEnvelope(message);
    bytes += Buffer.byteLength(message.message.content) + 2;
    if (!next || bytes > MAX_QUEUE_BATCH_BYTES || !isDeepStrictEqual(envelope, next)) break;
    batch.push(message);
  }
  // Originals stay queued until the terminal acknowledgement. No latest-wins
  // overwrite, semantic summary or event-id substitution can lose a blocker.
  return batch;
}

/**
 * The identity a turn's authority is built for. Two messages may share a
 * provider turn only when their keys are equal. An explicitly unknown sender
 * with no identifier at all (null) never shares a turn.
 */
export function runtimeTurnActorKey(
  prompt: Pick<RuntimeLaunchPrompt, "source" | "context"> | null | undefined,
): string | null {
  const source = steeringActorIdentity(prompt?.source ?? {});
  const context = steeringActorIdentity(prompt?.context ?? {});
  const actorType = source.actorType || context.actorType;
  const principal =
    source.contactId ||
    context.contactId ||
    source.actorAgentId ||
    context.actorAgentId ||
    source.automationId ||
    context.automationId ||
    source.platformIdentityId ||
    context.platformIdentityId ||
    source.normalizedSenderId ||
    context.normalizedSenderId ||
    source.rawSenderId ||
    context.rawSenderId ||
    prompt?.context?.senderId;
  if (actorType === "unknown" && !principal) return null;
  return JSON.stringify([actorType, principal]);
}

export function hasDeliverableRuntimeMessages(sessionName: string, session: RuntimeHostStreamingSession): boolean {
  return getDeliverableRuntimeMessages(sessionName, session).length > 0;
}

/**
 * A partir de quanto tempo uma tool em execução deixa de segurar a próxima mensagem.
 *
 * Antes disso, enfileirar é melhor UX: uma tool de 2s termina e a mensagem é
 * processada em seguida. Depois disso, a pessoa está esperando um comando que
 * talvez dure minutos, e a mensagem dela não pode ficar presa atrás disso.
 */
const DEFAULT_LONG_TOOL_INTERRUPT_MS = 15_000;

function resolveLongToolInterruptMs(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number.parseInt(String(env.RAVI_RUNTIME_LONG_TOOL_INTERRUPT_MS ?? ""), 10);
  if (Number.isFinite(parsed) && parsed > 0) return parsed;
  return DEFAULT_LONG_TOOL_INTERRUPT_MS;
}

export function shouldInterruptRuntimeForIncoming(
  sessionName: string,
  session: RuntimeHostStreamingSession,
  barrier: DeliveryBarrier,
  taskBarrierTaskId?: string,
): { interrupt: boolean; reason: string } {
  if (session.pushMessage) {
    return { interrupt: false, reason: "waiting" };
  }
  if (session.starting) {
    return { interrupt: false, reason: "starting" };
  }
  if (session.compacting) {
    return { interrupt: false, reason: "compacting" };
  }
  if (!session.turnActive) {
    return { interrupt: false, reason: "idle_gap" };
  }
  if (barrier === "after_task" && dbHasActiveTaskForSession(sessionName, taskBarrierTaskId)) {
    return { interrupt: false, reason: "active_task" };
  }
  if (session.toolResultDeliveryPending) {
    return { interrupt: false, reason: "tool_result_delivery" };
  }
  // A request waiting for the person (an approval card to click, a question an MCP
  // server asked inside this turn's tool call) belongs to this turn's credential;
  // superseding the turn revokes it and expires the request. Only an explicit stop
  // may still cut the turn.
  if (barrier !== "immediate_interrupt" && turnHasOpenApprovalRequest(sessionName, session)) {
    return { interrupt: false, reason: "pending_approval" };
  }
  if (session.toolRunning) {
    // Interrupt explícito sempre vence. A restrição de tool "unsafe" saiu daqui: ela
    // existia quando abortar uma tool em execução não era possível, e desde que o
    // abort passou a matar o processo, a restrição só servia para deixar a mensagem
    // da pessoa presa atrás de um comando longo.
    if (barrier === "immediate_interrupt") {
      return { interrupt: true, reason: "explicit_interrupt" };
    }
    // Follow-ups wait for the turn to end, however long its tool runs.
    if (barrier === "after_response" || barrier === "after_task") {
      return { interrupt: false, reason: "tool" };
    }
    const toolAgeMs = typeof session.toolStartTime === "number" ? Date.now() - session.toolStartTime : 0;
    if (toolAgeMs >= resolveLongToolInterruptMs()) {
      return { interrupt: true, reason: "long_running_tool" };
    }
    return { interrupt: false, reason: "tool" };
  }
  if (barrier === "after_response" || barrier === "after_task") {
    return { interrupt: false, reason: "response" };
  }
  return { interrupt: true, reason: "response" };
}

export function turnHasOpenApprovalRequest(
  sessionName: string,
  session: RuntimeHostStreamingSession,
  onUnreadable = false,
): boolean {
  const types = turnOpenApprovalRequestTypes(sessionName, session);
  return types === null ? onUnreadable : types.length > 0;
}

/** The types of the requests still waiting for a person under this turn's credential; none when it has none. */
function turnOpenApprovalRequestTypes(
  sessionName: string,
  session: RuntimeHostStreamingSession,
): ApprovalRequestType[] | null {
  const key = session.currentRuntimeContextKey;
  if (!key) return [];
  let contextId: string | undefined;
  try {
    contextId = dbGetContextByKey(key)?.contextId;
    if (!contextId) return null;
    return openApprovalRequestTypesForCaller(contextId, Date.now());
  } catch (error) {
    // Reading state must not hold a person's message: keep the old behavior.
    // The context id names the credential without exposing its key.
    log.warn("Could not read open approvals for the turn", { sessionName, contextId: contextId ?? null, error });
    return null;
  }
}

/** One line to the person whose message waits behind an open approval card. */
export const PENDING_APPROVAL_HOLD_NOTICE =
  "Tem uma aprovação aberta esperando o teu clique; respondo esta mensagem logo depois dela.";

/** The same line when what is open is a question asked of the person: it is answered, not clicked. */
export const PENDING_QUESTION_HOLD_NOTICE =
  "Tem uma pergunta aberta esperando a tua resposta; respondo esta mensagem logo depois dela.";

/**
 * The line for a message held behind this turn's open request. The question's
 * line only when every open request of the turn is a question (`elicitation`);
 * an approval card keeps its own line, which also stands when the open request
 * can no longer be read.
 */
export function pendingApprovalHoldNotice(sessionName: string, session: RuntimeHostStreamingSession): string {
  const types = turnOpenApprovalRequestTypes(sessionName, session) ?? [];
  return types.length > 0 && types.every((type) => type === "elicitation")
    ? PENDING_QUESTION_HOLD_NOTICE
    : PENDING_APPROVAL_HOLD_NOTICE;
}

/**
 * Where to tell the person their message waits on an open approval, or null.
 * Once per turn credential; only for a person's message that came from a chat.
 */
export function pendingApprovalHoldNoticeTarget<T>(input: {
  credential: string | undefined;
  noticedCredential: string | undefined;
  prompt: Pick<RuntimeLaunchPrompt, "_channelBackend" | "_cliDestination" | "_observation" | "source">;
  resolveTarget: () => T | null;
}): T | null {
  const { credential, noticedCredential, prompt } = input;
  if (!credential || noticedCredential === credential) return null;
  if (prompt._channelBackend || prompt._cliDestination || prompt._observation || !prompt.source) return null;
  return input.resolveTarget();
}

export function wakeRuntimeSessionIfDeliverable(
  sessionName: string,
  streamingSessions: Map<string, RuntimeHostStreamingSession>,
): void {
  const session = streamingSessions.get(sessionName);
  if (!session || !session.pushMessage) {
    if (session) {
      session.pendingWake = true;
    }
    return;
  }
  if (!hasDeliverableRuntimeMessages(sessionName, session)) {
    return;
  }
  const resolver = session.pushMessage;
  session.pushMessage = null;
  session.pendingWake = false;
  resolver(null);
}

/**
 * A prompt transform whose additions must be settled with the turn: `commit`
 * runs once the augmented prompt is handed to the provider, `release` when
 * the turn fails to start (signals/delivery: reserve, send, confirm).
 */
export interface RuntimeTurnPromptTransform {
  prompt: string;
  commit?: () => void;
  release?: (reason: string) => void;
}

export interface RuntimeMessageGeneratorOptions {
  sessionName: string;
  session: RuntimeHostStreamingSession;
  stashedMessages: Map<string, RuntimeUserMessage[]>;
  beforeStashPull?: (pending?: RuntimeUserMessage[]) => undefined | (() => void);
  /**
   * Judges the inputs already queued at the runtime's first pull (the start's own input included) by the host's
   * credential deadline; returns the ones that may still run (B25 of 52cfd84).
   */
  judgeFirstPull?: (messages: RuntimeUserMessage[]) => RuntimeUserMessage[];
  /** Notices of restarts that cut a turn, waiting for the first delivered turn of the cut surface. */
  restartNotices?: RuntimeRestartNotices;
  capacityRetryRuntime?: {
    now?: () => number;
    wait?: (delayMs: number, signal: AbortSignal) => Promise<void>;
  };
  onCapacityRetryExhausted?: (input: {
    deliverableMessages: RuntimeUserMessage[];
    reason: typeof PROVIDER_CAPACITY_EXHAUSTED_REASON;
    error: string;
  }) => void | Promise<void>;
  onCapacityRetryCancelled?: (input: { deliverableMessages: RuntimeUserMessage[] }) => void | Promise<void>;
  onBootstrapCancelled?: (
    attemptId: string,
    reason:
      | CancelledBootstrapInput["reason"]
      | "bound_notes_changed"
      | "native_wake_invalidated"
      | "automation_child_run_closed",
  ) => void | Promise<void>;
  onSteeringFold?: (older: RuntimeUserMessage[]) => void | Promise<void>;
  beforeTurnStart?: (input: { deliverableMessages: RuntimeUserMessage[]; combinedPrompt: string }) => void;
  /** Release the host-owned authority when the physical turn settles or cannot start. */
  afterTurnEnd?: () => void;
  transformTurnPrompt?: (input: {
    sessionName: string;
    deliverableMessages: RuntimeUserMessage[];
    combinedPrompt: string;
  }) => string | RuntimeTurnPromptTransform | Promise<string | RuntimeTurnPromptTransform>;
  traceTurnStart?: (input: {
    combinedPrompt: string;
    deliverableMessages: RuntimeUserMessage[];
  }) =>
    | Promise<(RuntimeTraceTurnStartResult & { crashRecoveryAttemptId?: string }) | null | undefined>
    | (RuntimeTraceTurnStartResult & { crashRecoveryAttemptId?: string })
    | null
    | undefined;
}

function restoredCapacityRetryCancelled(session: RuntimeHostStreamingSession): boolean {
  return (
    session.done ||
    session.abortController.signal.aborted ||
    session.pendingAbort ||
    session.currentTurnSuperseded === true ||
    Boolean(session.internalAbortReason)
  );
}

/** Only a persisted, explicitly scheduled retry carries an absolute dispatch floor. */
async function waitForRestoredCapacityRetry(
  session: RuntimeHostStreamingSession,
  messages: RuntimeUserMessage[],
  runtime?: RuntimeMessageGeneratorOptions["capacityRetryRuntime"],
): Promise<"ready" | "cancelled" | "exhausted"> {
  const states = messages.map((message) => message.providerCapacityRetry);
  if (!states.some((state) => state?.notBefore !== undefined)) return "ready";
  if (!states.every(isScheduledProviderCapacityRetry)) return "exhausted";
  const notBefore = Math.max(...states.map((state) => state.notBefore));
  const deadline = Math.min(...states.map((state) => state.startedAt + PROVIDER_CAPACITY_MAX_ELAPSED_MS));
  const now = runtime?.now ?? Date.now;
  if (restoredCapacityRetryCancelled(session)) return "cancelled";
  if (now() >= deadline || notBefore >= deadline) return "exhausted";
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  session.abortController.signal.addEventListener("abort", onAbort, { once: true });
  const poll = setInterval(() => {
    if (restoredCapacityRetryCancelled(session)) controller.abort();
  }, 25);
  try {
    while (now() < notBefore) {
      if (restoredCapacityRetryCancelled(session)) return "cancelled";
      const delayMs = notBefore - now();
      if (runtime?.wait) {
        await runtime.wait(delayMs, controller.signal);
      } else {
        await new Promise<void>((resolve, reject) => {
          const onCancel = () => {
            clearTimeout(timer);
            reject(new Error("Restored capacity retry cancelled"));
          };
          const timer = setTimeout(() => {
            controller.signal.removeEventListener("abort", onCancel);
            resolve();
          }, delayMs);
          controller.signal.addEventListener("abort", onCancel, { once: true });
        });
      }
    }
    if (restoredCapacityRetryCancelled(session)) return "cancelled";
    return now() >= deadline ? "exhausted" : "ready";
  } catch (error) {
    if (controller.signal.aborted) return "cancelled";
    throw error;
  } finally {
    clearInterval(poll);
    session.abortController.signal.removeEventListener("abort", onAbort);
  }
}

function settlePromptTransform(
  sessionName: string,
  transform: RuntimeTurnPromptTransform | undefined,
  outcome: "commit" | "release",
  reason = "",
): void {
  if (!transform) return;
  try {
    if (outcome === "commit") transform.commit?.();
    else transform.release?.(reason);
  } catch (error) {
    log.warn("Turn prompt transform settlement failed", { sessionName, outcome, error });
  }
}

/**
 * Select the queue that survives a physical turn. The host uses this same
 * selection after its replay-safety filtering to decide whether a logical
 * request really continues; this helper does not grant replay permission.
 * Interrupted supersession consults the live current-turn IDs, while normal
 * completion removes only the IDs captured by that generator handoff.
 */
export function getRuntimeMessagesAfterTurn(
  session: RuntimeHostStreamingSession,
  yieldedIds: ReadonlySet<string>,
): RuntimeUserMessage[] {
  if (session.interrupted) return getReplayablePendingRuntimeMessages(session);
  return session.pendingMessages.filter((message) => !message.pendingId || !yieldedIds.has(message.pendingId));
}

function findRuntimeTurnSource(deliverable: RuntimeUserMessage[]): RuntimeMessageTarget | undefined {
  // Without the host's resolution (a bare generator), the turn speaks for its last queued prompt.
  return [...deliverable].reverse().find((message) => message.launchPrompt)?.launchPrompt?.source;
}

/** How the host marked this input for a replay, judged the way the delivery judges it: a carrier that is a replay
 * lends its nonce, a part the host itself marked as a replay keeps that mark under a new carrier (it is the same
 * delivery of the turn that carried it, and the carrier's nonce is not the nonce of that turn). A part carried
 * under a new carrier is the same delivery only until the provider confirms the attempt that carried it: after
 * that the provider took it, and the carrier must not hand it over again. */
function restartReplayIdentity(
  message: RuntimeUserMessage,
  attempt: string | undefined,
  carrier?: RuntimeUserMessage,
): { replay: boolean; attempt?: string; requireUnconfirmed?: boolean } {
  const marked = carrier ?? message;
  const carrierIsReplay = retainsAttemptInput(marked) || marked.silentTurnReplays !== undefined;
  const partIsReplay =
    carrier !== undefined && (message.silentTurnReplays !== undefined || retainsAttemptInput(message));
  return {
    replay: carrierIsReplay || partIsReplay,
    attempt: !carrierIsReplay && partIsReplay ? message.restartAttempt : attempt,
    ...(!carrierIsReplay && partIsReplay ? { requireUnconfirmed: true } : {}),
  };
}

/** A restored input another turn holds, or the provider already took, that this queue must not hand over again.
 * Every ID of the atom has to be taken: a folded atom with an untaken input is delivered whole. A part of a composed
 * atom is judged with the replay identity of the carrier that is being handed over: its own metadata is the one it
 * had before any handoff. */
function isRestartInputTaken(
  session: RuntimeHostStreamingSession,
  message: RuntimeUserMessage,
  attempt = message.restartAttempt,
  carrier?: RuntimeUserMessage,
): boolean {
  const copy = {
    restartEpoch: message.restartEpoch,
    ...restartReplayIdentity(message, attempt, carrier),
  };
  const ids = restartInputIds(message);
  return (
    ids.length > 0 &&
    ids.every(
      (id) =>
        isRestartHandoffTaken(session.sessionKey, id, copy) || transferredToPause(session.sessionKey, id, message),
    )
  );
}

function transferredToPause(key: string, id: string, message: RuntimeUserMessage): boolean {
  return (
    !!message.restartEpoch &&
    !message.restartReceipt &&
    dbRestartHeldInputClaimed({ epoch: message.restartEpoch, key, id })
  );
}

/** The restored inputs of these atoms the provider did not take, as atoms: a composed atom gives back its owed
 * parts, in order. Consumption is receipt, confirmed attempt or consumption seen in memory by the holding turn. */
export function owedRestartAtoms(sessionKey: string, atoms: readonly RuntimeUserMessage[]): RuntimeUserMessage[] {
  // A stalled turn the host stashed for a reconciliation replay is still owed: the replay reuses the delivery ID and
  // the provider settles it, so a snapshot written before the replay reaches the provider keeps it, as the live
  // queue does.
  const consumed = (message: RuntimeUserMessage, carrier?: RuntimeUserMessage) => {
    const ids = restartInputIds(message);
    const { replay, attempt, requireUnconfirmed } = restartReplayIdentity(
      message,
      carrier?.restartAttempt ?? message.restartAttempt,
      carrier,
    );
    const copy = {
      restartEpoch: message.restartEpoch,
      restartAttempt: message.restartAttempt,
      ...(replay ? { replayAttempt: attempt, requireUnconfirmed } : {}),
    };
    return (
      ids.length > 0 &&
      ids.every((id) => isRestartInputConsumed(sessionKey, id, copy) || transferredToPause(sessionKey, id, message))
    );
  };
  return atoms.flatMap((atom): RuntimeUserMessage[] => {
    const parts = atom.foldedFrom;
    if (!parts?.length) return consumed(atom) ? [] : [atom];
    const owed = parts.filter((part) => !consumed(part, atom));
    return owed.length === parts.length ? [atom] : owed;
  });
}

/**
 * The restored inputs of the turn the provider holds that a superseded turn still owes and no successor carries: an
 * interruption that cannot carry the active input (another participant of the conversation, a lot with notes) must
 * not take them out of the next delivery. Only inputs the ledger holds for this turn count: an active input that
 * never came from a snapshot keeps the assumption that the provider has it. Call it before the turn releases its
 * claims.
 */
export function owedActiveRestartAtoms(
  session: RuntimeHostStreamingSession,
  successors: readonly RuntimeUserMessage[],
): RuntimeUserMessage[] {
  if (!session.currentTurnSuperseded || session.restartTurnTaken === true) return [];
  const represented = new Set(successors.flatMap(restartInputIds));
  const activeIds = new Set(session.currentTurnPendingIds ?? []);
  const heldHere = (id: string) => isRestartHandoffHeldBy(session.sessionKey, id, session);
  const own = (message: RuntimeUserMessage) => {
    const ids = restartInputIds(message);
    return ids.length > 0 && ids.some(heldHere) && !ids.some((id) => represented.has(id));
  };
  return owedRestartAtoms(
    session.sessionKey,
    (session.currentTurnActiveAtoms ?? session.pendingMessages).filter(
      (message) => message.pendingId !== undefined && activeIds.has(message.pendingId),
    ),
  ).flatMap((atom) => {
    const parts = atom.foldedFrom?.length ? atom.foldedFrom : undefined;
    if (!parts) return own(atom) ? [atom] : [];
    const owedParts = parts.filter(own);
    return owedParts.length === parts.length ? [atom] : owedParts;
  });
}

/**
 * What a restart snapshot keeps of a live session whose turn was interrupted: the successors without the restored
 * inputs the provider already took (a late event can confirm them after the successor was composed, and the
 * snapshot is written later, before or after the terminal event of the turn), and the owed restored inputs of the
 * superseded turn that no successor carries. Only the snapshot copy changes; the queue of the live session stays.
 */
export function selectRestartSnapshotMessages(
  session: RuntimeHostStreamingSession,
  successors: readonly RuntimeUserMessage[],
): RuntimeUserMessage[] {
  const kept = owedRestartAtoms(session.sessionKey, successors);
  return [...owedActiveRestartAtoms(session, kept), ...kept];
}

/** What a queue holds that must not reach the provider again, by atom: an empty list drops the atom, otherwise the
 * inputs of a composed atom that are still owed take its place, in order. */
function reconcileRestartInputs(
  session: RuntimeHostStreamingSession,
  atoms: readonly RuntimeUserMessage[],
  arrivedAs?: ReadonlyMap<RuntimeUserMessage, string | undefined>,
): Map<RuntimeUserMessage, RuntimeUserMessage[]> {
  const replacements = new Map<RuntimeUserMessage, RuntimeUserMessage[]>();
  for (const atom of atoms) {
    const parts = atom.foldedFrom;
    if (!parts?.length) {
      if (isRestartInputTaken(session, atom, arrivedAs?.get(atom))) replacements.set(atom, []);
      continue;
    }
    const carrierAttempt = arrivedAs?.has(atom) ? arrivedAs.get(atom) : atom.restartAttempt;
    const owed = parts.filter((part) => !isRestartInputTaken(session, part, carrierAttempt, atom));
    if (owed.length !== parts.length) replacements.set(atom, owed);
  }
  return replacements;
}

function applyRestartReplacements(
  queue: RuntimeUserMessage[],
  replacements: ReadonlyMap<RuntimeUserMessage, RuntimeUserMessage[]>,
): RuntimeUserMessage[] {
  return queue.flatMap((message) => replacements.get(message) ?? [message]);
}

/** The reason a restored input was dropped, with its IDs and never its text. */
function recordRestartInputDropped(
  session: RuntimeHostStreamingSession,
  sessionName: string,
  replacements: ReadonlyMap<RuntimeUserMessage, RuntimeUserMessage[]>,
  stage: "queue" | "handoff",
): void {
  const kept = new Set([...replacements.values()].flat().flatMap(restartInputIds));
  const pendingIds = [...replacements.keys()].flatMap((atom) =>
    (atom.foldedFrom?.length ? atom.foldedFrom : [atom]).flatMap(restartInputIds).filter((id) => !kept.has(id)),
  );
  log.info("Generator: dropped restored input already delivered", { sessionName, stage, pendingIds });
  recordRuntimeTraceEvent({
    sessionKey: session.sessionKey ?? sessionName,
    sessionName,
    agentId: session.agentId,
    runId: session.traceRunId,
    eventType: "dispatch.restart_input_dropped",
    eventGroup: "dispatch",
    status: "skipped",
    payloadJson: {
      reason: "restart_input_already_delivered",
      stage,
      pendingIds,
      recomposed: [...replacements.values()].some((owed) => owed.length > 0),
    },
  });
}

/** The inputs a queued atom stands for with the restart epoch each one was restored for: the parts of a composed
 * atom keep their own, the carrier has the identity of the newest input only. */
export function restartInputKeys(
  message: Pick<RuntimeUserMessage, "pendingId" | "foldedPendingIds" | "foldedFrom" | "restartEpoch">,
): { id: string; epoch: string | undefined }[] {
  if (message.foldedFrom?.length) {
    return message.foldedFrom.flatMap((part) => restartInputIds(part).map((id) => ({ id, epoch: part.restartEpoch })));
  }
  return restartInputIds(message).map((id) => ({ id, epoch: message.restartEpoch }));
}

/**
 * A queue that holds the same restored input twice (an isolated retained turn and the group that folded it, both
 * kept by a recovery stash) sends it once: the first atom keeps it, and a later group brings only the inputs that are
 * not queued before it, composed again in order. A copy restored for another epoch is another delivery and stays.
 * Atoms that overlap nothing are returned as they are.
 */
export function withoutRepeatedRestartInputs(messages: readonly RuntimeUserMessage[]): RuntimeUserMessage[] {
  const key = (input: { id: string; epoch: string | undefined }) => `${input.id}\u0000${input.epoch ?? ""}`;
  const seen = new Set<string>();
  return messages.flatMap((message): RuntimeUserMessage[] => {
    const inputs = restartInputKeys(message);
    const keys = inputs.map(key);
    let entering: RuntimeUserMessage[] = [message];
    if (keys.length > 0 && keys.some((one) => seen.has(one))) {
      if (keys.every((one) => seen.has(one))) return [];
      const parts = message.foldedFrom ?? [];
      const owed = parts.filter(
        (part) => !restartInputIds(part).every((id) => seen.has(key({ id, epoch: part.restartEpoch }))),
      );
      entering =
        owed.length === 0 || owed.length === parts.length
          ? [message]
          : owed.length === 1
            ? [{ ...owed[0]!, foldedFrom: undefined, foldedPendingIds: undefined }]
            : [
                mergeRuntimeSteeringCohort(
                  owed.map((part) => ({ ...part })),
                  owed[owed.length - 1]!,
                ),
              ];
    }
    for (const one of entering) for (const each of restartInputKeys(one)) seen.add(key(each));
    return entering;
  });
}

/** Every pending ID a queued atom stands for: its own and the inputs folded into it. */
export function restartInputIds(message: Pick<RuntimeUserMessage, "pendingId" | "foldedPendingIds">): string[] {
  return [message.pendingId, ...(message.foldedPendingIds ?? [])].filter((id): id is string => Boolean(id));
}

// Only a producer/receipt veto is terminal. A storage error must propagate.
function bootstrapInputRejection(
  message: Pick<RuntimeUserMessage, "launchPrompt">,
): CancelledBootstrapInput["reason"] | undefined {
  try {
    message.launchPrompt?.[bootstrapBinding]?.validate?.();
    return undefined;
  } catch (error) {
    if (!(error instanceof CancelledBootstrapInput)) throw error;
    return error.reason;
  }
}

export function isCurrentBootstrapInput(message: Pick<RuntimeUserMessage, "launchPrompt">): boolean {
  return !bootstrapInputRejection(message);
}

function isNativeNotice(message: RuntimeUserMessage): boolean {
  return !!message.restartNativeWake || message.launchPrompt?._nativeWakeId !== undefined;
}

// Only merge the newly appended suffix. Both groups keep their internal order,
// including ties from the same clock tick. Never move an input across a taken turn.
export function orderRecoveredInputs(
  live: RuntimeHostStreamingSession,
  pending: RuntimeUserMessage[],
  prior: number,
  source: "waiter" | "arrival" = "waiter",
): void {
  if (!prior || prior === pending.length || live.stashPulled || live.turnActive || live.currentTurnPendingIds?.length)
    return;
  const incoming = pending.slice(prior);
  // Ordinary credential waits keep the original timer prepend. A restored
  // steering input follows admission order even when its saved clock is older.
  if (!incoming.some(isNativeNotice)) {
    if (incoming.some((m) => m.credentialDeadline !== undefined)) pending.unshift(...pending.splice(prior));
    return;
  }
  const current = pending.splice(0, prior);
  pending.length = 0;
  let i = 0;
  for (const message of incoming) {
    // Only a notice can precede an already admitted input on live restore.
    // An ordinary sibling stays behind the live queue even in a mixed batch.
    const followLive = source === "arrival" && !isNativeNotice(message);
    while (i < current.length && (followLive || (current[i]!.queuedAt ?? Infinity) < (message.queuedAt ?? 0)))
      pending.push(current[i++]!);
    pending.push(message);
  }
  pending.push(...current.slice(i));
}

/**
 * A returned restart task report counts as delivered only once it is in its origin's own runtime queue (live, taken
 * from a stash, or the first input of its cold start): until then a failure or a refused copy can still give it back
 * (security N1 and N2, B29).
 */
export function markRestartReportWakesAdmitted(
  sessionName: string,
  session: { sessionKey?: string; agentId?: string; sessionAgentId?: string },
  stashed: RuntimeUserMessage[],
): void {
  for (const message of stashed) {
    const wake = message.launchPrompt?._backgroundTask;
    if (!wake?.originSessionKey || !wake.originRestartEpoch) continue;
    if (wake.originSessionKey !== session.sessionKey) continue;
    if (wake.originAgentId && wake.originAgentId !== (session.sessionAgentId ?? session.agentId)) continue;
    try {
      markRestartTaskReportDelivered({
        sessionKey: wake.originSessionKey,
        restartEpoch: wake.originRestartEpoch,
        taskIds: wake.taskIds ?? [],
      });
    } catch (error) {
      log.error("Could not mark a stashed restart task report delivered", { sessionName, error });
    }
  }
}

export async function* createRuntimeMessageGenerator({
  sessionName,
  session,
  stashedMessages,
  beforeStashPull,
  judgeFirstPull,
  restartNotices,
  capacityRetryRuntime,
  onCapacityRetryExhausted,
  onCapacityRetryCancelled,
  onBootstrapCancelled,
  onSteeringFold,
  beforeTurnStart,
  afterTurnEnd,
  transformTurnPrompt,
  traceTurnStart,
}: RuntimeMessageGeneratorOptions): AsyncGenerator<RuntimePromptMessage> {
  const drained = beforeStashPull?.(session.pendingMessages);
  const stashed = stashedMessages.get(sessionName);
  if (stashed && stashed.length > 0) {
    log.info("Re-injecting stashed messages", { sessionName, count: stashed.length });
    // Only this owner's inputs are taken: an input restored for another owner of the name stays (restoredFor). The
    // envelope only proves the identity of the launching input. A credential waiter may still own other atoms under
    // this reused name.
    const current = stashed.some((m) => m.launchPrompt?.[recoveryTarget]) ? getSession(session.sessionKey) : undefined;
    const deferred: RuntimeUserMessage[] = [];
    const owned = stashed.filter((message) => {
      const target = message.launchPrompt?.[recoveryTarget];
      if (
        matchesRestoredOwner(message, session) &&
        (!target ||
          (target.sessionKey === session.sessionKey &&
            target.createdAt === current?.createdAt &&
            (!target.agentId || target.agentId === queueAgentOf(session))))
      )
        return true;
      deferred.push(message);
      return false;
    });
    const entering = withoutRepeatedRestartInputs(owned);
    if (entering.some(isNativeNotice)) {
      const prior = session.pendingMessages.length;
      for (const message of entering) session.pendingMessages.push({ ...message });
      orderRecoveredInputs(session, session.pendingMessages, prior);
    } else {
      for (const message of entering.reverse()) session.pendingMessages.unshift({ ...message });
    }
    markRestartReportWakesAdmitted(sessionName, session, owned);
    if (deferred.length) stashedMessages.set(sessionName, deferred);
    else {
      stashedMessages.delete(sessionName);
      drained?.();
    }
  }
  // The first pull judges the start's own queued inputs too: a released credential wait whose deadline passed after the
  // last start check never reaches the provider (B25 of 52cfd84, Codex).
  if (judgeFirstPull && session.pendingMessages.length)
    session.pendingMessages = judgeFirstPull(session.pendingMessages);

  bindQueueOwner(session, session.pendingMessages);
  session.stashPulled = true;
  const lostNotice = (message: RuntimeUserMessage): boolean => {
    const resolve = message.launchPrompt?.[resolveNativeWake];
    if (!resolve || resolve()) return false;
    recordRuntimeTraceEvent({
      sessionKey: session.sessionKey,
      sessionName,
      eventGroup: "dispatch",
      eventType: "dispatch.bound_input_dropped",
      status: "cancelled",
      payloadJson: { pendingId: message.pendingId, reason: "native_wake_invalidated" },
    });
    return true;
  };
  const keepCurrentInput = (message: RuntimeUserMessage): boolean => {
    const reason = restartContactConsumed(message, session.sessionKey ?? sessionName)
      ? "restart_input_already_delivered"
      : bootstrapInputRejection(message);
    if (!reason) return true;
    const binding = message.launchPrompt?.[bootstrapBinding];
    recordRuntimeTraceEvent({
      sessionKey: session.sessionKey ?? sessionName,
      sessionName,
      agentId: session.agentId,
      runId: session.traceRunId,
      eventType: "dispatch.bound_input_dropped",
      eventGroup: "dispatch",
      status: "cancelled",
      payloadJson: {
        pendingId: message.pendingId,
        receipt: binding?.receipt,
        dependency: binding?.dependency,
        reason,
      },
    });
    return false;
  };
  // Both checks precede provider handoff. A failed receipt read or paused-input
  // transaction must leave the unyielded input available to the host finalizer.
  const replacements = new Map<RuntimeUserMessage, RuntimeUserMessage[]>();
  const heldOrSettled = (message: RuntimeUserMessage) => {
    const remaining = remainingQueueParts(message);
    if (remaining) {
      if (remaining.length) replacements.set(message, remaining);
      return true;
    }
    const receipt = message.restartReceipt;
    if (receipt && !receipt.committed && dbRestartHeldInputClaimed(receipt)) return true;
    const parts = message.foldedFrom;
    const mixedOwners = parts?.some(
      (part) =>
        part.queueOwner?.executorId !== message.queueOwner?.executorId ||
        part.queueOwner?.agentId !== message.queueOwner?.agentId ||
        part.queueOwner?.sessionKey !== message.queueOwner?.sessionKey ||
        part.queueOwner?.createdAt !== message.queueOwner?.createdAt,
    );
    if (parts?.length && (mixedOwners || parts.some((part) => part.pauseReceipt))) {
      // The carrier can contain several original receipts. Never convert the
      // combined text under just the last receipt or skip the earlier parts.
      const changed = getDb()
        .transaction(() => {
          const owed = parts.filter(
            (part) => !(part.pauseReceipt ? retainReleasedInput(part.launchPrompt) : retainChangedOwner(part)),
          );
          if (owed.length === parts.length) return false;
          if (owed.length)
            replacements.set(
              message,
              owed.map((part) => restoreQueuePart(message, part)),
            );
          return true;
        })
        .deferred();
      if (changed) return true;
    } else if (retainReleasedInput(message.launchPrompt)) return true;
    // Configuration can change during the asynchronous preparation of an
    // ordinary turn, even when there is no pause receipt or replacement slot.
    if (!message.pauseReceipt && message.queueOwner && session.currentTurnHandedOff === false) {
      const copy = { ...message };
      markUnhandedAfterFailure(session, [copy]);
      if (retainChangedOwner(copy)) return true;
    }
    return holdPausedAtom(session.sessionKey, message);
  };
  const checkOwnership = <T>(check: () => T, transform?: RuntimeTurnPromptTransform): T => {
    try {
      return check();
    } catch (error) {
      session.durableTurnPreparationFailed = true;
      settlePromptTransform(sessionName, transform, "release", "restart ownership check failed");
      throw error;
    }
  };
  const filterQueue = (
    messages: RuntimeUserMessage[],
    keep: (message: RuntimeUserMessage) => boolean,
    transform?: RuntimeTurnPromptTransform,
  ) => {
    // A later failed hold must not leave an earlier item in both queues.
    // Defer the write lock until a paused input actually needs a row.
    const filter = () => messages.filter(keep);
    return checkOwnership(() => (messages.length > 1 ? getDb().transaction(filter).deferred() : filter()), transform);
  };
  while (!session.done) {
    const seen = new Set<string>();
    session.pendingMessages = filterQueue(session.pendingMessages, (message) => {
      if (!acceptsRunInput(session.sessionKey ?? sessionName, message.launchPrompt)) return false;
      if (!isCurrentTaskDispatch(session.sessionKey, message.launchPrompt) || heldOrSettled(message))
        return replacements.has(message);
      const receipt = message.restartReceipt;
      if (!receipt || receipt.committed) return true;
      const identity = JSON.stringify([receipt.epoch, receipt.key, receipt.id]);
      if (seen.has(identity)) return false;
      seen.add(identity);
      return true;
    });
    // A mixed group must go through selection again with only its surviving envelopes.
    if (replacements.size) {
      session.pendingMessages = applyRestartReplacements(session.pendingMessages, replacements);
      replacements.clear();
      continue;
    }
    // A notice can wait behind several turns after the initial stash pull.
    if (session.pendingMessages.some((m) => m.launchPrompt?.[resolveNativeWake]))
      session.pendingMessages = session.pendingMessages.filter((m) => !lostNotice(m));
    // Prune before priority, task barriers and opening a thread in beforeTurnStart.
    if (
      session.pendingMessages.some((message) => message[restartContact] || message.launchPrompt?.[bootstrapBinding])
    ) {
      session.pendingMessages = session.pendingMessages.filter(keepCurrentInput);
    }
    // No turn is in flight here: the same restored input queued twice (an owed turn and a group that folded it) is
    // sent once, so the consumption of one copy can never leave the other to repeat it.
    if ((session.currentTurnPendingIds?.length ?? 0) === 0) {
      const unique = withoutRepeatedRestartInputs(session.pendingMessages);
      if (unique.length !== session.pendingMessages.length || unique.some((m, i) => m !== session.pendingMessages[i]))
        session.pendingMessages = unique;
    }
    // A restored input another turn holds is dropped before it can be composed with an independent one.
    const takenInQueue = checkOwnership(() => reconcileRestartInputs(session, session.pendingMessages));
    if (takenInQueue.size) {
      recordRestartInputDropped(session, sessionName, takenInQueue, "queue");
      session.pendingMessages = applyRestartReplacements(session.pendingMessages, takenInQueue);
    }
    const deliverable = getDeliverableRuntimeMessages(sessionName, session);

    if (deliverable.length === 0) {
      if (session.pendingWake) {
        session.pendingWake = false;
        continue;
      }
      await new Promise<void>((resolve) => {
        session.pushMessage = () => {
          session.pendingWake = false;
          resolve();
        };
      });
      if (session.pendingMessages.length === 0 && session.done) break;
      continue;
    }

    const fold = deliverable.length === 1 ? foldQueuedHumanSteering(session, deliverable[0]!) : undefined;
    if (fold) {
      deliverable[0] = fold.merged;
      log.info("Generator: coalesced queued human steering", { sessionName, older: fold.older.length });
    }
    const yieldedIds = new Set(
      deliverable.map((message) => message.pendingId).filter((pendingId): pendingId is string => Boolean(pendingId)),
    );
    const restoredRetry = deliverable.some((message) => message.providerCapacityRetry?.notBefore !== undefined);
    if (restoredRetry) {
      // A restored wait still belongs to a logical request. Expose its exact
      // cohort so the dispatcher can supersede it, while keeping the old
      // physical attempt consumed and detached until a fresh handoff begins.
      session.currentCrashRecoveryTerminal = undefined;
      session.currentCrashRecoveryAttemptId = undefined;
      session.pendingCapacityRetry = undefined;
      session.currentTraceTurnId = undefined;
      session.currentTraceTurnStartedAt = undefined;
      session.currentTraceUserPromptSha256 = undefined;
      session.currentTraceSystemPromptSha256 = undefined;
      session.currentTraceRequestBlobSha256 = undefined;
      session.currentTraceTurnTerminalRecorded = false;
      session.currentTraceStatusRecorded = undefined;
      session.currentTurnHandedOff = false;
      session.currentTurnPendingIds = [...yieldedIds];
      session.currentTurnSuperseded = false;
      session.currentTurnYieldContinuationId = undefined;
      session.currentTurnToolStarted = false;
      session.currentTurnInputMutated = false;
      session.currentTurnProviderAcknowledged = false;
      session.durableTurnPreparationFailed = false;
      session.turnActive = true;
      session.interrupted = false;
      session.onTurnComplete = null;
      session.lastActivity = Date.now();
      const prompt = deliverable.at(-1)?.launchPrompt;
      session.currentSource = prompt?.source ? { ...prompt.source } : undefined;
      session.currentTurnAuthority = pickRuntimeTurnAuthorityEnvelope(prompt);
      session.currentChannelBackend = prompt?._channelBackend;
      if (session.idleSessionEvictionTimer) {
        clearTimeout(session.idleSessionEvictionTimer);
        session.idleSessionEvictionTimer = undefined;
      }
      if (session.idleGapRecoveryTimer) {
        clearTimeout(session.idleGapRecoveryTimer);
        session.idleGapRecoveryTimer = undefined;
      }
    }
    const discardRetryCohort = () => {
      session.pendingMessages = session.pendingMessages.filter((message) => !deliverable.includes(message));
      session.pendingCapacityRetry = undefined;
    };
    const reportCapacityRetryExhausted = async () => {
      discardRetryCohort();
      if (!onCapacityRetryExhausted) throw new Error(PROVIDER_CAPACITY_EXHAUSTED_MESSAGE);
      await onCapacityRetryExhausted({
        deliverableMessages: deliverable.map((message) => ({ ...message })),
        reason: PROVIDER_CAPACITY_EXHAUSTED_REASON,
        error: PROVIDER_CAPACITY_EXHAUSTED_MESSAGE,
      });
    };
    const reportCapacityRetryCancelled = async () => {
      discardRetryCohort();
      await onCapacityRetryCancelled?.({
        deliverableMessages: deliverable.map((message) => ({ ...message })),
      });
    };
    const retryGate = restoredRetry
      ? await waitForRestoredCapacityRetry(session, deliverable, capacityRetryRuntime)
      : "ready";
    if (retryGate === "exhausted") {
      session.turnActive = false;
      session.currentTurnPendingIds = undefined;
      session.onTurnComplete = null;
      await reportCapacityRetryExhausted();
      continue;
    }
    if (retryGate === "cancelled") {
      session.turnActive = false;
      session.currentTurnPendingIds = undefined;
      session.onTurnComplete = null;
      await reportCapacityRetryCancelled();
      if (!session.currentTurnSuperseded) return;
      session.currentTurnSuperseded = false;
      session.interrupted = false;
      continue;
    }
    if (!deliverable.every(keepCurrentInput)) {
      discardRetryCohort();
      session.turnActive = false;
      session.currentTurnPendingIds = undefined;
      continue;
    }
    // Retain the previous physical turn's terminal latch across its queue drain
    // and the following idle gap. A restart snapshot must keep treating that
    // delivery as consumed until this next handoff actually begins.
    session.currentCrashRecoveryTerminal = undefined;
    const replay =
      !restoredRetry && deliverable.every((message) => message.replay === true && Boolean(message.clientMessageId));
    const clientMessageId = replay
      ? (deliverable[0]?.clientMessageId ?? `ravi:${randomUUID()}`)
      : `ravi:${randomUUID()}`;
    const terminalReplayAllowed = deliverable.every((message) => message.terminalReplayAllowed !== false);
    const previousClientIds = deliverable.some((message) => message[restartContact])
      ? deliverable.map((message) => message.clientMessageId)
      : undefined;
    const restoreUnhanded = () => {
      markUnhandedAfterFailure(session, deliverable);
      // An unyielded provisional ID looks like a completed attempt to a pause during cleanup.
      if (previousClientIds) {
        for (const [i, message] of deliverable.entries()) message.clientMessageId = previousClientIds[i];
      }
    };
    // The attempt nonce a copy arrived with identifies the attempt it replays, before this handoff gives it a new one.
    const arrivedAs = new Map(deliverable.map((message) => [message, message.restartAttempt]));
    const restartAttempt = randomUUID();
    for (const message of deliverable) {
      message.clientMessageId = clientMessageId;
    }
    session.currentTurnHandedOff = false;
    session.currentTurnPendingIds = [...yieldedIds];
    session.currentTurnCorrelationIds = collectCorrelationIds(deliverable);
    session.currentTurnSuperseded = false;
    session.currentTurnYieldContinuationId = undefined;
    for (const message of deliverable) message.refreshBoundNotes?.(message);
    const combined = neutralizeForgedRuntimeNotice(
      combineSessionSurfacePromptContents(deliverable.map((message) => message.message.content)),
    );
    let restartNotice: PendingRuntimeRestartNotice | undefined;
    log.info("Generator: yielding", {
      sessionName,
      count: deliverable.length,
      queued: session.pendingMessages.length,
      bypassed: session.pendingMessages.indexOf(deliverable[0]!),
      pendingIds: [...yieldedIds],
    });

    let turnEnded = false;
    const endTurn = () => {
      if (turnEnded) return;
      turnEnded = true;
      afterTurnEnd?.();
    };
    const turnCompleted = new Promise<void>((resolve) => {
      session.onTurnComplete = () => {
        endTurn();
        resolve();
      };
    });
    session.turnActive = true;
    session.currentTurnToolStarted = false;
    session.currentTurnInputMutated = false;
    session.currentTurnProviderAcknowledged = false;
    session.durableTurnPreparationFailed = false;
    if (session.idleSessionEvictionTimer) {
      clearTimeout(session.idleSessionEvictionTimer);
      session.idleSessionEvictionTimer = undefined;
    }
    if (session.idleGapRecoveryTimer) {
      clearTimeout(session.idleGapRecoveryTimer);
      session.idleGapRecoveryTimer = undefined;
    }
    session.lastActivity = Date.now();
    session.currentTraceTurnTerminalRecorded = false;
    session.runtimeTerminalSseEmitted = false;

    let promptContent = combined;
    let promptTransform: RuntimeTurnPromptTransform | undefined;
    try {
      const closingOlder = fold && onSteeringFold?.(fold.older);
      beforeTurnStart?.({
        combinedPrompt: combined,
        deliverableMessages: deliverable.map((message) => ({ ...message })),
      });

      if (closingOlder) await closingOlder;

      if (transformTurnPrompt) {
        try {
          const transformed = await transformTurnPrompt({
            sessionName,
            deliverableMessages: deliverable.map((message) => ({ ...message })),
            combinedPrompt: combined,
          });
          if (typeof transformed === "string") {
            promptContent = transformed;
          } else {
            promptTransform = transformed;
            promptContent = transformed.prompt;
          }
        } catch (error) {
          log.warn("Turn prompt transform failed; continuing without it", { sessionName, error });
        }
      }

      // The cut belongs to one surface. The host resolved this turn's surface in `beforeTurnStart` the way
      // it resolved the cut turn's, so a chat named by its canonical id and by its transport address match.
      restartNotice = findRuntimeRestartNotice(
        restartNotices,
        sessionName,
        beforeTurnStart ? session.currentSource : findRuntimeTurnSource(deliverable),
      );
      promptContent = withRuntimeRestartNoticeAppended(promptContent, restartNotice);

      if (traceTurnStart) {
        const traceTurn = await traceTurnStart({
          combinedPrompt: promptContent,
          deliverableMessages: deliverable.map((message) => ({
            ...message,
            ...(message.heldCommands?.length
              ? { commands: [...message.heldCommands, ...(message.commands ?? [])] }
              : {}),
          })),
        });
        if (traceTurn) {
          session.currentTraceTurnId = traceTurn.turnId;
          session.currentTraceTurnStartedAt = traceTurn.startedAt;
          session.currentTraceUserPromptSha256 = traceTurn.userPromptSha256;
          session.currentTraceSystemPromptSha256 = traceTurn.systemPromptSha256;
          session.currentTraceRequestBlobSha256 = traceTurn.requestBlobSha256;
          session.currentCrashRecoveryAttemptId = traceTurn.crashRecoveryAttemptId;
        }
      }
    } catch (error) {
      restoreUnhanded();
      endTurn();
      settlePromptTransform(sessionName, promptTransform, "release", "turn preparation failed");
      session.durableTurnPreparationFailed = true;
      session.turnActive = false;
      session.currentTurnPendingIds = undefined;
      session.currentTurnSuperseded = false;
      session.currentTurnToolStarted = false;
      session.currentTurnInputMutated = false;
      session.currentTurnProviderAcknowledged = false;
      session.currentTraceTurnId = undefined;
      session.currentTraceTurnStartedAt = undefined;
      session.currentTraceUserPromptSha256 = undefined;
      session.currentTraceSystemPromptSha256 = undefined;
      session.currentTraceRequestBlobSha256 = undefined;
      session.currentTraceTurnTerminalRecorded = false;
      session.currentCrashRecoveryAttemptId = undefined;
      session.onTurnComplete = null;
      log.error("Generator: failed to prepare durable turn", { sessionName, error });
      throw error;
    }

    let owedByInterruptedTurn: RuntimeUserMessage[] = [];
    try {
      // Preparing a turn can itself await I/O. It must not extend the budget or
      // turn a cancellation during preparation into a provider delivery.
      const liveCapacityRetryExpired = deliverable.some(
        (message) =>
          message.providerCapacityRetry !== undefined &&
          (capacityRetryRuntime?.now?.() ?? Date.now()) - message.providerCapacityRetry.startedAt >=
            PROVIDER_CAPACITY_MAX_ELAPSED_MS,
      );
      if (restoredRetry || liveCapacityRetryExpired) {
        const finalGate = restoredRetry
          ? await waitForRestoredCapacityRetry(session, deliverable, capacityRetryRuntime)
          : "exhausted";
        if (finalGate !== "ready") {
          settlePromptTransform(sessionName, promptTransform, "release", `capacity retry ${finalGate}`);
          if (finalGate === "cancelled") {
            await reportCapacityRetryCancelled();
            // The event-loop finalizer still owns any attempt prepared above.
            // Do not replace its binding with a successor before terminalization.
            return;
          }
          await reportCapacityRetryExhausted();
          session.turnActive = false;
          session.currentTurnPendingIds = undefined;
          session.onTurnComplete = null;
          session.currentTurnSuperseded = false;
          continue;
        }
      }
      // The transform, durable trace and restored capacity wait all yield. Recheck every atom at handoff.
      const key = session.sessionKey ?? sessionName;
      // A pause can put the same receipt on both the atom and its launch prompt.
      // Classify it before the broader admission check can mask the reason.
      const staleContacts = new Set(deliverable.filter((message) => restartContactConsumed(message, key)));
      const expiredInputs = new Set(
        deliverable.filter((message) => !staleContacts.has(message) && !acceptsRunInput(key, message.launchPrompt)),
      );
      const held = new Set(
        filterQueue(
          deliverable,
          (message) => {
            if (staleContacts.has(message) || expiredInputs.has(message)) return true;
            return !isCurrentTaskDispatch(session.sessionKey, message.launchPrompt) || heldOrSettled(message);
          },
          promptTransform,
        ),
      );
      if (session.done || held.size > staleContacts.size) {
        // The durable row is the sole owner. A mixed cohort's unblocked atoms still belong to the queue.
        session.pendingMessages = session.pendingMessages.flatMap((message) =>
          held.has(message) ? (replacements.get(message) ?? []) : [message],
        );
        const split = replacements.size > 0;
        replacements.clear();
        session.pendingCapacityRetry = undefined;
        session.capacityRetrySnapshotSaved = false;
        settlePromptTransform(
          sessionName,
          promptTransform,
          "release",
          expiredInputs.size ? "automation child run closed" : "work paused",
        );
        endTurn();
        session.turnActive = false;
        session.onTurnComplete = null;
        // A close during trace preparation can leave a durable attempt even
        // though no input reached the provider. Seal only this attempt.
        if (expiredInputs.size && !session.done && session.currentCrashRecoveryAttemptId && onBootstrapCancelled) {
          await onBootstrapCancelled(session.currentCrashRecoveryAttemptId, "automation_child_run_closed");
        }
        if (split && !session.done) {
          if (!session.currentCrashRecoveryAttemptId) {
            session.currentTurnPendingIds = undefined;
            session.currentTurnSuperseded = false;
            continue;
          }
          // The traced request never reached the provider. A survivor can
          // share its ID with the carrier. Stash it as unhanded, even when
          // this provider cannot safely replay an interrupted attempt.
          session.durableTurnPreparationFailed = true;
        }
        return;
      }
      // Preparation may have yielded to closure or abandonment. The host must
      // seal the unused attempt before a successor can take its place.
      let cancelled: CancelledBootstrapInput["reason"] | undefined;
      if (staleContacts.size) {
        // A concurrent handoff invalidates only that restored atom. Rebuild
        // the turn for any unrelated messages that arrived alongside it.
        session.pendingMessages = session.pendingMessages.filter((m) => !staleContacts.has(m));
        session.pendingCapacityRetry = undefined;
        cancelled = "restart_input_already_delivered";
      } else {
        for (const message of deliverable) {
          cancelled = bootstrapInputRejection(message);
          if (cancelled) break;
        }
      }
      // A restored input the provider already took, or another turn holds, never goes out twice. A composed atom
      // gives back only the inputs still owed, in their order; the next pass composes them again. A replay the host
      // marked, with the attempt nonce of the turn that holds or took the input, is the same delivery.
      const restartTaken = cancelled
        ? new Map()
        : checkOwnership(() => reconcileRestartInputs(session, deliverable, arrivedAs), promptTransform);
      if (restartTaken.size) {
        recordRestartInputDropped(session, sessionName, restartTaken, "handoff");
        session.pendingMessages = applyRestartReplacements(session.pendingMessages, restartTaken);
        cancelled = "restart_input_already_delivered";
      }
      // Preparation may have awaited I/O. Cancel that attempt, remove just
      // invalid notices and let survivors prepare their own fresh prompt.
      const lost = cancelled ? [] : deliverable.filter(lostNotice);
      if (lost.length) session.pendingMessages = session.pendingMessages.filter((m) => !lost.includes(m));
      const notesChanged =
        !cancelled && !lost.length && deliverable.some((message) => message.refreshBoundNotes?.(message));
      if (cancelled || notesChanged || lost.length) {
        const reason = cancelled ?? (lost.length ? "native_wake_invalidated" : "bound_notes_changed");
        // An invalid supplement is terminal. A changed note set leaves the
        // carrier queued for fresh preparation, never yield the stale attempt.
        if (cancelled && !staleContacts.size && !restartTaken.size) discardRetryCohort();
        settlePromptTransform(sessionName, promptTransform, "release", reason);
        if (lost.length) endTurn();
        if (session.currentCrashRecoveryAttemptId) {
          if (!onBootstrapCancelled) return;
          const attemptId = session.currentCrashRecoveryAttemptId;
          await onBootstrapCancelled(attemptId, reason);
          if (session.currentCrashRecoveryAttemptId && session.currentCrashRecoveryAttemptId !== attemptId) return;
          session.currentCrashRecoveryAttemptId = undefined;
        }
        session.currentTraceTurnId = undefined;
        session.currentTurnPendingIds = undefined;
        session.onTurnComplete = null;
        session.turnActive = false;
        continue;
      }
      session.pendingCapacityRetry = undefined;
      session.capacityRetrySnapshotSaved = false;
      // Not consumed here: the adapter can still fail before it sends the prompt. The host consumes it on the
      // provider's first event for this turn (`acknowledgeRuntimeRestartNotice`); a turn that fails to prepare,
      // a capacity wait that gives up, or an adapter that fails before sending leaves it waiting.
      session.restartNoticeInFlight = restartNotice
        ? { notices: restartNotices, sessionName, notice: restartNotice }
        : undefined;
      const output = {
        type: "user" as const,
        message: { role: "user" as const, content: promptContent },
        session_id: "",
        parent_tool_use_id: null,
        clientMessageId,
        replay,
        terminalReplayAllowed,
        runtimeOptions: {
          model: session.currentModel,
          effort: isCloneSeedClaudeTurn(session, deliverable) ? CLONE_SEED_TURN_EFFORT : session.currentEffort,
          thinking: session.currentThinking,
        },
      };
      const claims = deliverable.flatMap((m) =>
        m.restartReceipt && !m.restartReceipt.committed ? [m.restartReceipt] : [],
      );
      try {
        // No yield receipt or in-memory handoff may survive a failed claim.
        const afterCommit: Array<() => void> = [];
        const transfer = () => {
          if (claims.length) dbClaimRestartHeldInputs(claims);
          for (const message of deliverable) {
            const binding = message.launchPrompt?.[bootstrapBinding];
            const confirm = binding?.onRestartYield?.();
            if (confirm) afterCommit.push(confirm);
            if (binding?.receipt && session.currentCrashRecoveryAttemptId && session.traceRunId && message.pendingId) {
              recordLocalInboxSystemEvent(binding.receipt, "bootstrap_yielded", {
                sessionKey: session.sessionKey,
                runId: session.traceRunId,
                pendingId: message.pendingId,
                attemptId: session.currentCrashRecoveryAttemptId,
              });
            }
            if (message.boundNotes) transferBootstrapNotes(message.boundNotes);
          }
        };
        commitRestartContacts(deliverable, key, () => {
          if (deliverable.some((message) => message.boundNotes || message.launchPrompt?.[bootstrapBinding]))
            getDb().transaction(transfer).immediate();
          else transfer();
        });
        for (const confirm of afterCommit) confirm();
        for (const claim of claims) claim.committed = true;
        for (const message of deliverable) {
          delete message.unhandedAfterFailure;
          for (const part of message.foldedFrom ?? []) delete part.unhandedAfterFailure;
        }
      } catch (error) {
        // Nothing reached the adapter. Keep the durable attempt attached for
        // terminalization, but let pre-yield recovery carry the whole queue.
        session.durableTurnPreparationFailed = true;
        restoreUnhanded();
        session.turnActive = false;
        session.currentTurnPendingIds = undefined;
        session.onTurnComplete = null;
        settlePromptTransform(sessionName, promptTransform, "release", "restart claim failed");
        throw error;
      }
      for (const message of deliverable) {
        const binding = message.launchPrompt?.[bootstrapBinding];
        const parentReceipt = parentWakeReceipt(message.launchPrompt);
        if (!binding && !parentReceipt && !message.boundNotes) continue;
        // History can be reconstructed on a later cold start. A bound input
        // belongs there only after its final veto and the required receipt.
        const saveInput = (prompt: RuntimeLaunchPrompt, turnId?: string) => {
          try {
            const entry = getSessionByName(sessionName);
            saveMessage(
              sessionName,
              "user",
              resolvePersistedUserText(prompt),
              entry?.providerSessionId ?? entry?.sdkSessionId,
              {
                agentId: session.agentId,
                turnId,
                channel: prompt.source?.channel ?? prompt.context?.channelId,
                accountId: prompt.source?.accountId ?? prompt.context?.accountId,
                chatId: prompt.source?.chatId ?? prompt.context?.chatId,
                sourceMessageId: prompt.source?.sourceMessageId ?? prompt.context?.messageId,
                commands: prompt.commands,
              },
            );
          } catch (error) {
            // The handoff receipt was committed. A history write cannot undo delivery.
            log.error("Could not record bound input history", { sessionName, error });
          }
        };
        for (const [index, note] of message.boundNotes?.entries() ?? []) {
          saveInput(note, message.pendingId ? `${message.pendingId}:note:${note.inboxId ?? index}` : undefined);
        }
        if (parentReceipt) saveInput(message.launchPrompt!, `native-parent:${parentReceipt}`);
        else if (binding) saveInput(message.launchPrompt!, message.pendingId);
      }
      // Only a successful handoff spends the schedule. Recovery may still
      // pause the unyielded atom under its previous physical client ID.
      if (restoredRetry) {
        for (const message of deliverable) {
          if (message.providerCapacityRetry) {
            const { startedAt, retries } = message.providerCapacityRetry;
            message.providerCapacityRetry = { startedAt, retries };
          }
          message.replay = false;
        }
      }
      settlePromptTransform(sessionName, promptTransform, "commit");
      // The ledger receipts of the restored atoms of this turn, folded ones included, are written when the
      // provider acknowledges the turn (`acknowledgeRestartHandoffs`), never here: a stop before that must
      // restore them again, and nothing written here can fail the handoff or be left behind by it.
      // A released input from the pause carries the restarts it owes under a new delivery ID that no restore
      // registered: list them now, so the provider's acknowledgement of this turn writes their receipts too and a
      // sibling that expires later does not give back a report whose input ran (CDX-B26.3 of 0f649a8, order B).
      // The released input may be the carrier or a part folded under a newer one (B1 of 91e182e): each input is
      // listed under its own delivery ID with the epochs it owes itself.
      for (const message of deliverable) {
        for (const input of [message, ...(message.foldedFrom ?? [])]) {
          if (!input.pendingId || !input.launchPrompt?._workOriginal) continue;
          for (const epoch of restartEpochsOfInput(input))
            registerRestartHandoff(session.sessionKey, input.pendingId, epoch);
        }
      }
      session.restartReceiptPendingIds = deliverable.flatMap(restartInputIds);
      session.restartReceiptAttempt = restartAttempt;
      session.restartTurnTaken = false;
      const turnIds = new Set(session.currentTurnPendingIds ?? []);
      session.currentTurnActiveAtoms = session.pendingMessages.filter(
        (message) => message.pendingId !== undefined && turnIds.has(message.pendingId),
      );
      // The new attempt nonce replaces the old one only now: a failure before this point leaves the replay as it was.
      for (const message of deliverable) {
        message.restartAttempt = restartAttempt;
        // The parts of a composed atom are held by this turn too: a later interruption folds them under a new
        // carrier and judges each one by the nonce of the last turn that held it.
        for (const part of message.foldedFrom ?? []) part.restartAttempt = restartAttempt;
      }
      claimRestartHandoffs(session.sessionKey, session.restartReceiptPendingIds, session, restartAttempt);
      session.currentTurnHandedOff = true;
      yield output;
      await turnCompleted;
    } finally {
      session.restartNoticeInFlight = undefined;
      // What a superseded turn still owes and no successor carries is read before its claims are released.
      owedByInterruptedTurn =
        session.interrupted && session.currentTurnSuperseded
          ? owedActiveRestartAtoms(session, getRuntimeMessagesAfterTurn(session, yieldedIds))
          : [];
      // Taken by the provider, the inputs were settled at its first event. Otherwise they stay restorable.
      if (session.restartReceiptPendingIds) {
        releaseRestartHandoffs(session.sessionKey, session.restartReceiptPendingIds, session);
        session.restartReceiptPendingIds = undefined;
        session.restartReceiptAttempt = undefined;
      }
      endTurn();
    }

    const pendingAfterTurn = getRuntimeMessagesAfterTurn(session, yieldedIds);
    if (session.interrupted && session.currentTurnSuperseded) {
      const queuedBefore = session.pendingMessages.length;
      // The restored inputs the interrupted turn still owed go first, each under its own authority, as new
      // deliveries of their own: the interruption could not carry them and the provider did not take them.
      session.pendingMessages = [
        ...owedByInterruptedTurn.map((atom) => ({ ...atom, clientMessageId: undefined })),
        ...pendingAfterTurn,
      ];
      log.info("Generator: superseded turn interrupted, releasing successor", {
        sessionName,
        cleared: queuedBefore - session.pendingMessages.length,
        remaining: session.pendingMessages.length,
      });
      session.interrupted = false;
    } else if (session.interrupted) {
      session.pendingMessages = pendingAfterTurn;
      log.info("Generator: provider interrupted unexpectedly, keeping queue for replay", {
        sessionName,
        count: session.pendingMessages.length,
      });
      session.interrupted = false;
    } else {
      session.pendingMessages = pendingAfterTurn;
      log.info("Generator: turn complete", {
        sessionName,
        cleared: deliverable.length,
        remaining: session.pendingMessages.length,
      });
    }
    session.currentTurnPendingIds = undefined;
    session.currentTurnActiveAtoms = undefined;
    session.currentTurnSuperseded = false;
    session.currentTurnYieldContinuationId = undefined;
  }
}
