import { assertRuntimeMaintenanceInactive } from "../runtime-maintenance.js";
import { TrackedWorkDrain, type WorkDrainProof, type WorkDrainStatus } from "../runtime/work-drain.js";
import { monitorRunner } from "./runner-ready.js";
import {
  refreshRunnerReady,
  recordManagedRuntimeBoot,
  retireManagedRuntimeBoot,
  runsFromManagedRelease,
} from "../runtime-process-identity.js";
import { closeAllRaviDbs } from "../db/close-all.js";
import { canonicalStatePath, runAsSchemaConsumer } from "../db/state-boundary.js";
import { getCredentialsDbPath } from "../credentials/store.js";
import { getRaviStateDir } from "../utils/paths.js";
import { closeNats, connectNats, getNats, nats } from "../nats.js";
import { startChatCreatedEvents } from "../chats/created-event.js";
import { configStore } from "../config-store.js";
import { logger, type LogLevel } from "../utils/logger.js";
import { reportErrorDiagnostic } from "../utils/error-reporting.js";
import {
  startNativeChannelControlResponder,
  type NativeChannelControlResponder,
  type NativeChannelControlResponderConnection,
} from "./control.js";
import {
  startNativeInboundChannelActionResponder,
  type NativeInboundChannelActionResponder,
  type NativeInboundChannelActionResponderConnection,
} from "./inbound-actions.js";
import {
  startChannelRunnerHealthResponder,
  type ChannelAdapterHealth,
  type ChannelRunnerHealthResponder,
  type ChannelRunnerRuntimeStatus,
} from "./health.js";
import {
  NativeChannelDriverContractError,
  NativeChannelDriverManager,
  NativeChannelDriverRegistry,
  loadNativeChannelDriverModules,
  parseNativeChannelDriverModuleConfigs,
  type NativeChannelControlRoute,
  type NativeInboundChannelActionHandler,
  type NativeChannelDriverRuntime,
} from "./native/driver.js";
import type {
  NativeChatActionDelivery,
  NativeMediaDelivery,
  NativePresenceDelivery,
  NativeTextDelivery,
} from "./native/types.js";
import { sweepOutboundMediaStaging } from "./outbound-media-staging.js";
import { ChannelOutboundConsumer } from "./outbound-consumer.js";
import {
  ChannelOutboundPublishReconciler,
  CHANNEL_OUTBOUND_PUBLISH_RETENTION_MS,
  getChannelOutboundPublishOutboxSummary,
  sqliteChannelOutboundPublishOutboxStore,
  type ChannelOutboundPublishOutboxStore,
  type ChannelOutboundPublishOutboxSummary,
} from "./outbound-publish-outbox.js";
import {
  CHANNEL_OUTBOUND_RECEIPT_RETENTION_MS,
  type ChannelOutboundReceiptStore,
  sqliteChannelOutboundReceiptStore,
} from "./outbound-receipts.js";
import {
  CHANNEL_OUTBOUND_CONSUMER,
  CHANNEL_OUTBOUND_STREAM,
  ensureChannelOutboundInfrastructure,
} from "./outbound-stream.js";
import { ChannelPresenceConsumer } from "./presence-consumer.js";
import {
  RUNNER_RELEASE_DRIFT_EXIT_CODE,
  RunnerReleaseGuard,
  type RunnerReleaseGuardOptions,
  type RunnerReleaseRelaunch,
  drainAndExitForRelaunch,
} from "./runner-release-guard.js";
import { runnerReleaseGuardAdapter } from "./runner-release-status.js";
import {
  startChannelBackendEgressResponder,
  type ChannelBackendEgressResponder,
  type ChannelBackendEgressResponderConnection,
} from "./backend-egress.js";
import { startChannelBackendPublicationReconciler } from "./backend.js";
import { createSlackNativeChannelDriver, slackNativeRuntimeHealth } from "./slack/driver.js";
import { createWhatsAppNativeChannelDriver } from "./whatsapp/driver.js";
import type { SlackSocketModeStatus } from "./slack/index.js";

const log = logger.child("channels:runner");

export const CHANNEL_OUTBOUND_RECEIPT_PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1_000;

export function collectNativeRuntimeDeliveries(
  runtimes: readonly Pick<NativeChannelDriverRuntime, "delivery" | "actions" | "media" | "presence">[],
): {
  deliveries: NativeTextDelivery[];
  actionDeliveries: NativeChatActionDelivery[];
  mediaDeliveries: NativeMediaDelivery[];
  presenceDeliveries: NativePresenceDelivery[];
} {
  return {
    deliveries: runtimes.flatMap((runtime) => (runtime.delivery ? [runtime.delivery] : [])),
    actionDeliveries: runtimes.flatMap((runtime) => (runtime.actions ? [runtime.actions] : [])),
    mediaDeliveries: runtimes.flatMap((runtime) => (runtime.media ? [runtime.media] : [])),
    presenceDeliveries: runtimes.flatMap((runtime) => (runtime.presence ? [runtime.presence] : [])),
  };
}

export function startChannelRunnerInboundActionResponder(options: {
  connection: NativeInboundChannelActionResponderConnection;
  handlers: readonly NativeInboundChannelActionHandler[];
  startResponder?: typeof startNativeInboundChannelActionResponder;
}): NativeInboundChannelActionResponder | null {
  if (options.handlers.length === 0) return null;
  return (options.startResponder ?? startNativeInboundChannelActionResponder)({
    connection: options.connection,
    handlers: options.handlers,
  });
}

/** Listens once the native manager is up, even with no native runtime: a request for a channel this runner does not run answers `CHANNEL_NOT_RUNNING` instead of timing out. */
export function startChannelRunnerControlResponder(options: {
  connection: NativeChannelControlResponderConnection;
  routes: readonly NativeChannelControlRoute[];
  startResponder?: typeof startNativeChannelControlResponder;
}): NativeChannelControlResponder {
  return (options.startResponder ?? startNativeChannelControlResponder)({
    connection: options.connection,
    routes: options.routes,
  });
}

export function startChannelRunnerBackendEgressResponder(options: {
  connection: ChannelBackendEgressResponderConnection;
  startResponder?: typeof startChannelBackendEgressResponder;
}): ChannelBackendEgressResponder {
  return (options.startResponder ?? startChannelBackendEgressResponder)({
    connection: options.connection,
  });
}

type ReceiptPruneTimer = ReturnType<typeof setInterval>;

export interface ChannelOutboundReceiptPrunerOptions {
  intervalMs?: number;
  now?: () => number;
  store?: Pick<ChannelOutboundReceiptStore, "pruneExpired">;
  publishOutboxStore?: Pick<ChannelOutboundPublishOutboxStore, "prunePublished">;
  setInterval?: (callback: () => void, intervalMs: number) => ReceiptPruneTimer;
  clearInterval?: (timer: ReceiptPruneTimer) => void;
}

export interface ChannelRunnerOptions {
  natsUrl?: string;
  consumeOutbound?: boolean;
  env?: NodeJS.ProcessEnv;
  /** Overrides what the guard that decides when a state-refused runner relaunches reads (tests). */
  releaseGuard?: Omit<RunnerReleaseGuardOptions, "onRelaunch">;
  /**
   * The runner is on an older release than the state its daemon prepared, and the
   * installed bundle is the newer one. The process owner drains and exits so the
   * supervisor relaunches it. Without this callback the runner only logs.
   */
  onReleaseDrift?: (relaunch: RunnerReleaseRelaunch) => void;
}

export type ChannelRunnerStatus = ChannelRunnerRuntimeStatus;

type AdapterStatus = ChannelAdapterHealth;

export class ChannelRunner {
  private running = false;
  private drainRequested = false;
  private startupTask: Promise<void> | null = null;
  private readonly workDrain = new TrackedWorkDrain("channels.registered-components");
  private drainTask: Promise<void> | null = null;
  private startedAt: number | null = null;
  private outboundInfrastructureReady = false;
  private outboundPublishReconciler: ChannelOutboundPublishReconciler | null = null;
  private outboundConsumer: ChannelOutboundConsumer | null = null;
  private presenceConsumer: ChannelPresenceConsumer | null = null;
  private deliveries: NativeTextDelivery[] = [];
  private actionDeliveries: NativeChatActionDelivery[] = [];
  private mediaDeliveries: NativeMediaDelivery[] = [];
  private presenceDeliveries: NativePresenceDelivery[] = [];
  private nativeChannelManager: NativeChannelDriverManager | null = null;
  private inboundActionResponder: NativeInboundChannelActionResponder | null = null;
  private controlResponder: NativeChannelControlResponder | null = null;
  private adapterStatuses = new Map<string, AdapterStatus>();
  private releaseGuard: RunnerReleaseGuard | null = null;
  private stopReceiptPruner: (() => void) | null = null;
  private healthResponder: ChannelRunnerHealthResponder | null = null;
  private backendEgressResponder: ChannelBackendEgressResponder | null = null;
  private stopBackendPublicationReconciler: (() => Promise<WorkDrainProof>) | null = null;

  constructor(private readonly options: ChannelRunnerOptions = {}) {}

  async start(): Promise<void> {
    assertRuntimeMaintenanceInactive();
    if (this.drainRequested || this.workDrain.status().phase !== "accepting") {
      throw new Error("WORK_DRAIN_ADMISSION_CLOSED");
    }
    this.startupTask ??= Promise.resolve().then(() => runAsSchemaConsumer(() => this.startAsConsumer()));
    return this.startupTask;
  }

  private async startAsConsumer(): Promise<void> {
    if (this.drainRequested) return;
    if (this.running) {
      log.warn("Channel runner already started");
      return;
    }

    this.startedAt = null;
    this.outboundInfrastructureReady = false;
    this.adapterStatuses.clear();
    this.releaseGuard = null;

    const env = this.options.env ?? process.env;
    // Stores resolve paths from process.env, even when a driver has custom options.
    if (
      canonicalStatePath(getRaviStateDir(env)) !== canonicalStatePath(getRaviStateDir(process.env)) ||
      canonicalStatePath(getCredentialsDbPath(env)) !== canonicalStatePath(getCredentialsDbPath(process.env))
    ) {
      throw new Error(
        "STATE_PATH_MISMATCH: channel options and process stores must select the same state and credentials",
      );
    }
    const runtimeState = await import("../db/runtime-state.js");
    if (this.drainRequested) return;
    runtimeState.assertRuntimeStateReady(process.env);
    await connectNats(this.options.natsUrl ?? env.NATS_URL ?? "nats://127.0.0.1:4222", {
      explicit: true,
      retry: true,
      role: "channels",
    });
    startChatCreatedEvents((topic, payload) => nats.emit(topic, payload));
    if (this.drainRequested) return;
    await configStore.startRefresh();
    if (this.drainRequested) return;
    await ensureChannelOutboundInfrastructure();
    if (this.drainRequested) return;
    runChannelOutboundLedgerMaintenance();
    this.stopReceiptPruner = startChannelOutboundReceiptPruner();

    this.outboundInfrastructureReady = true;
    this.running = true;
    this.startedAt = Date.now();
    this.healthResponder = startChannelRunnerHealthResponder({
      pid: process.pid,
      getStatus: () => this.status(),
      connection: getNats(),
    });

    await this.startNativeChannels(env);
    if (this.drainRequested) return;
    this.stopBackendPublicationReconciler = startChannelBackendPublicationReconciler();
    this.backendEgressResponder = startChannelRunnerBackendEgressResponder({
      connection: getNats(),
    });

    if (this.options.consumeOutbound !== false) {
      // The reconciler re-checks the prepared-state marker on every pass, so it is
      // where a runner left on an older release than its daemon first gets refused.
      const releaseGuard = new RunnerReleaseGuard({
        ...this.options.releaseGuard,
        onRelaunch: (relaunch) => {
          // `warn`, not `error`: the logger reads an `error` payload as a failure diagnostic and would drop these fields.
          log.warn(
            "Channel runner is on an older release than the state its daemon prepared; relaunching onto the installed release",
            {
              runningVersion: relaunch.runningVersion,
              installedVersion: relaunch.installedVersion,
              refusals: relaunch.refusals,
            },
          );
          this.options.onReleaseDrift?.(relaunch);
        },
      });
      this.releaseGuard = releaseGuard;
      this.outboundPublishReconciler = new ChannelOutboundPublishReconciler({
        isRunning: () => this.running,
        onLoopSuccess: () => releaseGuard.recordSuccess(),
        onLoopFailure: (error) => {
          releaseGuard.recordFailure(error);
        },
      });
      this.outboundPublishReconciler.start();

      // Staged outbound media older than the stream's retention (plus a day) has no job left that could send it; the
      // area must not grow forever. A younger file can still belong to a job in retry and is left alone.
      try {
        const removed = sweepOutboundMediaStaging();
        if (removed > 0) log.info("Swept expired staged outbound media", { removed });
      } catch (error) {
        log.warn("Staged outbound media sweep failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      }

      this.outboundConsumer = new ChannelOutboundConsumer({
        deliveries: this.deliveries,
        actionDeliveries: this.actionDeliveries,
        mediaDeliveries: this.mediaDeliveries,
        isRunning: () => this.running,
      });
      this.outboundConsumer.start();

      this.presenceConsumer = new ChannelPresenceConsumer({
        deliveries: this.presenceDeliveries,
        isRunning: () => this.running,
      });
      this.presenceConsumer.start();
    }

    log.info("Channel runner started", {
      pid: process.pid,
      consumeOutbound: this.options.consumeOutbound !== false,
      outboundStream: CHANNEL_OUTBOUND_STREAM,
      outboundConsumer: CHANNEL_OUTBOUND_CONSUMER,
      adapters: this.status().adapters,
    });
  }

  async stop(): Promise<void> {
    try {
      await runAsSchemaConsumer(() => this.stopAsConsumer());
    } catch (error) {
      this.workDrain.recordFailure("channel-runner-stop");
      throw error;
    }
  }

  drainStatus(): WorkDrainStatus {
    return this.workDrain.status();
  }

  requestDrain(timeoutMs?: number): Promise<WorkDrainProof> {
    return runAsSchemaConsumer(() => {
      if (!this.drainTask) {
        this.drainRequested = true;
        this.running = false;
        this.drainTask = this.workDrain.run("registered-component-stops", async () => {
          this.workDrain.beginDrain();
          // Start every admission stop before awaiting completion. Pending durable
          // queues remain untouched; accepted handlers must finish persistence.
          const stops: Array<() => unknown> = [
            () => {
              this.stopReceiptPruner?.();
              this.stopReceiptPruner = null;
            },
            () => this.stopBackendPublicationReconciler?.(),
            () => this.outboundPublishReconciler?.stop(),
            () => this.outboundConsumer?.stop(),
            () => this.presenceConsumer?.stop(),
            () => this.backendEgressResponder?.stop(),
            () => this.inboundActionResponder?.stop(),
            () => this.controlResponder?.stop(),
            () => this.nativeChannelManager?.stop({ requireDrain: true }),
          ];
          const results = await Promise.allSettled([...stops.map(async (stop) => stop()), this.startupTask]);
          const failures = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
          if (failures.length)
            throw new AggregateError(failures, "CHANNEL_RUNNER_DRAIN_UNPROVEN", { cause: failures[0] });
        });
        // Drain proof retains the failure latch; report the original component causes.
        void this.drainTask.catch((error) => {
          reportErrorDiagnostic(log, "Channel runner drain failed", error, {
            operation: "channel runner drain",
            code: "CHANNEL_RUNNER_DRAIN_UNPROVEN",
          });
        });
      }
      return this.workDrain.waitForDrain(timeoutMs);
    });
  }

  private async stopAsConsumer(): Promise<void> {
    log.info("Stopping channel runner", { pid: process.pid });
    await this.requestDrain();
    await this.healthResponder?.stop();
    this.healthResponder = null;
    this.stopBackendPublicationReconciler = null;
    this.outboundPublishReconciler = null;
    this.outboundConsumer = null;
    this.presenceConsumer = null;
    this.backendEgressResponder = null;
    this.inboundActionResponder = null;
    this.controlResponder = null;
    this.nativeChannelManager = null;
    this.deliveries = [];
    this.actionDeliveries = [];
    this.mediaDeliveries = [];
    this.presenceDeliveries = [];
    this.outboundInfrastructureReady = false;
    this.startedAt = null;
    configStore.stop();
    closeAllRaviDbs();
    await closeNats({ drainTimeoutMs: 2_000 });
    log.info("Channel runner stopped", { pid: process.pid });
  }

  status(): ChannelRunnerStatus {
    return runAsSchemaConsumer(() => this.statusAsConsumer());
  }

  private statusAsConsumer(): ChannelRunnerStatus {
    return {
      running: this.running,
      startedAt: this.startedAt,
      pid: process.pid,
      outbound: {
        stream: CHANNEL_OUTBOUND_STREAM,
        consumer: CHANNEL_OUTBOUND_CONSUMER,
        enabled: this.options.consumeOutbound !== false,
        infrastructureReady: this.outboundInfrastructureReady,
        consuming: this.outboundConsumer?.isConsuming() ?? false,
        publishOutbox: this.outboundPublishOutboxStatus(),
        ...this.outboundConsumer?.status(),
      },
      adapters: this.currentAdapterStatuses(),
    };
  }

  private async startNativeChannels(env: NodeJS.ProcessEnv): Promise<void> {
    const registry = createBuiltInNativeChannelDriverRegistry(env);

    try {
      const moduleConfigs = parseNativeChannelDriverModuleConfigs(env.RAVI_NATIVE_CHANNEL_DRIVERS);
      const loaded = await loadNativeChannelDriverModules(moduleConfigs, registry);
      for (const failure of loaded.failures) {
        this.markAdapter(`native-driver:${failure.provider}`, failure.provider, "failed", failure.reason);
        log.warn("Native channel driver was not loaded", {
          provider: failure.provider,
          reason: failure.reason,
        });
      }
    } catch (error) {
      const reason = error instanceof NativeChannelDriverContractError ? error.reason : "invalid_driver_configuration";
      this.markAdapter("native-driver:configuration", "native", "failed", reason);
      log.warn("Native channel driver configuration was rejected", { reason });
    }

    if (this.drainRequested) return;
    this.nativeChannelManager = new NativeChannelDriverManager({
      channels: configStore.getConfig().channels ?? {},
      registry,
    });
    await this.nativeChannelManager.start();
    if (this.drainRequested) return;
    this.inboundActionResponder = startChannelRunnerInboundActionResponder({
      connection: getNats(),
      handlers: this.nativeChannelManager.inboundActionHandlers(),
    });
    this.controlResponder = startChannelRunnerControlResponder({
      connection: getNats(),
      routes: this.nativeChannelManager.controlRoutes(),
    });
    this.deliveries.push(...this.nativeChannelManager.deliveries());
    this.actionDeliveries.push(...this.nativeChannelManager.actionDeliveries());
    this.mediaDeliveries.push(...this.nativeChannelManager.mediaDeliveries());
    this.presenceDeliveries.push(...this.nativeChannelManager.presenceDeliveries());
  }

  private currentAdapterStatuses(): AdapterStatus[] {
    const statuses = new Map(this.adapterStatuses);
    for (const health of this.nativeChannelManager?.health() ?? []) {
      statuses.set(health.id, health);
    }
    // Derived at read time from the guard, so it clears on the first accepted pass and has no copy to keep in sync.
    if (this.releaseGuard?.isRefused()) {
      const refused = runnerReleaseGuardAdapter();
      statuses.set(refused.id, refused);
    }
    return Array.from(statuses.values()).sort((a, b) => a.id.localeCompare(b.id));
  }

  private outboundPublishOutboxStatus(): ChannelOutboundPublishOutboxSummary {
    try {
      return this.outboundPublishReconciler?.status() ?? getChannelOutboundPublishOutboxSummary();
    } catch (error) {
      return {
        pendingCount: 0,
        lastError: {
          message: error instanceof Error ? error.message : String(error),
          at: Date.now(),
        },
      };
    }
  }

  private markAdapter(id: string, channelId: string, status: AdapterStatus["status"], reason?: string): void {
    this.adapterStatuses.set(id, {
      id,
      channelId,
      status,
      ...(reason ? { reason } : {}),
    });
  }
}

/**
 * The drivers that ship with Ravi. The `whatsapp` driver is inert: it only runs for a channel configured with provider
 * `whatsapp`, and WhatsApp instances still go through the Omni path until their per-instance cutover.
 */
export function createBuiltInNativeChannelDriverRegistry(env: NodeJS.ProcessEnv): NativeChannelDriverRegistry {
  const registry = new NativeChannelDriverRegistry();
  registry.register(createSlackNativeChannelDriver(env));
  registry.register(createWhatsAppNativeChannelDriver({ env }));
  return registry;
}

export function slackAdapterHealth(accountId: string, status: SlackSocketModeStatus): ChannelAdapterHealth {
  return {
    id: `slack:${accountId}`,
    channelId: "slack",
    ...slackNativeRuntimeHealth(status),
  };
}

export function pruneChannelOutboundReceiptLedger(
  now = Date.now(),
  store: Pick<ChannelOutboundReceiptStore, "pruneExpired"> = sqliteChannelOutboundReceiptStore,
): number {
  return store.pruneExpired(now - CHANNEL_OUTBOUND_RECEIPT_RETENTION_MS, now);
}

export function pruneChannelOutboundPublishOutbox(
  now = Date.now(),
  store: Pick<ChannelOutboundPublishOutboxStore, "prunePublished"> = sqliteChannelOutboundPublishOutboxStore,
): number {
  return store.prunePublished(now - CHANNEL_OUTBOUND_PUBLISH_RETENTION_MS, now);
}

export function runChannelOutboundLedgerMaintenance(
  now = Date.now(),
  stores: {
    receiptStore?: Pick<ChannelOutboundReceiptStore, "pruneExpired">;
    publishOutboxStore?: Pick<ChannelOutboundPublishOutboxStore, "prunePublished">;
  } = {},
): { receipts: number; publishJobs: number } {
  let receipts = 0;
  try {
    receipts = pruneChannelOutboundReceiptLedger(now, stores.receiptStore);
    if (receipts > 0) {
      log.info("Pruned expired channel outbound receipts", { count: receipts });
    }
  } catch (error) {
    log.warn("Failed to prune expired channel outbound receipts", { error });
  }

  let publishJobs = 0;
  try {
    publishJobs = pruneChannelOutboundPublishOutbox(now, stores.publishOutboxStore);
    if (publishJobs > 0) {
      log.info("Pruned expired channel outbound publish jobs", { count: publishJobs });
    }
  } catch (error) {
    log.warn("Failed to prune expired channel outbound publish jobs", { error });
  }

  return { receipts, publishJobs };
}

export function startChannelOutboundReceiptPruner(options: ChannelOutboundReceiptPrunerOptions = {}): () => void {
  const intervalMs = options.intervalMs ?? CHANNEL_OUTBOUND_RECEIPT_PRUNE_INTERVAL_MS;
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    throw new Error("Channel outbound receipt prune interval must be greater than zero");
  }

  const now = options.now ?? Date.now;
  const store = options.store ?? sqliteChannelOutboundReceiptStore;
  const publishOutboxStore = options.publishOutboxStore ?? sqliteChannelOutboundPublishOutboxStore;
  const scheduleInterval = options.setInterval ?? setInterval;
  const cancelInterval = options.clearInterval ?? clearInterval;
  const timer = scheduleInterval(() => {
    runAsSchemaConsumer(() => runChannelOutboundLedgerMaintenance(now(), { receiptStore: store, publishOutboxStore }));
  }, intervalMs);
  timer.unref?.();

  return () => cancelInterval(timer);
}

export async function startChannelRunner(options: ChannelRunnerOptions = {}): Promise<ChannelRunner> {
  const runner = new ChannelRunner(options);
  await runner.start();
  return runner;
}

const RUNNER_LOG_LEVELS = new Set<LogLevel>(["debug", "info", "warn", "error"]);

/**
 * The runner runs from the CLI bundle, whose logging defaults to `error`. As a
 * long-lived service it logs like the daemon instead: `RAVI_LOG_LEVEL`, else
 * `info`, so startup and adapter warnings reach the PM2 logs.
 */
export function resolveChannelRunnerLogLevel(env: NodeJS.ProcessEnv = process.env): LogLevel {
  const raw = env.RAVI_LOG_LEVEL?.trim().toLowerCase();
  return raw && RUNNER_LOG_LEVELS.has(raw as LogLevel) ? (raw as LogLevel) : "info";
}

/** Same pause as the daemon's refused entry (`src/cli/env.ts`), so PM2 does not spin a refused runner. */
export const RUNNER_STATE_REFUSAL_PAUSE_MS = 30_000;

/** Refusals already paused for, so the pause at the CLI's top level does not repeat one taken in the runner. */
const pausedRefusals = new WeakSet<object>();

/** The refusal in the chain, or null when the error is not one. */
function findRealStateRefusal(error: unknown): object | null {
  for (let current = error, depth = 0; current && depth < 8; depth++) {
    if ((current as { code?: unknown }).code === "REAL_STATE_ACCESS_REFUSED") return current as object;
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

/**
 * A runner the state guard refused exits; PM2 restarts it at once, and every
 * start runs `pm2 jlist` again. On a 1-vCPU host that loop is load that slows
 * the very query the guard waits on. Under PM2, pause before exiting.
 *
 * It also takes back the boot receipt this process wrote before the guard ran:
 * during the pause PM2 lists the runner as online with the same PID, and with
 * its receipt in place `ravi update` would count it as converged.
 */
export async function pauseAfterRunnerStateRefusal(
  error: unknown,
  env: NodeJS.ProcessEnv = process.env,
  wait: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<boolean> {
  const refusal = findRealStateRefusal(error);
  if (!refusal || env.pm_id === undefined || pausedRefusals.has(refusal)) return false;
  pausedRefusals.add(refusal);
  retireManagedRuntimeBoot("ravi-channels");
  log.error("Channel runner refused by the state guard; pausing before exit so PM2 does not restart it in a loop", {
    error,
    pauseMs: RUNNER_STATE_REFUSAL_PAUSE_MS,
  });
  await wait(RUNNER_STATE_REFUSAL_PAUSE_MS);
  return true;
}

/** N7: how many times a failing boot record is retried while the runner is ready, with a growing gap between. */
export const RUNNER_RECORD_RETRIES = 5;

export async function runChannelRunnerFromEnv(): Promise<void> {
  assertRuntimeMaintenanceInactive();
  logger.setLevel(resolveChannelRunnerLogLevel());
  // `stop` needs the runner and the runner's drift callback needs `stop`; the callback
  // cannot fire before the first reconcile passes have been refused, long after both exist.
  let stopRunner: ((signal: string, exitCode?: number) => Promise<void>) | null = null;
  // Entry identifies a process that may need to be recovered even if startup never finishes.
  let recorded = recordManagedRuntimeBoot("ravi-channels", false);
  if (!recorded) log.warn("Could not record process boot identity; runtime alignment will remain unverified");
  // N6: readiness is consumed only for a managed release; elsewhere (legacy global install, source checkout) the
  // runner keeps the base behaviour: one receipt at entry, no poll and no rewrite.
  const managedRelease = runsFromManagedRelease();
  let runner: ChannelRunner;
  try {
    runner = await startChannelRunner({
      consumeOutbound: process.env.RAVI_CHANNELS_CONSUME_OUTBOUND !== "0",
      // Not awaited: the reconcile loop that reported the drift has to be free to finish its drain.
      onReleaseDrift: () => void stopRunner?.("release-drift", RUNNER_RELEASE_DRIFT_EXIT_CODE),
    });
  } catch (cause) {
    await pauseAfterRunnerStateRefusal(cause);
    throw cause;
  }
  // Consumer.start() is asynchronous. A status check immediately after start can be premature.
  // N7: a record that keeps failing is retried with a growing gap (each try runs `pm2 jlist`, which blocks the event
  // loop), at most RUNNER_RECORD_RETRIES times, and the operator is told once when it gives up.
  let failures = 0;
  let skip = 0;
  const poll = monitorRunner(
    () => runner.status(),
    (ready) => {
      if (recorded) return refreshRunnerReady(ready);
      if (!ready || failures >= RUNNER_RECORD_RETRIES) return;
      if (skip > 0) {
        skip -= 1;
        return;
      }
      recorded = recordManagedRuntimeBoot("ravi-channels", true);
      if (recorded) return;
      failures += 1;
      skip = 2 ** failures - 1;
      if (failures === RUNNER_RECORD_RETRIES)
        log.warn("Gave up recording the channel runner's boot identity; runtime alignment will remain unverified", {
          attempts: failures,
        });
    },
  );
  let readiness: ReturnType<typeof setInterval> | null = null;
  if (managedRelease) {
    poll();
    readiness = setInterval(poll, 1_000);
    readiness.unref();
  }

  let stopping = false;
  const stop = async (signal: string, exitCode = 0) => {
    if (stopping) return;
    stopping = true;
    if (readiness) clearInterval(readiness);
    if (recorded && managedRelease) refreshRunnerReady(false);
    log.info("Received channel runner shutdown signal", { signal });
    if (exitCode !== 0) {
      await drainAndExitForRelaunch({
        stop: () => runner.stop(),
        exit: (code) => process.exit(code),
        onDrainFailure: (error) => log.warn("Channel runner drain was not proven before relaunching", { error }),
      });
      return;
    }
    await runner.stop();
    process.exit(0);
  };
  stopRunner = stop;

  process.on("SIGINT", () => {
    void stop("SIGINT");
  });
  process.on("SIGTERM", () => {
    void stop("SIGTERM");
  });

  await new Promise<void>(() => {});
}
