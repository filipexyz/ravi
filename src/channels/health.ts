import { JSONCodec } from "nats";

export const CHANNEL_RUNNER_HEALTH_SCHEMA_VERSION = 1 as const;
export const CHANNEL_RUNNER_HEALTH_SUBJECT_PREFIX = "_RAVI.channels.health";
/**
 * How long a health read waits for the runner, per attempt; the second attempt runs only after a timeout.
 *
 * Measured on 02/12 against the live runner (load ~4): 4 of 30 reads took 2.2 s to 3.6 s, all of it before the runner
 * built its answer (its event loop was busy) and ~1 ms on the way back; at load 9 to 10, half the reads passed the old
 * single 750 ms wait, so `ravi channels status` said `unreachable` and `ravi channels start` bounced a runner that was
 * alive. A runner that is gone has no subscriber and NATS answers `no_responders` at once, so the longer wait costs
 * only when the runner is alive and busy.
 */
export const DEFAULT_CHANNEL_RUNNER_HEALTH_ATTEMPT_TIMEOUTS_MS: readonly number[] = [1_500, 5_000];

export type ChannelAdapterHealthState =
  | "disabled"
  | "starting"
  | "connected"
  | "degraded"
  | "reconnecting"
  | "disconnected"
  | "failed";

export interface ChannelAdapterHealth {
  id: string;
  channelId: string;
  status: ChannelAdapterHealthState;
  reason?: string;
  /** Non-secret, stable code that narrows `reason` (for example `connection_not_found`). */
  detail?: string;
  connectedAt?: number;
  lastPongAt?: number;
  reconnectCount?: number;
  /**
   * Messages the line holds: it answered the provider `retry` and has not accepted them since. A connected line with
   * held messages is still connected; this is what tells the operator that something is stuck.
   */
  held?: ChannelAdapterHeldMessages;
}

export interface ChannelAdapterHeldMessages {
  count: number;
  oldestHeldAt?: number;
  lastHeldAt?: number;
  /** Stable reason codes, most frequent first. */
  reasons: Array<{ reason: string; count: number }>;
}

export interface ChannelRunnerRuntimeStatus {
  running: boolean;
  startedAt: number | null;
  pid: number;
  outbound: {
    stream: string;
    consumer: string;
    enabled: boolean;
    infrastructureReady: boolean;
    consuming: boolean;
    lastMessageAt?: number;
    lastError?: {
      phase: "consume_loop";
      message: string;
      at: number;
    };
    publishOutbox?: {
      pendingCount: number;
      oldestPendingAt?: number;
      nextAttemptAt?: number;
      lastPublishedAt?: number;
      lastError?: {
        message: string;
        at: number;
      };
    };
  };
  adapters: ChannelAdapterHealth[];
}

export interface ChannelRunnerHealthSnapshot extends ChannelRunnerRuntimeStatus {
  schemaVersion: typeof CHANNEL_RUNNER_HEALTH_SCHEMA_VERSION;
  observedAt: number;
}

export type ChannelRunnerHealthProbeFailureReason =
  | "timeout"
  | "no_responders"
  | "nats_unavailable"
  | "invalid_response"
  | "pid_mismatch";

export type ChannelRunnerHealthProbeResult =
  | { reachable: true; snapshot: ChannelRunnerHealthSnapshot }
  | {
      reachable: false;
      reason: ChannelRunnerHealthProbeFailureReason;
      /** How long the probe waited for an answer in total (across attempts); set when a request was sent. */
      waitedMs?: number;
      /** How many requests the probe sent. */
      attempts?: number;
    };

export interface ChannelRunnerHealthMessage {
  readonly data: Uint8Array;
  respond(data: Uint8Array): boolean;
}

export interface ChannelRunnerHealthSubscription extends AsyncIterable<ChannelRunnerHealthMessage> {
  unsubscribe(): void;
}

export interface ChannelRunnerHealthResponderConnection {
  subscribe(subject: string): ChannelRunnerHealthSubscription;
}

export interface ChannelRunnerHealthRequestConnection {
  request(subject: string, data: Uint8Array, options: { timeout: number }): Promise<{ readonly data: Uint8Array }>;
}

export interface ChannelRunnerHealthResponder {
  readonly subject: string;
  stop(): Promise<void>;
}

const codec = JSONCodec<unknown>();

export function channelRunnerHealthSubject(pid: number): string {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    throw new Error("Channel runner health PID must be a positive integer");
  }
  return `${CHANNEL_RUNNER_HEALTH_SUBJECT_PREFIX}.${pid}`;
}

export function createChannelRunnerHealthSnapshot(
  status: ChannelRunnerRuntimeStatus,
  observedAt = Date.now(),
): ChannelRunnerHealthSnapshot {
  return {
    schemaVersion: CHANNEL_RUNNER_HEALTH_SCHEMA_VERSION,
    observedAt,
    running: status.running,
    startedAt: status.startedAt,
    pid: status.pid,
    outbound: { ...status.outbound },
    adapters: status.adapters.map((adapter) => ({ ...adapter })),
  };
}

export function startChannelRunnerHealthResponder(options: {
  pid: number;
  getStatus: () => ChannelRunnerRuntimeStatus;
  connection: ChannelRunnerHealthResponderConnection;
  now?: () => number;
}): ChannelRunnerHealthResponder {
  const subject = channelRunnerHealthSubject(options.pid);
  const subscription = options.connection.subscribe(subject);
  let stopped = false;

  const loop = (async () => {
    for await (const message of subscription) {
      if (stopped) break;
      try {
        const snapshot = createChannelRunnerHealthSnapshot(options.getStatus(), options.now?.() ?? Date.now());
        message.respond(codec.encode(snapshot));
      } catch {
        // A health read must never take down the channel runner or expose an internal error.
      }
    }
  })();

  return {
    subject,
    async stop(): Promise<void> {
      if (stopped) return;
      stopped = true;
      subscription.unsubscribe();
      await loop.catch(() => {});
    },
  };
}

export async function probeChannelRunnerHealth(options: {
  pid: number;
  /** One attempt with this wait (the old form). `attemptTimeoutsMs` wins when both are set. */
  timeoutMs?: number;
  /** The wait of each attempt; a later attempt runs only after a timeout. */
  attemptTimeoutsMs?: readonly number[];
  /** Clock for `waitedMs` (tests). */
  now?: () => number;
  connect?: () => Promise<ChannelRunnerHealthRequestConnection>;
}): Promise<ChannelRunnerHealthProbeResult> {
  let subject: string;
  try {
    subject = channelRunnerHealthSubject(options.pid);
  } catch {
    return { reachable: false, reason: "invalid_response" };
  }

  let connection: ChannelRunnerHealthRequestConnection;
  try {
    connection = await (options.connect ?? defaultHealthConnection)();
  } catch {
    return { reachable: false, reason: "nats_unavailable" };
  }

  // `timeoutMs` keeps the single-attempt form for callers (and tests) that pass one wait.
  const attemptTimeouts =
    options.attemptTimeoutsMs ??
    (options.timeoutMs !== undefined ? [options.timeoutMs] : DEFAULT_CHANNEL_RUNNER_HEALTH_ATTEMPT_TIMEOUTS_MS);
  const now = options.now ?? (() => performance.now());
  const startedAt = now();
  let response: { readonly data: Uint8Array } | undefined;
  let attempts = 0;
  for (const timeout of attemptTimeouts) {
    attempts += 1;
    try {
      response = await connection.request(subject, codec.encode({}), { timeout });
      break;
    } catch (error) {
      const reason = healthRequestFailureReason(error);
      const waitedMs = Math.max(0, Math.round(now() - startedAt));
      // Only a timeout is worth another attempt: the runner may be alive and busy. `no_responders` means nobody listens
      // on the runner's subject (gone or not subscribed yet), and NATS being down will not heal in a second.
      if (reason !== "timeout" || attempts >= attemptTimeouts.length) {
        return { reachable: false, reason, waitedMs, attempts };
      }
    }
  }
  if (!response) return { reachable: false, reason: "timeout", waitedMs: Math.round(now() - startedAt), attempts };

  let decoded: unknown;
  try {
    decoded = codec.decode(response.data);
  } catch {
    return { reachable: false, reason: "invalid_response" };
  }

  if (!isChannelRunnerHealthSnapshot(decoded)) {
    return { reachable: false, reason: "invalid_response" };
  }
  if (decoded.pid !== options.pid) {
    return { reachable: false, reason: "pid_mismatch" };
  }
  return { reachable: true, snapshot: decoded };
}

export function isChannelRunnerHealthSnapshot(value: unknown): value is ChannelRunnerHealthSnapshot {
  if (!isRecord(value)) return false;
  if (value.schemaVersion !== CHANNEL_RUNNER_HEALTH_SCHEMA_VERSION) return false;
  if (!isPositiveInteger(value.pid)) return false;
  if (typeof value.running !== "boolean") return false;
  if (value.startedAt !== null && !isFiniteNumber(value.startedAt)) return false;
  if (!isFiniteNumber(value.observedAt)) return false;
  if (!isRecord(value.outbound)) return false;
  if (typeof value.outbound.stream !== "string" || typeof value.outbound.consumer !== "string") return false;
  if (typeof value.outbound.enabled !== "boolean") return false;
  if (typeof value.outbound.infrastructureReady !== "boolean") return false;
  if (typeof value.outbound.consuming !== "boolean") return false;
  if (value.outbound.lastMessageAt !== undefined && !isFiniteNumber(value.outbound.lastMessageAt)) return false;
  if (value.outbound.lastError !== undefined && !isOutboundLastError(value.outbound.lastError)) return false;
  if (value.outbound.publishOutbox !== undefined && !isOutboundPublishOutbox(value.outbound.publishOutbox))
    return false;
  if (!Array.isArray(value.adapters) || !value.adapters.every(isChannelAdapterHealth)) return false;
  return true;
}

function isOutboundLastError(
  value: unknown,
): value is NonNullable<ChannelRunnerRuntimeStatus["outbound"]["lastError"]> {
  if (!isRecord(value)) return false;
  if (value.phase !== "consume_loop") return false;
  if (typeof value.message !== "string") return false;
  if (!isFiniteNumber(value.at)) return false;
  return true;
}

function isOutboundPublishOutbox(
  value: unknown,
): value is NonNullable<ChannelRunnerRuntimeStatus["outbound"]["publishOutbox"]> {
  if (!isRecord(value)) return false;
  if (typeof value.pendingCount !== "number" || value.pendingCount < 0) return false;
  if (value.oldestPendingAt !== undefined && !isFiniteNumber(value.oldestPendingAt)) return false;
  if (value.nextAttemptAt !== undefined && !isFiniteNumber(value.nextAttemptAt)) return false;
  if (value.lastPublishedAt !== undefined && !isFiniteNumber(value.lastPublishedAt)) return false;
  if (value.lastError !== undefined) {
    if (!isRecord(value.lastError)) return false;
    if (typeof value.lastError.message !== "string") return false;
    if (!isFiniteNumber(value.lastError.at)) return false;
  }
  return true;
}

function isChannelAdapterHealth(value: unknown): value is ChannelAdapterHealth {
  if (!isRecord(value)) return false;
  if (typeof value.id !== "string" || typeof value.channelId !== "string") return false;
  if (!CHANNEL_ADAPTER_HEALTH_STATES.has(value.status)) return false;
  if (value.reason !== undefined && typeof value.reason !== "string") return false;
  if (value.detail !== undefined && typeof value.detail !== "string") return false;
  if (value.connectedAt !== undefined && !isFiniteNumber(value.connectedAt)) return false;
  if (value.lastPongAt !== undefined && !isFiniteNumber(value.lastPongAt)) return false;
  if (
    value.reconnectCount !== undefined &&
    (typeof value.reconnectCount !== "number" ||
      !Number.isSafeInteger(value.reconnectCount) ||
      value.reconnectCount < 0)
  ) {
    return false;
  }
  if (value.held !== undefined && !isAdapterHeldMessages(value.held)) return false;
  return true;
}

function isAdapterHeldMessages(value: unknown): value is ChannelAdapterHeldMessages {
  if (!isRecord(value)) return false;
  if (typeof value.count !== "number" || !Number.isSafeInteger(value.count) || value.count < 0) return false;
  if (value.oldestHeldAt !== undefined && !isFiniteNumber(value.oldestHeldAt)) return false;
  if (value.lastHeldAt !== undefined && !isFiniteNumber(value.lastHeldAt)) return false;
  if (!Array.isArray(value.reasons)) return false;
  return value.reasons.every(
    (entry) =>
      isRecord(entry) &&
      typeof entry.reason === "string" &&
      typeof entry.count === "number" &&
      Number.isSafeInteger(entry.count) &&
      entry.count >= 0,
  );
}

const CHANNEL_ADAPTER_HEALTH_STATES = new Set<unknown>([
  "disabled",
  "starting",
  "connected",
  "degraded",
  "reconnecting",
  "disconnected",
  "failed",
]);

function healthRequestFailureReason(error: unknown): ChannelRunnerHealthProbeFailureReason {
  const record = isRecord(error) ? error : {};
  const code = typeof record.code === "string" ? record.code.toUpperCase() : "";
  const name = error instanceof Error ? error.name.toUpperCase() : "";
  const message = error instanceof Error ? error.message.toLowerCase() : "";
  if (code === "503" || code === "NO_RESPONDERS" || message.includes("no responders")) return "no_responders";
  if (code === "TIMEOUT" || name.includes("TIMEOUT") || message.includes("timeout")) return "timeout";
  return "nats_unavailable";
}

async function defaultHealthConnection(): Promise<ChannelRunnerHealthRequestConnection> {
  const { ensureConnected } = await import("../nats.js");
  return await ensureConnected();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}
