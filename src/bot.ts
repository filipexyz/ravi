import { getSlackThreadLifecycle } from "./channels/slack/thread-lifecycle-store.js";
import { slackReviewThreadStart, slackThreadRequestIdForKey } from "./channels/slack/thread-request-identity.js";
import { logger } from "./utils/logger.js";
import type { Config } from "./utils/config.js";
import { close as closeDb } from "./db.js";
import { closeRouterDb } from "./router/index.js";
import { configStore } from "./config-store.js";
import type { RuntimeControlNatsRequest } from "./runtime/control-host.js";
import {
  RuntimeCrashRecoveryCoordinator,
  type RuntimeCrashRecoveryOwnershipLostError,
} from "./runtime/crash-recovery.js";
import type { RuntimeHostStreamingSession } from "./runtime/host-session.js";
import type { PromptMessage } from "./runtime/message-types.js";
import { RuntimeHostSubscriptions } from "./runtime/host-subscriptions.js";
import { threadBootstrapState } from "./channels/slack/thread-bootstrap-state.js";
import { releaseDebounce } from "./runtime/debounce-store.js";
import { type DeferredPromptDelivery, RuntimePromptSubscription } from "./runtime/prompt-subscription.js";
import { notifyRuntimeRecoveryExhausted } from "./runtime/runtime-recovery-alert.js";
import { safeEmit } from "./runtime/safe-emit.js";
import { RuntimeSessionDispatcher, type RuntimeAbortProvenance } from "./runtime/session-dispatcher.js";
import { resolveRuntimeInteractiveReservedSlots, resolveRuntimeSessionPoolMax } from "./runtime/session-pool.js";
import { resolveGlobalRuntimeModel } from "./runtime/runtime-defaults.js";

export type {
  ChannelContext,
  MessageContext,
  MessageTarget,
  PromptMessage,
  ResponseMessage,
} from "./runtime/message-types.js";
import { sessionHasLiveVoiceCall } from "./voice/store.js";

const log = logger.child("bot");

type StreamingSession = RuntimeHostStreamingSession;

export interface RaviBotOptions {
  config: Config;
  /**
   * Called after the runtime has fenced prompt intake and closed every provider
   * because crash-recovery ownership can no longer be proven. The process host
   * must terminate non-zero so its supervisor can start a fresh boot epoch.
   */
  onFatalRuntimeError: (error: RuntimeCrashRecoveryOwnershipLostError) => void;
}

export interface RaviBotStopOptions {
  restart?: {
    restartEpoch: string;
    reason: string;
  };
}

export class RaviBot {
  private config: Config;
  private running = false;
  private stopping = false;
  private readonly sessionDispatcher: RuntimeSessionDispatcher;
  private readonly crashRecovery: RuntimeCrashRecoveryCoordinator;
  private readonly hostSubscriptions: RuntimeHostSubscriptions;
  private readonly promptSubscription: RuntimePromptSubscription;
  private readonly onFatalRuntimeError: RaviBotOptions["onFatalRuntimeError"];
  /** Unique instance ID to trace responses back to this daemon instance */
  readonly instanceId = Math.random().toString(36).slice(2, 8);
  /** Resolves when the JetStream consumer is active and ready to receive messages */
  readonly consumerReady: Promise<void>;
  private resolveConsumerReady!: () => void;
  private consumerReadyResolved = false;

  constructor(options: RaviBotOptions) {
    this.consumerReady = new Promise<void>((resolve) => {
      this.resolveConsumerReady = resolve;
    });
    this.config = options.config;
    this.onFatalRuntimeError = options.onFatalRuntimeError;
    logger.setLevel(options.config.logLevel);
    const maxConcurrentSessions = resolveRuntimeSessionPoolMax();
    const interactiveReservedSessions = resolveRuntimeInteractiveReservedSlots(undefined, maxConcurrentSessions);
    this.crashRecovery = new RuntimeCrashRecoveryCoordinator({
      instanceId: this.instanceId,
      bootMetadata: { component: "runtime-host" },
      onOwnershipLost: (error) => this.handleCrashRecoveryOwnershipLost(error),
    });
    this.sessionDispatcher = new RuntimeSessionDispatcher({
      instanceId: this.instanceId,
      bootstrapState: threadBootstrapState,
      // A session with a live voice call keeps its runtime between turns: the person is waiting on the line.
      isRuntimeSessionHeld: (sessionName) => sessionHasLiveVoiceCall(sessionName),
      maxConcurrentSessions,
      interactiveReservedSessions,
      safeEmit,
      reviewResume: {
        threadStart: slackReviewThreadStart,
        readThread: getSlackThreadLifecycle,
        requestIdForKey: slackThreadRequestIdForKey,
      },
      notifyRuntimeRecoveryExhausted: async (input) => {
        await notifyRuntimeRecoveryExhausted(input);
      },
      getConfigModel: () => resolveGlobalRuntimeModel(),
      crashRecovery: this.crashRecovery,
    });
    this.hostSubscriptions = new RuntimeHostSubscriptions({
      isRunning: () => this.running,
      dispatcher: this.sessionDispatcher,
      safeEmit,
    });
    this.promptSubscription = new RuntimePromptSubscription({
      isRunning: () => this.running,
      canAcceptPrompt: () => this.running && this.crashRecovery.admitDelivery(),
      isHostStopping: () => !this.running && !this.crashRecovery.ownershipFailure,
      bootstrapState: threadBootstrapState,
      bootstrapHeldInput: (name, prompt) => this.sessionDispatcher.heldBootstrapInput(name, prompt),
      bootstrapRunId: (name, key) => {
        const live = this.streamingSessions.get(name);
        return live?.sessionKey === key && !live.starting && !live.done ? live.traceRunId : undefined;
      },
      getStreamingSessionCount: () => this.streamingSessions.size,
      getRuntimeSessionPoolSnapshot: () => this.sessionDispatcher.getRuntimeSessionPoolSnapshot(),
      markConsumerReady: () => this.markConsumerReady(),
      stopPausedWork: (keys) => this.sessionDispatcher.stopPausedWork(keys),
      retryPausedSuccessors: () => this.sessionDispatcher.retryPausedSuccessors(),
      releasedWaitExpiry: {
        due: (name, prompt) => this.sessionDispatcher.releasedWaitDue(name, prompt),
        settle: (name, prompt, key) => this.sessionDispatcher.settleReleasedWait(name, prompt, key),
        agentAvailable: (agentId) => this.sessionDispatcher.releasedAgentAvailable(agentId),
      },
      // Preserve the exact admitted task envelope. Only the runtime copy carries transport metadata.
      handlePrompt: (sessionName, prompt, receipt, supplement, defer) =>
        this.handlePrompt(sessionName, receipt ? { ...prompt, _workReceipt: receipt } : prompt, supplement, defer),
    });
  }

  private get streamingSessions(): Map<string, StreamingSession> {
    return this.sessionDispatcher.streamingSessions;
  }

  private get deferredAfterTaskStarts() {
    return this.sessionDispatcher.deferredAfterTaskStarts;
  }

  private markConsumerReady(): void {
    if (this.consumerReadyResolved) return;
    this.consumerReadyResolved = true;
    this.resolveConsumerReady();
  }

  private handleCrashRecoveryOwnershipLost(error: RuntimeCrashRecoveryOwnershipLostError): void {
    log.error("Runtime crash recovery ownership lost; fencing prompt intake", {
      instanceId: this.instanceId,
      error,
    });
    this.running = false;
    this.promptSubscription.stopHealthCheck();
    if (this.stopping) {
      // stop() already owns a full dispatcher sweep. Re-entering shutdownAll
      // from a terminal ledger failure would interrupt the same provider twice
      // and could clear the map underneath the outer sweep.
      return;
    }
    try {
      // Per-attempt ownership callbacks run before this host callback and
      // detach their ledger bindings. Dispatcher shutdown can therefore close
      // providers without attempting a stale terminal write.
      this.sessionDispatcher.shutdownAll();
    } catch (shutdownError) {
      log.error("Failed to close runtime sessions after crash recovery ownership loss", {
        instanceId: this.instanceId,
        error: shutdownError,
      });
    }
    const flushed = this.promptSubscription.fencePending();
    if (flushed) void flushed.then(() => this.notifyFatalOwnershipLoss(error));
    else this.notifyFatalOwnershipLoss(error);
  }

  private notifyFatalOwnershipLoss(error: RuntimeCrashRecoveryOwnershipLostError): void {
    try {
      this.onFatalRuntimeError(error);
    } catch (fatalHandlerError) {
      log.error("Fatal runtime error handler failed after crash recovery ownership loss", {
        instanceId: this.instanceId,
        error: fatalHandlerError,
      });
    }
  }

  async start(): Promise<void> {
    log.info("Starting Ravi bot...", { pid: process.pid, instanceId: this.instanceId });
    this.crashRecovery.start();
    releaseDebounce();
    this.promptSubscription.recoverPendingRestarts();
    this.running = true;
    this.promptSubscription.subscribe();
    this.hostSubscriptions.startAll();
    this.sessionDispatcher.startPoolReclaimer();
    this.promptSubscription.startHealthCheck();
    log.info("Ravi bot started", {
      pid: process.pid,
      instanceId: this.instanceId,
      agents: Object.keys(configStore.getConfig().agents),
    });
  }

  /** This process's crash-recovery boot epoch; null before start or after a failed boot. */
  /** The restarts the dispatcher's in-memory inputs of a session still owe; the boot keeps their reports. */
  restartEpochsOwedInMemory(sessionKey: string): string[] {
    return this.sessionDispatcher.restartEpochsOwedInMemory(sessionKey);
  }

  get crashRecoveryBootEpoch(): string | null {
    return this.crashRecovery.bootEpoch;
  }

  async stop(options: RaviBotStopOptions = {}): Promise<void> {
    log.info("Stopping Ravi bot...");
    this.running = false;

    this.promptSubscription.stopHealthCheck();
    this.sessionDispatcher.stopPoolReclaimer();

    const ownershipFailureBeforeStop = this.crashRecovery.ownershipFailure;
    this.stopping = true;
    let shutdownError: unknown;
    if (!ownershipFailureBeforeStop) {
      try {
        if (options.restart) await this.promptSubscription.finishRestartWakes();
        if (this.crashRecovery.ownershipFailure) throw this.crashRecovery.ownershipFailure;
        this.promptSubscription.retryPendingRestarts(true);
      } catch (error) {
        shutdownError = error;
        log.error("Failed to preserve paused restart transfers at shutdown", { error });
      }
    }
    if (options.restart) {
      try {
        this.sessionDispatcher.recordDaemonRestartSnapshot({
          restartEpoch: options.restart.restartEpoch,
          reason: options.restart.reason,
          stoppedAt: Date.now(),
        });
      } catch (error) {
        shutdownError ??= error;
        log.error("Failed to persist daemon restart recovery snapshot", { error });
      }
    }

    try {
      this.sessionDispatcher.shutdownAll();
    } catch (error) {
      shutdownError ??= error;
      log.error("Failed to shut down all runtime sessions", { error });
    }
    try {
      if (this.crashRecovery.boot?.status === "active" && !this.crashRecovery.ownershipFailure) {
        this.crashRecovery.stopGracefully(options.restart ? `daemon_restart:${options.restart.reason}` : "daemon_stop");
      }
      const ownershipFailureDuringStop = this.crashRecovery.ownershipFailure;
      if (!ownershipFailureBeforeStop && ownershipFailureDuringStop) {
        // Dispatcher terminalization deliberately continues provider cleanup
        // after a fence loss. Preserve that ownership failure for stop()'s
        // caller instead of silently treating the shutdown as graceful.
        shutdownError ??= ownershipFailureDuringStop;
      }
    } catch (error) {
      shutdownError ??= error;
      log.error("Failed to persist graceful runtime boot shutdown", { error });
    } finally {
      this.stopping = false;
      try {
        closeDb();
      } catch (error) {
        shutdownError ??= error;
        log.error("Failed to close primary database during shutdown", { error });
      }
      try {
        closeRouterDb();
      } catch (error) {
        shutdownError ??= error;
        log.error("Failed to close router database during shutdown", { error });
      }
    }
    log.info("Ravi bot stopped");
    if (shutdownError) throw shutdownError;
  }

  /**
   * Abort a streaming session by name. A running tool is cancelled through the
   * provider's native interrupt; the abort only waits while a completed tool
   * result is still being delivered to the provider.
   */
  public abortSession(sessionName: string, provenance?: RuntimeAbortProvenance): boolean {
    return this.sessionDispatcher.abortSession(sessionName, provenance);
  }

  public async submitBridgePrompt(sessionName: string, prompt: PromptMessage): Promise<void> {
    if (!sessionName.startsWith("console-") || !prompt._bridgeTurnId) throw new Error("Invalid bridge dispatch");
    await this.sessionDispatcher.handlePrompt(sessionName, prompt);
  }

  public isRuntimeSessionActive(sessionName: string): boolean {
    const session = this.streamingSessions.get(sessionName);
    if (!session) return false;
    if (session.done) return false;
    return session.starting || session.turnActive || session.toolRunning || session.compacting;
  }

  public canAcceptRuntimePrompt(sessionName?: string): boolean {
    return this.sessionDispatcher.canAcceptRuntimePrompt(sessionName);
  }

  public getSessionRuntimeState(sessionName: string): { turnActive: boolean; pendingCount: number } {
    const session = this.streamingSessions.get(sessionName);
    if (!session || session.done) {
      return { turnActive: false, pendingCount: 0 };
    }
    return {
      turnActive: session.turnActive,
      pendingCount: session.pendingMessages?.length ?? 0,
    };
  }

  private async handleRuntimeControlRequest(data: RuntimeControlNatsRequest): Promise<void> {
    await this.hostSubscriptions.handleRuntimeControlRequest(data);
  }

  private async applySessionModelChange(
    sessionName: string,
    model: string,
  ): Promise<"missing" | "unchanged" | "applied" | "restart-next-turn"> {
    return this.sessionDispatcher.applySessionModelChange(sessionName, model);
  }

  private async startDeferredAfterTaskSessionIfDeliverable(sessionName: string): Promise<void> {
    await this.sessionDispatcher.startDeferredAfterTaskSessionIfDeliverable(sessionName);
  }

  private wakeStreamingSessionIfDeliverable(sessionName: string): void {
    this.sessionDispatcher.wakeStreamingSessionIfDeliverable(sessionName);
  }

  private async handlePrompt(
    sessionName: string,
    prompt: PromptMessage,
    supplement?: string,
    defer?: () => DeferredPromptDelivery,
  ): Promise<void> {
    await this.sessionDispatcher.handlePrompt(sessionName, prompt, supplement, defer);
  }

  private async handlePromptImmediate(sessionName: string, prompt: PromptMessage): Promise<void> {
    await this.sessionDispatcher.handlePromptImmediate(sessionName, prompt);
  }
}
