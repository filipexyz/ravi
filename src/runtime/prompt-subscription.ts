import {
  readNativeWake,
  nativeWakeDestination,
  acceptNativeWake,
  reconcileNativeWakes,
  nativeWakeAlreadyOwned,
  admittedWakeDestination,
  saveNativeNotes,
} from "./background-task-target.js";
import {
  loadRestartTransfers,
  removeRestartTransfer,
  restartTransferIdentity,
  saveRestartTransfer,
} from "./restart-transfer-store.js";
import { DecisionDispatchRejectedError } from "../decisions/model.js";
import { isDeepStrictEqual } from "node:util";
import { listLocalInboxEvents } from "../inbox/local-db.js";
import { buildDaemonRestartResumePrompt } from "./daemon-restart-resume.js";
import { dbGetDaemonRestartPendingMessages, dbGetDaemonRestartSessionSnapshot } from "../router/router-db.js";
import type { RuntimeUserMessage } from "./host-session.js";
import { getSession, getSessionByName } from "../router/sessions.js";
import {
  captureStartTarget,
  findRejectedRuntimeStart,
  retainedBootstrap,
  firstBootstrapDependent,
  type BootstrapState,
  isBootstrap,
  preserveRejectedRuntimeStart,
} from "./start-admission-inbox.js";
import {
  runtimeStartReceiptKey,
  manualRetainedItem,
  RecoveryTargetChanged,
  RuntimePlanningFailure,
  RuntimeStartCapacityError,
} from "./start-admission.js";
import {
  assertRecoveryTarget,
  attachDebounceNote,
  holdDebounceBatch,
  debounceRecorded,
  markDebounceAttempt,
  pruneDebounceReceipts,
  releaseDebounce,
  settleDebounce,
  stageDebounce,
  transferDebounceToInbox,
} from "./debounce-store.js";
import {
  manualNativeWakeValid,
  RETAINED_START_RESUME_INTERVAL_MS,
  resumeRetainedStarts,
  type RetainedStartDecision,
} from "./start-admission-resume.js";
import { admitTaskDispatch } from "../tasks/dispatch-admission.js";
import { admitDecisionAnswer } from "../decisions/delivery.js";
import { admitReviewBootstrap } from "../channels/slack/thread-review-admission.js";
import { admitThreadAttention } from "../channels/slack/thread-attention-admission.js";
import { admitThreadWaitBlocked } from "../threads/wait-blocked-admission.js";
import {
  PendingRestartTransfer,
  RejectedRestartScope,
  restartTransferRefused,
  restartTransferScope,
  completeWorkStop,
  drainReleasedWork,
  type ReleasedWaitExpiry,
  holdPausedInput,
  sessionKeyForWork,
  recoverReassignedInputs,
  retainReleasedInput,
  workInputRecorded,
} from "./work-pause.js";
import { consumeWorkControl } from "./work-control.js";
import { projectChannelRuntimeEvent } from "../channels/runtime-events.js";
import { StringCodec, type JsMsg } from "nats";
import { getNats, nats } from "../nats.js";
import {
  SESSION_STREAM,
  ensureSessionPromptInfrastructure,
  getConsumerName,
  type EnsureSessionPromptInfrastructureOptions,
} from "../omni/session-stream.js";
import { isSqliteCapacityError, SQLITE_CAPACITY_USER_MESSAGE } from "../db/write-retry.js";
import { logger } from "../utils/logger.js";
import {
  bootstrapBinding,
  recoveryTarget,
  resolveNativeWake,
  releasedInput,
  heldNoteId,
  isThreadAttentionPrompt,
  isBoundToSessionName,
  type RuntimeLaunchPrompt,
} from "./message-types.js";
import { classifyTurnProvenance } from "./turn-provenance.js";
import type { RuntimeSessionPoolSnapshot } from "./session-pool.js";
import { formatUserFacingTurnFailure } from "./public-failure.js";
import { PERSON_FAILURE_SENTENCES } from "./person-failure-sentence.js";

const log = logger.child("runtime:prompt-subscription");
const PROMPT_INTAKE_BATCH_SIZE = 8;
const PROMPT_DISPATCH_RETRY_DELAY_MS = 5_000;
const PROMPT_ACK_PROGRESS_INTERVAL_MS = 30_000;
const START_CAPACITY_RETRY_DELAYS_MS = [1_000, 5_000] as const;

// Keep the validator off the wire. The dispatcher and launcher already
// check recovery targets after planning, before enqueue and before start.
function nativeWakeGuard(id: string, key: string, manualItem?: string) {
  let admitted = false;
  const binding = readNativeWake(id)?.binding;
  // A different name can still belong to the original owner. Only an
  // absent destination retires a credential-held input.
  const resolve = () => {
    const destination = admitted && binding ? admittedWakeDestination(binding) : readNativeWake(id)?.name;
    if (destination && manualItem && !manualNativeWakeValid(manualItem, key)) {
      acceptNativeWake(id);
      return undefined;
    }
    return destination;
  };
  return {
    resolve: Object.assign(resolve, {
      proof: binding ? { id, binding, manual: manualItem ? { item: manualItem, key } : undefined } : undefined,
    }),
    check(name: string) {
      if (resolve() !== name) throw new RecoveryTargetChanged();
    },
    accept() {
      admitted = true;
      acceptNativeWake(id);
    },
  };
}

/** A live delivery stays with the subscription until its debounce batch settles. */
export interface DeferredPromptDelivery {
  receipt: string;
  attachNote(receipt: string | undefined, joined: RuntimeLaunchPrompt): void;
  inLane(work: () => Promise<void>): Promise<void>;
  admit(prompt: RuntimeLaunchPrompt, run: () => Promise<void>, receipts: string[]): Promise<void>;
  accept(): void;
  reject(error: unknown, buffered: RuntimeLaunchPrompt): Promise<void>;
}

export interface RuntimePromptSubscriptionOptions {
  isRunning(): boolean;
  canAcceptPrompt(sessionName: string): boolean;
  isHostStopping?(): boolean;
  /** The producer owns lifecycle and cancellation. The runtime orders only the original envelopes. */
  bootstrapState?(sessionKey: string, prompt: RuntimeLaunchPrompt): BootstrapState;
  bootstrapHeldInput?(sessionName: string, prompt: RuntimeLaunchPrompt): string | undefined;
  bootstrapRunId?(sessionName: string, sessionKey: string): string | undefined;
  getStreamingSessionCount(): number;
  getRuntimeSessionPoolSnapshot?(): RuntimeSessionPoolSnapshot;
  ensurePromptInfrastructure?(options?: EnsureSessionPromptInfrastructureOptions): Promise<void>;
  promptAckProgressIntervalMs?: number;
  startCapacityRetryDelaysMs?: readonly number[];
  /** How often saved capacity refusals are retried; 0 disables the timer (tests drive it by hand). */
  retainedStartResumeIntervalMs?: number;
  markConsumerReady(): void;
  stopPausedWork?(keys: string[]): void;
  retryPausedSuccessors?(): void;
  /** The deadline rule for a released credential wait held for an agent the session no longer runs (N5 of b3b94e5). */
  releasedWaitExpiry?: ReleasedWaitExpiry;
  /** `receipt` is the local admission receipt; `supplement` binds a retained note to its bootstrap. */
  handlePrompt(
    sessionName: string,
    prompt: RuntimeLaunchPrompt,
    receipt?: string,
    supplement?: string,
    defer?: () => DeferredPromptDelivery,
  ): Promise<void>;
}

export class RuntimePromptSubscription {
  active = false;
  promptsReceived = 0;
  private healthTimer: ReturnType<typeof setInterval> | null = null;
  private resumeTimer: ReturnType<typeof setInterval> | null = null;
  private resumeInFlight: Promise<RetainedStartDecision[]> | null = null;
  private healthProbeInFlight = false;
  private reconcilingWakes = false;
  private readyDispatches = 0;
  private dispatchYield: Promise<void> | null = null;
  // Map insertion order is the pull order, including a message held across a yield.
  // Remove each delivery synchronously on handoff. Started work owns its own ACK.
  private readonly awaitingDispatch = new Map<JsMsg, (() => Promise<void>) | null>();
  private fenceFlush: Promise<void> | undefined;
  // Replay the database transfer once per snapshot. Each transport delivery still owns its ACK.
  private readonly pendingRestarts = new Map<
    string,
    { pending: PendingRestartTransfer; deliveries: Set<JsMsg>; saved: boolean }
  >();
  private readonly failedTransfers = new Set<string>();
  private readonly releaseCursor = { position: 0, id: 0 };
  private readonly scheduledReleaseLanes = new Set<string>();
  private readonly runningRestartWakes = new Set<Promise<void>>();
  private readonly sessionDispatchTails = new Map<string, Promise<void>>();

  constructor(private readonly options: RuntimePromptSubscriptionOptions) {}

  subscribe(): void {
    void this.run();
  }

  startHealthCheck(): void {
    this.startRetainedStartResume();
    const healthCheckIntervalMs = 30_000;
    this.healthTimer = setInterval(() => {
      if (!this.options.isRunning()) return;
      if (this.active && !this.reconcilingWakes) {
        this.reconcilingWakes = true;
        void reconcileNativeWakes()
          .catch((error) => log.warn("Native task wake reconciliation failed", { error }))
          .finally(() => {
            this.reconcilingWakes = false;
          });
      }

      if (!this.active) {
        const runtimeSessionPool = this.options.getRuntimeSessionPoolSnapshot?.();
        log.warn("Subscriber health check: prompt subscription INACTIVE - forcing resubscribe", {
          promptsReceived: this.promptsReceived,
          streamingSessions: runtimeSessionPool?.active ?? this.options.getStreamingSessionCount(),
          runtimeSessionPoolLimit: runtimeSessionPool?.limit,
          pendingStarts: runtimeSessionPool?.pendingStarts,
        });
        this.emitRuntimeSessionPoolGauge(runtimeSessionPool);
        this.subscribe();
      } else {
        const runtimeSessionPool = this.options.getRuntimeSessionPoolSnapshot?.();
        log.debug("Subscriber health check: OK", {
          promptsReceived: this.promptsReceived,
          streamingSessions: runtimeSessionPool?.active ?? this.options.getStreamingSessionCount(),
          runtimeSessionPoolLimit: runtimeSessionPool?.limit,
          pendingStarts: runtimeSessionPool?.pendingStarts,
        });
        this.emitRuntimeSessionPoolGauge(runtimeSessionPool);
        this.ensurePromptInfrastructureForHealthCheck();
      }
    }, healthCheckIntervalMs);
  }

  stopHealthCheck(): void {
    if (this.resumeTimer) {
      clearInterval(this.resumeTimer);
      this.resumeTimer = null;
    }
    if (!this.healthTimer) {
      return;
    }
    clearInterval(this.healthTimer);
    this.healthTimer = null;
  }

  private async run(): Promise<void> {
    if (this.active) {
      log.warn("Prompt subscription already active, skipping duplicate");
      return;
    }
    this.active = true;

    log.info("Subscribing to SESSION_PROMPTS JetStream stream");

    const sc = StringCodec();

    let intakeFenced = false;
    try {
      const nc = getNats();
      const js = nc.jetstream();

      const consumerName = getConsumerName();
      await this.ensurePromptInfrastructure({ force: true });

      let batchSize = 0;
      while (this.options.isRunning()) {
        try {
          const consumer = await js.consumers.get(SESSION_STREAM, consumerName);
          const messages = await consumer.consume({
            expires: 2000,
            // The nats.js default keeps a consume loop alive while stream/consumer
            // resources are missing. Ravi owns this durable, so fail fast and let
            // the outer loop recreate the JetStream infrastructure.
            abort_on_missing_resource: true,
          });

          this.options.markConsumerReady();

          for await (const msg of messages) {
            this.awaitingDispatch.set(msg, null);
            // A buffered iterator can keep dispatching entirely in microtasks.
            // Let due timers (especially the boot heartbeat) run, then check
            // ownership before accepting the next message, even across pulls.
            if (batchSize === PROMPT_INTAKE_BATCH_SIZE) {
              await delay(1);
              batchSize = 0;
            }
            batchSize++;
            if (!this.awaitingDispatch.has(msg) || !this.options.isRunning()) {
              await this.fencePending();
              break;
            }

            let prompt: RuntimeLaunchPrompt;
            try {
              const raw = sc.decode(msg.data);
              prompt = JSON.parse(raw) as RuntimeLaunchPrompt;
              delete prompt._workReceipt;
              delete prompt._workRetry;
              delete prompt._workOriginal;
            } catch (err) {
              log.error("Failed to parse session prompt", {
                error: err,
                subject: msg.subject,
              });
              this.awaitingDispatch.delete(msg);
              msg.nak();
              continue;
            }

            let sessionName = msg.subject.split(".")[2];
            if (prompt._backgroundTask || prompt._nativeWakeId !== undefined) {
              // Before receipt, control processing or lane selection, including broker redelivery.
              try {
                const destination = readNativeWake(prompt._nativeWakeId);
                if (!destination) {
                  this.awaitingDispatch.delete(msg);
                  msg.ack();
                  continue;
                }
                sessionName = destination.name;
                prompt = destination.prompt;
              } catch (error) {
                log.warn("Cannot resolve native wake", { error });
                this.awaitingDispatch.delete(msg);
                msg.nak(PROMPT_DISPATCH_RETRY_DELAY_MS);
                continue;
              }
            }
            let canAcceptPrompt = false;
            try {
              canAcceptPrompt = this.options.canAcceptPrompt(sessionName);
            } catch (error) {
              log.error("Failed to evaluate runtime prompt intake fence", {
                sessionName,
                error,
              });
            }
            if (!canAcceptPrompt) {
              intakeFenced = true;
              log.warn("Runtime prompt intake fenced before acknowledgement", {
                sessionName,
                subject: msg.subject,
              });
              await this.fencePending();
              break;
            }

            // A human control cannot wait behind the work it stops, including retries in a busy lane.
            if (prompt._workControl) {
              this.awaitingDispatch.delete(msg);
              await this.acceptControl(sessionName, prompt, msg);
              continue;
            }
            // Receipt is independent of both pool capacity and the session dispatch tail.
            // Keep event publication ordered before a possible immediate rejection.
            this.schedulePromptDispatch(sessionName, prompt, msg);
          }

          if (!this.options.isRunning() || intakeFenced) {
            break;
          }

          log.debug("Prompt pull window ended, renewing", {
            promptsReceived: this.promptsReceived,
          });
        } catch (err) {
          if (!this.options.isRunning()) {
            break;
          }

          if (isPromptBootstrapError(err)) {
            log.warn("Prompt pull unavailable during bootstrap, re-ensuring stream/consumer", { error: err });
            await this.ensurePromptInfrastructure({ force: true });
          } else {
            log.error("Prompt subscription error - will reconnect pull", {
              error: err,
            });
          }

          await delay(1000);
        }
      }
    } catch (err) {
      log.error("Prompt subscription setup error", { error: err });
    } finally {
      this.active = false;
      log.warn("Prompt subscription ended", {
        running: this.options.isRunning(),
        promptsReceived: this.promptsReceived,
      });
      if (this.options.isRunning() && !intakeFenced) {
        setTimeout(() => this.subscribe(), 1000);
      }
    }
  }

  private async acceptControl(sessionName: string, prompt: RuntimeLaunchPrompt, msg: JsMsg): Promise<void> {
    try {
      const result = consumeWorkControl(sessionName, prompt);
      if (result?.stopped) {
        this.options.stopPausedWork?.(result.stopped);
        completeWorkStop(result.receipt);
      }
      if (result?.resumed) void this.drainReleased();
      if (result && prompt.source) {
        await nats.emit(`ravi.session.${sessionName}.response`, {
          response: result.reply,
          target: prompt.source,
          _emitId: result.receipt,
          _pid: process.pid,
          _v: 2,
        });
        if (prompt._channelBackend)
          await projectChannelRuntimeEvent({
            metadata: prompt._channelBackend,
            event: { type: "turn.complete", usage: { inputTokens: 0, outputTokens: 0 } },
          });
      }
      msg.ack();
    } catch (error) {
      log.error("Could not commit or acknowledge work control", { sessionName, error });
      msg.nak(PROMPT_DISPATCH_RETRY_DELAY_MS);
    }
  }

  // Intake has closed. Only an already admitted wake can still be handing
  // a failed transfer back to this subscription. Never drain ordinary lanes.
  async finishRestartWakes(): Promise<void> {
    await Promise.allSettled(this.runningRestartWakes);
  }

  recoverPendingRestarts(): void {
    recoverReassignedInputs();
    for (const pointer of loadRestartTransfers()) {
      const [epoch, key, ...fields] = pointer;
      const requiredRun = typeof fields[0] === "object" ? fields[0].runId : undefined;
      const scope = fields.flatMap((field) => (typeof field === "string" ? [field] : []));
      const identity = JSON.stringify(pointer);
      if (!this.pendingRestarts.has(identity))
        this.pendingRestarts.set(identity, {
          pending: new PendingRestartTransfer(epoch, key, undefined, scope, requiredRun),
          deliveries: new Set(),
          saved: true,
        });
    }
    this.retryPendingRestarts();
  }

  // Shutdown must only transfer ownership. Never launch released work here.
  retryPendingRestarts(stopping = false): void {
    const failures: unknown[] = [];
    for (const [identity, group] of this.pendingRestarts) {
      const { pending, deliveries } = group;
      try {
        pending.retry();
      } catch (error) {
        log.warn("Could not settle paused restart delivery", {
          error,
          pendingRestarts: this.pendingRestarts.size,
          deliveries: deliveries.size,
        });
        if (!group.saved) {
          try {
            saveRestartTransfer(identity);
            group.saved = true;
          } catch (storageError) {
            log.error("Paused restart transfer has no durable retry", { error: storageError });
            failures.push(storageError);
          }
        }
        // Progress can extend an ACK deadline, but cannot extend stream retention.
        for (const msg of deliveries) {
          try {
            msg.working();
          } catch (progressError) {
            log.warn("Failed to renew paused restart acknowledgement", { error: progressError });
          }
        }
        continue;
      }
      if (group.saved) {
        try {
          removeRestartTransfer(identity);
        } catch (error) {
          // A later boot can safely recheck an already claimed snapshot.
          log.warn("Could not retire committed restart transfer", { error });
        }
      }
      this.pendingRestarts.delete(identity);
      for (const msg of deliveries) {
        try {
          msg.ack();
        } catch (error) {
          log.warn("Failed to acknowledge committed restart transfer", { error });
        }
      }
    }
    if (stopping && failures.length) throw new AggregateError(failures, "Paused restart transfers could not be saved");
  }

  // Manual and automatic recovery must use the same receipt. Never
  // launch a saved copy after a thread closes or a generation changes.
  private async readmit(
    name: string,
    saved: RuntimeLaunchPrompt,
    run: (prompt: RuntimeLaunchPrompt) => Promise<void>,
    receipt?: string,
  ): Promise<"accepted" | "superseded"> {
    if (!saved._backgroundTask && saved._nativeWakeId === undefined) return this.admitAndRun(name, saved, run);
    const id = saved._nativeWakeId;
    const wake = readNativeWake(id);
    if (!id || !wake) return "superseded";
    if (wake.name !== name) throw new RecoveryTargetChanged();
    const manual = manualRetainedItem(receipt);
    const guard = nativeWakeGuard(id, runtimeStartReceiptKey(id, wake.prompt, id), manual);
    try {
      guard.check(name);
      const outcome = await this.admitAndRun(name, wake.prompt, async (accepted) => {
        guard.check(name);
        const notes = wake.notes;
        if (notes) {
          accepted = {
            ...accepted,
            prompt: accepted.prompt + notes.prompt,
            ...(notes.commands?.length ? { commands: [...(accepted.commands ?? []), ...notes.commands] } : {}),
          };
        }
        await run({ ...accepted, [resolveNativeWake]: guard.resolve });
      });
      guard.accept();
      return outcome;
    } catch (error) {
      // Invalidated work is terminal. A rename still needs a fresh lane.
      if (error instanceof RecoveryTargetChanged && !readNativeWake(id)) return "superseded";
      throw error;
    }
  }

  private drainReleased(): Promise<void> {
    this.retryPendingRestarts();
    this.options.retryPausedSuccessors?.();
    return drainReleasedWork(
      async (name, prompt, admitted, sessionKey, createdAt) => {
        // This queue owns the next retry. Never wait out live intake backoff.
        const run = async (accepted: RuntimeLaunchPrompt) => {
          if (retainReleasedInput(prompt)) return;
          await this.options.handlePrompt(name, {
            ...accepted,
            ...(prompt[releasedInput] && { [releasedInput]: prompt[releasedInput] }),
            ...(prompt._workRetry ? { _workRetry: prompt._workRetry } : {}),
            // The claim checked the agent, but admission awaits before the start: every start check refuses
            // another agent too, and the input waits for its own one (B24, SEG-N1 of 80a90e0).
            [recoveryTarget]: {
              sessionKey,
              createdAt,
              ...(prompt._workOriginal?.agentId ? { agentId: prompt._workOriginal.agentId } : {}),
            },
          });
        };
        if (admitted && prompt._taskAssignmentId) await admitTaskDispatch(name, prompt, run, "resume_admitted");
        else if (admitted) await run(prompt);
        else await this.readmit(name, prompt, run, prompt._workReceipt);
      },
      {
        cursor: this.releaseCursor,
        busy: (name) => this.scheduledReleaseLanes.has(name),
        beforeNext: () => this.waitForDispatchTurn(),
        inLane: async (name, work) => {
          if (this.scheduledReleaseLanes.size >= 100 || this.scheduledReleaseLanes.has(name)) return;
          this.scheduledReleaseLanes.add(name);
          try {
            await this.runInSessionLane(name, work);
          } finally {
            this.scheduledReleaseLanes.delete(name);
          }
        },
        canClaim: (name) => this.options.isRunning() && this.options.canAcceptPrompt(name),
      },
      this.options.releasedWaitExpiry,
    ).catch((error) => log.error("Held work dispatch failed", { error }));
  }

  private emitRuntimeSessionPoolGauge(snapshot: RuntimeSessionPoolSnapshot | undefined): void {
    if (!snapshot) return;
    nats
      .emit("ravi.runtime.session_pool.gauge", {
        ...snapshot,
        source: "prompt-subscription.health",
      })
      .catch((error) => {
        log.warn("Failed to emit runtime session pool gauge", { error });
      });
  }

  // Do not wait for a receipt, provider or lane to settle to give an unstarted
  // delivery back. Fatal hosts may exit immediately after this bounded flush.
  fencePending(): Promise<void> | undefined {
    if (!this.awaitingDispatch.size) return this.fenceFlush;
    const rejections: Promise<void>[] = [];
    for (const [msg, reject] of this.awaitingDispatch) {
      this.awaitingDispatch.delete(msg);
      if (reject) rejections.push(reject());
      try {
        msg.nak(PROMPT_DISPATCH_RETRY_DELAY_MS);
      } catch (error) {
        log.warn("Failed to NAK fenced prompt", { sessionName: msg.subject.split(".")[2], error });
      }
    }
    this.fenceFlush = this.flushFence(rejections);
    return this.fenceFlush;
  }

  private async flushFence(rejections: Promise<void>[]): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const nc = getNats();
      // Flush NAKs first, even if a receipt publication never completes.
      const flushed = Promise.all([nc.flush(), ...rejections]).then(async () => {
        if (rejections.length) await nc.flush();
      });
      await Promise.race([
        flushed,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Fenced prompt flush timed out")), 1000);
        }),
      ]);
    } catch (error) {
      log.warn("Unable to confirm fenced prompt transport cleanup", { error });
    } finally {
      clearTimeout(timer);
    }
  }

  // A single receipt can unblock many short session lanes simultaneously.
  // Share one timer and recheck the budget when the other waiters wake up.
  private async waitForDispatchTurn(): Promise<void> {
    while (this.readyDispatches >= PROMPT_INTAKE_BATCH_SIZE) {
      this.dispatchYield ??= delay(1).then(() => {
        this.readyDispatches = 0;
        this.dispatchYield = null;
      });
      await this.dispatchYield;
    }
    this.readyDispatches++;
  }

  private renewAck(sessionName: string, msg: JsMsg) {
    const progressTimer = setInterval(() => {
      try {
        msg.working();
      } catch (error) {
        log.warn("Failed to renew pending prompt acknowledgement", {
          sessionName,
          subject: msg.subject,
          error,
        });
      }
    }, this.options.promptAckProgressIntervalMs ?? PROMPT_ACK_PROGRESS_INTERVAL_MS);
    progressTimer.unref?.();

    return progressTimer;
  }

  private schedulePromptDispatch(sessionName: string, prompt: RuntimeLaunchPrompt, msg: JsMsg): void {
    const intake = captureStartTarget(sessionName);
    // Capture once per delivery. Admission can replace the prompt before a refusal.
    const provenance = classifyTurnProvenance({ prompt });
    const presence = promptPresence(prompt, provenance.background);
    const receipt = this.emitPromptReceipt(sessionName, prompt, provenance, presence);
    const previous = this.sessionDispatchTails.get(sessionName) ?? Promise.resolve();
    const progressTimer = this.renewAck(sessionName, msg);
    this.awaitingDispatch.set(msg, async () => {
      clearInterval(progressTimer);
      if (prompt._skipTurn) return;
      const reason = this.options.isHostStopping?.() ? "host_stopping" : "ownership_lost";
      await receipt;
      await this.emitAdmissionRejected(sessionName, presence, reason);
    });

    let dispatch!: Promise<void>;
    dispatch = previous
      .then(async () => {
        if (!this.awaitingDispatch.has(msg)) return;
        await receipt;
        await this.waitForDispatchTurn();
        if (!this.awaitingDispatch.has(msg)) return;
        if (!this.options.canAcceptPrompt(sessionName)) {
          await this.fencePending();
          return;
        }
        this.awaitingDispatch.delete(msg);
        if (prompt._daemonRestartResume && !prompt._daemonRestartResume.noticeOnly)
          this.runningRestartWakes.add(dispatch);
        try {
          await this.dispatchPrompt(sessionName, prompt, msg, presence, intake);
        } finally {
          this.runningRestartWakes.delete(dispatch);
        }
      })
      .catch(async (error) => {
        this.awaitingDispatch.delete(msg);
        await this.emitAdmissionRejected(sessionName, presence, "dispatch_failed");
        log.error("Unexpected prompt dispatch lane failure", {
          sessionName,
          subject: msg.subject,
          error,
        });
        try {
          msg.nak(PROMPT_DISPATCH_RETRY_DELAY_MS);
        } catch (nakError) {
          log.warn("Failed to NAK prompt after dispatch lane failure", {
            sessionName,
            subject: msg.subject,
            error: nakError,
          });
        }
      })
      .finally(() => {
        clearInterval(progressTimer);
        if (this.sessionDispatchTails.get(sessionName) === dispatch) {
          this.sessionDispatchTails.delete(sessionName);
        }
      });
    this.sessionDispatchTails.set(sessionName, dispatch);
    void dispatch;
  }

  /** The same admission owners as live intake (thread attention, blocked-wait reminder, task, decision), then the session itself. */
  private async admitAndRun(
    sessionName: string,
    prompt: RuntimeLaunchPrompt,
    run: (accepted: RuntimeLaunchPrompt) => Promise<void>,
  ): Promise<"accepted" | "superseded"> {
    if (
      !(await admitThreadAttention(sessionName, prompt, run)) &&
      !(await admitThreadWaitBlocked(sessionName, prompt, run)) &&
      !(await admitTaskDispatch(sessionName, prompt, run)) &&
      !(await admitDecisionAnswer(sessionName, prompt, run))
    ) {
      const admission = await admitReviewBootstrap(sessionName, prompt, run);
      if (admission === "superseded") return admission;
      if (!admission) await run(prompt);
    }
    return "accepted";
  }

  private startRetainedStartResume(): void {
    const intervalMs = this.options.retainedStartResumeIntervalMs ?? RETAINED_START_RESUME_INTERVAL_MS;
    if (intervalMs <= 0 || this.resumeTimer) return;
    this.resumeTimer = setInterval(() => {
      if (!this.options.isRunning() || !this.active) return;
      for (const receipt of this.failedTransfers) {
        try {
          releaseDebounce(receipt);
          this.failedTransfers.delete(receipt);
        } catch (error) {
          log.warn("Could not release deferred prompt after failed transfer", { error });
        }
      }
      try {
        pruneDebounceReceipts();
      } catch (error) {
        log.warn("Could not prune debounce receipts", { error });
      }
      void this.drainReleased();
      void this.resumeRetainedStarts().catch((error) => log.warn("Retained start resume pass failed", { error }));
    }, intervalMs);
    this.resumeTimer.unref?.();
  }

  /**
   * Retries requests saved for lack of capacity. Each one runs once, inside its session's dispatch lane so it
   * keeps order with live prompts, through the same admission owners as live intake and a single start attempt.
   */
  resumeRetainedStarts(): Promise<RetainedStartDecision[]> {
    if (this.resumeInFlight) return this.resumeInFlight;
    const pass = resumeRetainedStarts({
      // The pass re-checks and claims the request inside the lane, then runs it there with a single start attempt.
      inLane: (sessionName, work) => this.runInSessionLane(sessionName, work),
      beforeClaim: (item, { sessionKey, sessionName }) => {
        if (!this.options.isRunning() || !this.options.canAcceptPrompt(sessionName)) return "deferred";
        const dependency = item.metadata.waitingForBootstrap;
        if (!dependency) {
          const saved = item.metadata.prompt as RuntimeLaunchPrompt;
          if (!isBootstrap(saved) || this.options.bootstrapState?.(sessionKey, saved) === "unrelated") return;
        }
        const root = retainedBootstrap(sessionKey);
        if (!root) return "invalid";
        const state = this.options.bootstrapState?.(sessionKey, root.prompt);
        if (
          state === "unrelated" ||
          state === "cancelled" ||
          state === "retired" ||
          root.ended ||
          root.item.metadata.sessionName !== sessionName ||
          (getSessionByName(sessionName)?.sessionKey ?? sessionName) !== sessionKey ||
          (dependency ? dependency !== root.receipt : root.item.id !== item.id)
        )
          return "invalid";
        if (state === "waiting") return "deferred";
        if (!dependency) return;
        if (!root.admitted || firstBootstrapDependent(root.receipt)?.id !== item.id) return "deferred";
      },
      runOnce: async (sessionName, prompt, item) => {
        const admission = await this.readmit(sessionName, prompt, (accepted) => {
          if (typeof item.metadata.sessionCreatedAt === "number") {
            accepted = {
              ...accepted,
              [recoveryTarget]: {
                sessionKey: String(item.metadata.sessionKey),
                createdAt: item.metadata.sessionCreatedAt,
              },
            };
          }
          if (typeof item.metadata.waitingForBootstrap === "string")
            return this.options.handlePrompt(
              sessionName,
              accepted._skipTurn ? { ...accepted, [heldNoteId]: item.id } : accepted,
              undefined,
              item.metadata.waitingForBootstrap,
            );
          if (isBootstrap(accepted) && this.options.bootstrapState) {
            const state = this.options.bootstrapState(String(item.metadata.sessionKey), accepted);
            if (state === "unrelated") return this.options.handlePrompt(sessionName, accepted);
            if (state !== "active") throw new Error("Session bootstrap no longer active");
            return this.options.handlePrompt(sessionName, {
              ...accepted,
              [bootstrapBinding]: { original: accepted, receipt: item.id },
            });
          }
          return this.options.handlePrompt(sessionName, accepted);
        });
        if (admission === "superseded") return admission;
        // The launcher can handle a preparation failure internally. A resolved promise alone
        // must not release a dependent when the host never established a runtime.
        if (isBootstrap(prompt) && this.options.bootstrapRunId) {
          const key = getSessionByName(sessionName)?.sessionKey ?? sessionName;
          if (this.options.bootstrapState?.(key, prompt) === "unrelated") return;
          const bootstrapRunId = this.options.bootstrapRunId(sessionName, key);
          const bootstrapPendingId = this.options.bootstrapHeldInput?.(sessionName, prompt);
          if (bootstrapRunId) return { bootstrapRunId, bootstrapPendingId };
          if (bootstrapPendingId) return { bootstrapPendingId };
          // A short-lived run may already have left the pool. The host assigned
          // this receipt as the pending ID before starting the adapter.
          const yielded = listLocalInboxEvents(item.id).find(
            (event) =>
              event.eventType === "bootstrap_yielded" &&
              event.payload.sessionKey === key &&
              event.payload.pendingId === item.id &&
              typeof event.payload.attemptId === "string",
          );
          if (yielded) return { bootstrapPendingId: item.id };
          throw new Error("Session bootstrap handoff not confirmed");
        }
      },
      emit: (topic, payload) => nats.emit(topic, payload),
    }).finally(() => {
      this.resumeInFlight = null;
    });
    this.resumeInFlight = pass;
    return pass;
  }

  private runInSessionLane(sessionName: string, work: () => Promise<void>): Promise<void> {
    const previous = this.sessionDispatchTails.get(sessionName) ?? Promise.resolve();
    // The previous item already reported its own failure to its caller; it must not block this one.
    const run = previous
      .catch((error) => log.debug("Earlier lane work failed; running the next item", { sessionName, error }))
      .then(() => this.waitForDispatchTurn())
      .then(work);
    // `run` carries this item's failure to its caller; the lane tail only needs to settle.
    const tail = run.catch((error) => log.debug("Resumed lane work failed", { sessionName, error }));
    this.sessionDispatchTails.set(sessionName, tail);
    void tail.finally(() => {
      if (this.sessionDispatchTails.get(sessionName) === tail) this.sessionDispatchTails.delete(sessionName);
    });
    return run;
  }

  private async handlePromptWithCapacityRetry(
    sessionName: string,
    prompt: RuntimeLaunchPrompt,
    presence = promptPresence(prompt),
    receipt?: string,
    run: () => Promise<void> = () => this.options.handlePrompt(sessionName, prompt, receipt),
    batchReceipts?: string[],
  ): Promise<void> {
    const hold = () => {
      assertRecoveryTarget(prompt, sessionName);
      const transfer = () => holdPausedInput(sessionKeyForWork(sessionName), prompt, { admitted: true, receipt });
      return batchReceipts ? holdDebounceBatch(batchReceipts, sessionName, transfer) : transfer();
    };
    const delays = this.options.startCapacityRetryDelaysMs ?? START_CAPACITY_RETRY_DELAYS_MS;
    for (let attempt = 0; ; attempt++) {
      try {
        await run();
        return;
      } catch (error) {
        // Only this typed refusal proves that no provider handoff happened.
        // Decision receipts already have their own durable retry owner.
        if (
          !(error instanceof RuntimeStartCapacityError) ||
          prompt._decisionDeliveryId ||
          attempt >= delays.length ||
          !this.options.isRunning()
        )
          throw error;
        if (hold()) return;
        const retryDelayMs = delays[attempt]!;
        log.info("Retrying runtime admission before provider handoff", {
          sessionName,
          attempt: attempt + 1,
          retryDelayMs,
        });
        await nats
          .emit(`ravi.session.${sessionName}.runtime`, {
            type: "dispatch.start_retry",
            reason: error.capacity.reason,
            attempt: attempt + 1,
            retryDelayMs,
            providerHandoff: false,
            ...(prompt.source ? { _source: prompt.source } : {}),
            // Who waits on this turn without a chat (a voice call) finds its own delay by this id.
            ...(prompt._correlationId ? { _correlationId: prompt._correlationId } : {}),
            timestamp: new Date().toISOString(),
          })
          .catch((emitError) => log.warn("Failed to emit admission retry", { sessionName, error: emitError }));
        await delay(retryDelayMs);
        if (hold()) return;
        if (!this.options.isRunning() || !this.options.canAcceptPrompt(sessionName)) throw error;
        if (isBootstrap(prompt)) {
          const state = this.options.bootstrapState?.(getSessionByName(sessionName)?.sessionKey ?? sessionName, prompt);
          if (state === "retired" || state === "cancelled") {
            await this.emitAdmissionRejected(sessionName, presence, "invalid_bootstrap");
            return;
          }
        }
      }
    }
  }

  private joinPendingRestart(identity: string, msg: JsMsg): boolean {
    const group = this.pendingRestarts.get(identity);
    if (!group) return false;
    // Bound live transport handles, not durable work. Older handles expire
    // unacknowledged and redelivery rejoins the same scoped transfer.
    group.deliveries.add(msg);
    if (group.deliveries.size > 64) group.deliveries.delete(group.deliveries.values().next().value!);
    return true;
  }

  private async dispatchPrompt(
    sessionName: string,
    prompt: RuntimeLaunchPrompt,
    msg: JsMsg,
    presence = promptPresence(prompt),
    intake = captureStartTarget(sessionName),
  ): Promise<void> {
    if (prompt._backgroundTask || prompt._nativeWakeId !== undefined) {
      const name = nativeWakeDestination(prompt);
      if (!name) return msg.ack();
      // The name changed while this lane waited. Let intake select the correct lane again.
      if (name !== sessionName) return msg.nak(PROMPT_DISPATCH_RETRY_DELAY_MS);
    }
    // A restart notification can be published before a rename. Only the
    // persisted generation can redirect a wake as pending-only. Never forward
    // producer text, caller authority or a continuation to another name.
    const wake = prompt._daemonRestartResume;
    if (wake?.sessionKey && !wake.noticeOnly) {
      // A redelivery must not bypass an outstanding retry when a pause ends,
      // the name changes, or the original execution disappears.
      const scope = restartTransferScope(prompt);
      if (!scope) {
        // A contradictory destination cannot be represented by a valid
        // retry pointer. Reject it before a rename can rewrite the owner.
        log.warn("Restart publication rejected", { reason: "invalid_scope" });
        msg.nak(PROMPT_DISPATCH_RETRY_DELAY_MS);
        return;
      }
      const requiredRun = prompt._automationChildRunId;
      if (requiredRun !== undefined && (typeof requiredRun !== "string" || !requiredRun)) {
        log.warn("Restart publication rejected", { reason: "invalid_execution" });
        msg.nak(PROMPT_DISPATCH_RETRY_DELAY_MS);
        return;
      }
      // An older scope-only retry cannot take custody of a run-bound wake.
      const identity = restartTransferIdentity(wake.restartEpoch, wake.sessionKey, scope, requiredRun);
      if (this.joinPendingRestart(identity, msg)) return;
      if (restartTransferRefused(restartTransferIdentity(wake.restartEpoch, wake.sessionKey, scope), requiredRun)) {
        msg.ack();
        return;
      }
      const current = getSession(wake.sessionKey);
      const name = current?.name ?? current?.sessionKey;
      // The wake's destination agent must be the persisted session's agent: the redirected wake keeps it, or the
      // dispatcher refuses a wake that names no destination (daemon/restart/crash-recovery).
      const owner = wake.destinationAgentId ?? wake.reservationOwner;
      if (current && name && name !== sessionName && owner && current.agentId === owner) {
        const snapshot = dbGetDaemonRestartSessionSnapshot(wake.restartEpoch, wake.sessionKey);
        if (
          snapshot?.sessionName === sessionName &&
          dbGetDaemonRestartPendingMessages(wake.restartEpoch, wake.sessionKey).some((raw) => {
            const atom = raw as RuntimeUserMessage;
            return (
              atom?.restartTarget?.sessionKey === current.sessionKey &&
              atom.restartTarget.createdAt === current.createdAt &&
              !!atom.pendingId &&
              !!atom.launchPrompt &&
              !isBoundToSessionName(atom.launchPrompt) &&
              (atom.credentialDeadline !== undefined || (!atom.bootstrapInput && !atom.retainedSupplement))
            );
          })
        ) {
          if (!this.options.canAcceptPrompt(name)) {
            msg.nak(PROMPT_DISPATCH_RETRY_DELAY_MS);
            return;
          }
          sessionName = name;
          intake = { sessionKey: current.sessionKey, createdAt: current.createdAt, agentId: current.agentId };
          prompt = buildDaemonRestartResumePrompt({
            restartEpoch: wake.restartEpoch,
            reason: "held input",
            sessionKey: current.sessionKey,
            mode: "pending_only",
          });
          if (requiredRun !== undefined) prompt._automationChildRunId = requiredRun;
          prompt._daemonRestartResume = {
            ...wake,
            ...prompt._daemonRestartResume!,
            destinationAgentId: owner,
            updateContinuation: undefined,
          };
          presence = promptPresence(prompt);
        }
      }
    }
    const info = msg.info;
    const key = runtimeStartReceiptKey(
      prompt._nativeWakeId ?? sessionName,
      prompt,
      prompt._nativeWakeId ??
        `${info?.stream ?? SESSION_STREAM}:${info?.streamSequence ?? "unknown"}:${info?.timestampNanos ?? "unknown"}`,
    );
    // A redelivery after the inbox commit (e.g. a lost ACK) must not execute it.
    if (this.failedTransfers.has(key)) {
      releaseDebounce(key);
      this.failedTransfers.delete(key);
    }
    const wakeId = prompt._nativeWakeId;
    if (wakeId ? nativeWakeAlreadyOwned(wakeId, key) : workInputRecorded(key) || debounceRecorded(key)) {
      msg.ack();
      return;
    }
    const retained = wakeId ? undefined : findRejectedRuntimeStart(key);
    if (retained) {
      msg.ack();
      await this.emitAdmissionRejected(sessionName, presence, "retained_in_inbox", {
        receipt: retained.id,
        retainedBy: "inbox",
      });
      return;
    }
    // The host owns the binding. Never accept a generation from the transport.
    const ordinary = !isBootstrap(prompt) && !prompt._decisionDeliveryId;
    // Admission owners compare the original envelope to a frozen copy.
    // Keep host metadata separate until they have verified it.
    const binding = ordinary && intake ? { sessionKey: intake.sessionKey, createdAt: intake.createdAt } : undefined;
    const bound = binding ? { ...prompt, [recoveryTarget]: binding } : prompt;
    if (binding) {
      try {
        assertRecoveryTarget(bound, sessionName);
      } catch (error) {
        if (!(error instanceof RecoveryTargetChanged)) throw error;
        return this.rejectPrompt(sessionName, prompt, msg, key, error, presence, false, intake);
      }
    }
    // A later delivery may find a free slot before the periodic resume pass. Save it
    // behind the original bootstrap instead of letting it supersede the very first turn.
    const sessionKey = getSessionByName(sessionName)?.sessionKey ?? sessionName;
    const root = retainedBootstrap(sessionKey);
    const state = root && this.options.bootstrapState?.(sessionKey, root.prompt);
    const bootstrap = isBootstrap(prompt);
    if (bootstrap) {
      const incoming = this.options.bootstrapState?.(sessionKey, prompt);
      if (incoming === "waiting" && !root) {
        const { item } = preserveRejectedRuntimeStart({ key, sessionName, prompt });
        msg.ack();
        await this.emitAdmissionRejected(sessionName, presence, "waiting_for_bootstrap", {
          receipt: item.id,
          retainedBy: "inbox",
        });
        return;
      }
      if (incoming === "cancelled" || incoming === "retired") {
        msg.ack();
        await this.emitAdmissionRejected(sessionName, presence, "invalid_bootstrap");
        return;
      }
    }
    if (root && state !== "unrelated" && state !== "retired") {
      // Closing invalidates saved dependents. They cannot capture new work,
      // even in the interval before the next pass archives them.
      const first = root.admitted && state !== "cancelled" ? firstBootstrapDependent(root.receipt) : null;
      const pending =
        !root.admitted &&
        !root.ended &&
        (state !== "cancelled" || !prompt.source || classifyTurnProvenance({ prompt }).background);
      // A held first input replaces the wake. An already transferred successor
      // only bypasses later inbox work. The interrupted turn still needs its wake.
      const restart = prompt._daemonRestartResume;
      if (
        !bootstrap &&
        restart &&
        !restart.noticeOnly &&
        restart.sessionKey === sessionKey &&
        !prompt._decisionDeliveryId &&
        !prompt._taskAssignmentId &&
        !isThreadAttentionPrompt(prompt) &&
        dbGetDaemonRestartPendingMessages(restart.restartEpoch, sessionKey).some((raw) => {
          const message = raw as RuntimeUserMessage | null;
          // A transferred supplement was already ahead of the current inbox head.
          if (root.admitted && message?.bootstrapInput?.dependency === root.receipt && message.pendingId) return true;
          return (
            message?.bootstrapInput?.receipt === root.item.id && message.pendingId && message.pendingId === root.heldId
          );
        })
      ) {
        if (!root.admitted) prompt = { ...prompt, _daemonRestartResume: { ...restart, pendingOnly: true } };
      } else if (bootstrap || pending || first) {
        if (prompt._decisionDeliveryId) {
          // A decision owns its retry. Let its ledger validate the answer and record
          // a proven refusal before ACK, without creating a second recovery owner.
          try {
            await admitDecisionAnswer(sessionName, prompt, async () => {
              throw new DecisionDispatchRejectedError("DECISION_BOOTSTRAP_PENDING");
            });
            // A duplicate already owned by the ledger schedules no retry.
            msg.ack();
            return;
          } catch (error) {
            if (!(error instanceof DecisionDispatchRejectedError) || error.reason !== "DECISION_BOOTSTRAP_PENDING")
              throw error;
          }
          msg.ack();
          await this.emitAdmissionRejected(sessionName, presence, "waiting_for_bootstrap", {
            receipt: prompt._decisionDeliveryId,
            retainedBy: "decision",
            retryDelayMs: 30_000,
          });
          return;
        }
        // A manual resume publishes a new delivery. Transfer that exact envelope to
        // the same ordered pass. A duplicate publication never creates a second root.
        if (
          bootstrap &&
          (root.ended || root.event !== "resume_requeue_claimed" || !isDeepStrictEqual(root.prompt, prompt))
        ) {
          msg.ack();
          await this.emitAdmissionRejected(sessionName, presence, "retained_in_inbox", { receipt: root.item.id });
          return;
        }
        const { item } = preserveRejectedRuntimeStart({
          key,
          sessionName,
          prompt,
          ...(bootstrap
            ? {
                bootstrapTransfer: {
                  receipt: root.receipt,
                  since: root.since,
                  forcedTransferAt: root.forcedTransferAt,
                },
              }
            : { waitingForBootstrap: root.receipt }),
        });
        msg.ack();
        await this.emitAdmissionRejected(sessionName, presence, "waiting_for_bootstrap", {
          receipt: item.id,
          retainedBy: "inbox",
          ...(first ? { blockedBy: first.id, blockingStatus: first.status } : {}),
        });
        return;
      }
    }
    try {
      if (holdPausedInput(sessionKeyForWork(sessionName), bound, { receipt: key })) {
        if (prompt._nativeWakeId) acceptNativeWake(prompt._nativeWakeId);
        msg.ack();
        return;
      }
      // Keep the transport work item unacknowledged until the dispatcher has accepted
      // it. Provider/bootstrap failures can happen before a turn exists, so
      // acknowledging earlier loses the only retryable copy.
      const guard = wakeId ? nativeWakeGuard(wakeId, key) : undefined;
      let deferred = false;
      const defer = (): DeferredPromptDelivery => {
        const target = stageDebounce(sessionKeyForWork(sessionName), key, bound);
        deferred = true;
        // Release the lane for compatible arrivals, but keep renewing this
        // delivery. The timer will rejoin the same lane for the whole flush.
        const progress = this.renewAck(sessionName, msg);
        return {
          receipt: key,
          attachNote: (note, joined) =>
            attachDebounceNote(
              key,
              sessionName,
              note,
              joined,
              wakeId ? () => saveNativeNotes(wakeId, key, joined) : undefined,
            ),
          inLane: (work) => this.runInSessionLane(sessionName, work),
          admit: (batch, run, receipts) =>
            this.handlePromptWithCapacityRetry(
              sessionName,
              batch,
              presence,
              undefined,
              async () => {
                if (!this.options.isRunning() || !this.options.canAcceptPrompt(sessionName))
                  throw new Error("Debounce lost runtime ownership");
                batch[recoveryTarget] = target;
                markDebounceAttempt(receipts, true, sessionName);
                try {
                  await run();
                } catch (error) {
                  if (error instanceof RuntimeStartCapacityError || error instanceof RuntimePlanningFailure)
                    markDebounceAttempt(receipts, false, sessionName);
                  throw error;
                }
              },
              receipts,
            ),
          accept: () => {
            clearInterval(progress);
            try {
              settleDebounce(key);
              guard?.accept();
            } catch (error) {
              // The handoff won. Do not replay it or strand later batches.
              log.error("Could not clear an admitted debounce attempt", { sessionName, error });
            }
            this.acceptPrompt(sessionName, msg);
          },
          reject: async (error, buffered) => {
            try {
              // A note may have joined its own envelope during the window.
              // Retain that text under the original delivery's idempotency key.
              const saved =
                buffered.prompt === prompt.prompt
                  ? prompt
                  : {
                      ...prompt,
                      prompt: buffered.prompt,
                      commands: buffered.commands,
                      ...(buffered._runtimePrompt === undefined ? {} : { _runtimePrompt: buffered._runtimePrompt }),
                    };
              if (!(error instanceof RuntimeStartCapacityError) && !isSqliteCapacityError(error)) releaseDebounce(key);
              await this.rejectPrompt(sessionName, saved, msg, key, error, presence, true);
            } catch (failure) {
              this.failedTransfers.add(key);
              log.error("Could not retain deferred prompt", { sessionName, error: failure });
              try {
                msg.nak(PROMPT_DISPATCH_RETRY_DELAY_MS);
              } catch (nakError) {
                log.warn("Could not request redelivery of deferred prompt", { sessionName, error: nakError });
              }
            } finally {
              clearInterval(progress);
            }
          },
        };
      };
      await this.admitAndRun(sessionName, prompt, (accepted) => {
        if (binding) accepted = { ...accepted, [recoveryTarget]: binding };
        if (guard) accepted = { ...accepted, [resolveNativeWake]: guard.resolve };
        return this.handlePromptWithCapacityRetry(sessionName, accepted, presence, key, () => {
          if (prompt._backgroundTask && nativeWakeDestination(prompt) !== sessionName)
            throw new RecoveryTargetChanged();
          assertRecoveryTarget(accepted, sessionName);
          return this.options.handlePrompt(sessionName, accepted, key, undefined, defer);
        });
      });
      if (!deferred) {
        guard?.accept();
        this.acceptPrompt(sessionName, msg);
      }
    } catch (error) {
      if (prompt._nativeWakeId && error instanceof RecoveryTargetChanged) {
        msg.nak(PROMPT_DISPATCH_RETRY_DELAY_MS);
        return;
      }
      await this.rejectPrompt(sessionName, prompt, msg, key, error, presence, false, ordinary ? intake : undefined);
    }
  }

  private async rejectPrompt(
    sessionName: string,
    prompt: RuntimeLaunchPrompt,
    msg: JsMsg,
    key: string,
    error: unknown,
    presence: PromptPresence,
    deferred = false,
    intakeTarget?: ReturnType<typeof captureStartTarget>,
  ): Promise<void> {
    if (error instanceof RejectedRestartScope) {
      msg.nak(PROMPT_DISPATCH_RETRY_DELAY_MS);
      return;
    }
    if (error instanceof PendingRestartTransfer) {
      const identity = restartTransferIdentity(error.epoch, error.key, error.scope, error.requiredRun);
      if (!this.joinPendingRestart(identity, msg)) {
        const entry = { pending: error, deliveries: new Set([msg]), saved: false };
        this.pendingRestarts.set(identity, entry);
        try {
          saveRestartTransfer(identity);
          entry.saved = true;
        } catch (storageError) {
          log.error("Paused restart transfer has no durable retry", { error: storageError });
        }
      }
      log.warn("Will retry paused restart before ACK", { error: error.cause });
      return;
    }
    // A NAK would resolve the transport subject again and lose the original generation.
    // Restart snapshots already have an epoch owner. Storage exhaustion has its own terminal path.
    if (
      !deferred &&
      intakeTarget &&
      error instanceof RuntimePlanningFailure &&
      (error instanceof RecoveryTargetChanged || (!prompt._daemonRestartResume && !isSqliteCapacityError(error)))
    ) {
      const { item } = preserveRejectedRuntimeStart({ key, sessionName, prompt, intakeTarget });
      msg.ack();
      await this.emitAdmissionRejected(sessionName, presence, "retained_in_inbox", {
        receipt: item.id,
        retainedBy: "inbox",
      });
      return;
    }
    if (error instanceof RuntimeStartCapacityError) {
      if (prompt._decisionDeliveryId) {
        // Decisions already own a durable, idempotent answer and retry scheduler.
        // Admission marked it failed before throwing; do not create a second recovery owner.
        msg.ack();
        await this.emitAdmissionRejected(sessionName, presence, error.capacity.reason, {
          ...error.capacity,
          receipt: prompt._decisionDeliveryId,
          retainedBy: "decision",
          retryDelayMs: 30_000,
        });
        return;
      }
      const input = { key, sessionName, prompt, capacity: error.capacity, intakeTarget };
      const saved = deferred
        ? transferDebounceToInbox(key, sessionName, (debounceTarget) =>
            preserveRejectedRuntimeStart({ ...input, debounceTarget }),
          )
        : preserveRejectedRuntimeStart(input);
      msg.ack();
      if (!saved) return;
      const { item, created } = saved;
      await this.emitAdmissionRejected(sessionName, presence, error.capacity.reason, {
        ...error.capacity,
        receipt: item.id,
        retainedBy: "inbox",
        recovery: "auto_resume_saved_envelope",
      });
      if (created) {
        await nats
          .emit("ravi.inbox.system.runtime_start_rejected", {
            inboxItemId: item.id,
            sessionName,
            reason: error.capacity.reason,
            occurredAt: new Date().toISOString(),
          })
          .catch((emitError) => log.warn("Failed to emit admission inbox event", { sessionName, error: emitError }));
      }
      // Only a person waits for this receipt. An automation turn (cron, trigger, follow-up, observer, task,
      // agent/system relay) has no one waiting: its `source` is just the chat it would have posted to, which can
      // be a group with outsiders. The saved inbox item and the runtime_start_rejected event above are the
      // operator's receipt. Same predicate as the SQLite capacity notice below.
      if (prompt.source && created && classifyTurnProvenance({ prompt }).background !== true) {
        const c = error.capacity;
        // Occupant identities belong in operator telemetry, never in an unrelated chat.
        const response =
          `Sem capacidade agora: ${c.active + c.reserved}/${c.max} sessões ocupadas` +
          (c.lane === "background" ? ` (limite de background: ${c.backgroundLimit})` : "") +
          `. Seu pedido foi salvo na caixa de entrada. Recibo: ${item.id}. ` +
          "Ele será retomado sozinho quando houver vaga; não é necessário reenviar a mensagem.";
        await nats
          .emit(`ravi.session.${sessionName}.response`, {
            response,
            target: prompt.source,
            _emitId: `capacity:${item.id}`,
            _pid: process.pid,
            _v: 2,
          })
          .catch((emitError) => log.warn("Failed to emit capacity receipt", { sessionName, error: emitError }));
      }
      return;
    }
    await this.emitAdmissionRejected(sessionName, presence, "dispatch_failed");
    if (isSqliteCapacityError(error)) {
      log.error("Failed to handle prompt because SQLite/process memory (or disk) is exhausted", {
        sessionName,
        subject: msg.subject,
        error,
      });
      try {
        msg.ack();
      } catch (ackError) {
        log.warn("Failed to ACK prompt after sqlite capacity error", {
          sessionName,
          subject: msg.subject,
          error: ackError,
        });
      }
      this.emitSqliteCapacityTurnFailed(sessionName, prompt);
      if (classifyTurnProvenance({ prompt }).background !== true && prompt.source) {
        nats
          .emit(`ravi.session.${sessionName}.response`, {
            response: formatUserFacingTurnFailure(PERSON_FAILURE_SENTENCES.storageCapacity),
            target: prompt.source,
            _emitId: Math.random().toString(36).slice(2, 8),
            _pid: process.pid,
            _v: 2,
          })
          .catch((emitError) => {
            log.warn("Failed to emit sqlite capacity failure", { sessionName, error: emitError });
          });
      }
      return;
    }
    log.error("Failed to handle prompt before acknowledgement", {
      sessionName,
      subject: msg.subject,
      retryDelayMs: PROMPT_DISPATCH_RETRY_DELAY_MS,
      error,
    });
    try {
      msg.nak(PROMPT_DISPATCH_RETRY_DELAY_MS);
    } catch (nakError) {
      log.warn("Failed to NAK rejected prompt", {
        sessionName,
        subject: msg.subject,
        error: nakError,
      });
    }
    return;
  }

  private acceptPrompt(sessionName: string, msg: JsMsg): void {
    try {
      msg.ack();
    } catch (error) {
      log.warn("Failed to ACK accepted prompt", {
        sessionName,
        subject: msg.subject,
        error,
      });
      return;
    }
    this.promptsReceived++;
  }

  private async emitPromptReceipt(
    sessionName: string,
    prompt: RuntimeLaunchPrompt,
    provenance: ReturnType<typeof classifyTurnProvenance>,
    presence: PromptPresence,
  ): Promise<void> {
    if (prompt._skipTurn) return;
    await nats
      .emit(`ravi.session.${sessionName}.runtime`, {
        type: "prompt.received",
        sessionName,
        prompt: prompt.prompt,
        source: prompt.source,
        ...presence,
        context: prompt.context,
        deliveryBarrier: prompt.deliveryBarrier,
        deliveryBarrierSource: prompt.deliveryBarrierSource,
        taskBarrierTaskId: prompt.taskBarrierTaskId,
        commands: prompt.commands,
        observation: prompt._observation,
        ...(prompt._taskRuntime ? { taskRuntime: prompt._taskRuntime } : {}),
        turnProvenance: provenance,
        thread: prompt._thread,
        _agentId: prompt._agentId,
        timestamp: new Date().toISOString(),
      })
      .catch((error) => log.warn("Failed to emit prompt receipt", { sessionName, error }));
  }

  // Moved verbatim out of `dispatchPrompt`'s catch so that handler no longer builds a raw `turn.failed` envelope
  // inline. Rebuilding it through the shared diagnostic constructor is a separate change.
  private emitSqliteCapacityTurnFailed(sessionName: string, prompt: RuntimeLaunchPrompt): void {
    nats
      .emit(`ravi.session.${sessionName}.runtime`, {
        type: "turn.failed",
        error: SQLITE_CAPACITY_USER_MESSAGE,
        _turnProvenance: classifyTurnProvenance({ prompt }),
        // Whoever waits on this turn without a chat (a voice call) finds its own terminal by this id.
        ...(prompt._correlationId ? { _correlationIds: [prompt._correlationId] } : {}),
        recoverable: false,
        sessionName,
        timestamp: new Date().toISOString(),
      })
      .catch((emitError) => {
        log.warn("Failed to emit sqlite capacity runtime failure", { sessionName, error: emitError });
      });
  }

  private async emitAdmissionRejected(
    sessionName: string,
    presence: PromptPresence,
    reason: string,
    details: Record<string, unknown> = {},
  ): Promise<void> {
    await nats
      .emit(`ravi.session.${sessionName}.runtime`, {
        type: "dispatch.start_rejected",
        sessionName,
        reason,
        ...details,
        ...presence,
        timestamp: new Date().toISOString(),
      })
      .catch((error) => log.warn("Failed to clear rejected prompt presence", { sessionName, error }));
  }

  private ensurePromptInfrastructureForHealthCheck(): void {
    if (this.healthProbeInFlight) return;
    this.healthProbeInFlight = true;
    this.ensurePromptInfrastructure({ force: true })
      .catch((error) => {
        log.warn("Subscriber health check: failed to verify prompt infrastructure", { error });
      })
      .finally(() => {
        this.healthProbeInFlight = false;
      });
  }

  private ensurePromptInfrastructure(options?: EnsureSessionPromptInfrastructureOptions): Promise<void> {
    return this.options.ensurePromptInfrastructure?.(options) ?? ensureSessionPromptInfrastructure(undefined, options);
  }
}

type PromptPresence = ReturnType<typeof promptPresence>;

function promptPresence(prompt: RuntimeLaunchPrompt, background = classifyTurnProvenance({ prompt }).background) {
  const source = prompt.source;
  const suppressPresence = source?.suppressPresence === true || background;
  return {
    ...(source ? { _source: { ...source, suppressPresence } } : {}),
    // Who waits on this turn without a chat (a voice call) finds its own refusal by this id.
    ...(prompt._correlationId ? { _correlationId: prompt._correlationId } : {}),
    // Transport message IDs may be shared or absent, including on a targetless cron.
    ...(suppressPresence ? { noticeReceiptId: crypto.randomUUID() } : {}),
  };
}

function isPromptBootstrapError(err: unknown): boolean {
  const message = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
  return (
    message.includes("stream not found") ||
    message.includes("consumer not found") ||
    message.includes("consumer deleted") ||
    message.includes("no responders")
  );
}

async function delay(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}
