/**
 * SESSION_PROMPTS JetStream stream
 *
 * Work queue stream for routing session prompts to exactly one daemon.
 * Replaces NATS core pub/sub for ravi.session.*.prompt subjects.
 *
 * WorkQueuePolicy guarantees:
 *   - Each message is delivered to exactly one consumer
 *   - Message is deleted from stream after ack
 *   - If daemon crashes before ack, message is redelivered after ack_wait
 *
 * A single shared consumer ("ravi-prompts") is used by all daemons.
 * NATS automatically distributes messages across active pull subscribers
 * on the same consumer — no per-daemon consumers needed.
 */

import { AckPolicy, DeliverPolicy, RetentionPolicy, StringCodec, type JetStreamManager } from "nats";
import { getNats, ensureConnected, nats } from "../nats.js";
import { inferDeliveryBarrier, requireDeliveryBarrier, type DeliveryBarrierSource } from "../delivery-barriers.js";
import { recordPromptPublishedTrace } from "../session-trace/channel-trace.js";
import { logger } from "../utils/logger.js";
import { publishSessionPromptPublication } from "./session-prompt-publication.js";

const log = logger.child("session-stream");
const sc = StringCodec();

export const SESSION_STREAM = "SESSION_PROMPTS";
export const SESSION_SUBJECT_FILTER = "ravi.session.*.prompt";

/** Shared consumer name — all daemons pull from this single consumer. */
const CONSUMER_NAME = "ravi-prompts";
let legacyConsumerCleanupComplete = false;
let legacyConsumerCleanupInFlight: Promise<void> | null = null;
let sessionPromptInfrastructureInFlight: Promise<void> | null = null;
let sessionPromptInfrastructureReady = false;

export interface EnsureSessionPromptInfrastructureOptions {
  force?: boolean;
}

export interface PublishSessionPromptOptions {
  /** Stable JetStream message id used to collapse publication retries. */
  messageId?: string;
  /**
   * Receives the stream's verdict on the publish: `duplicate` is true when an earlier publish with the
   * same `messageId` inside the stream's duplicate window already holds this prompt, so nothing new was queued.
   */
  onAck?: (ack: { duplicate: boolean; confirmedAfterTimeout?: boolean }) => void;
  /**
   * Epoch ms by which the publish must be done (the caller's remaining budget). Without it the retry uses its
   * fixed attempt count; with it no attempt waits past the deadline.
   */
  deadlineAt?: number;
  /**
   * True only when repeating the caller's whole command reuses this same `messageId` (the id is derived from the
   * content or the caller's key, never random). The stream retries inside one call with the id either way; this
   * flag only decides whether a timeout may tell the caller "repeat the command, it never queues twice".
   */
  repeatable?: boolean;
  /**
   * Hard stop for the whole publish. When it aborts, the publish stops waiting at once (connect, setup check or
   * the stream's ack) and throws a typed timeout; a step that finishes afterwards never leads to a publish.
   */
  signal?: AbortSignal;
}

/** @internal Hands the stream's verdict on a publish to the caller that asked for it. */
export function reportSessionPromptPublishAck(
  options: PublishSessionPromptOptions,
  ack: { duplicate?: boolean } | undefined,
): void {
  options.onAck?.({ duplicate: ack?.duplicate === true });
}

/** @internal */
export function resolveSessionPromptPublishOptions(
  options: PublishSessionPromptOptions,
): { msgID: string } | undefined {
  return options.messageId ? { msgID: options.messageId } : undefined;
}

/**
 * The stream's ack for an idempotent prompt (one with a `messageId`) may not arrive in time when the daemon or
 * NATS is saturated, even though the stream stored the prompt. The publish is repeated with the same id: the
 * stream's duplicate window drops a second copy, so a retry never queues the prompt twice. A publish without an
 * id is never repeated (it could double the prompt). With a `deadlineAt` (the caller's remaining budget, e.g.
 * the CLI gateway's 30 s) each attempt waits only what is left, and no attempt starts without `MIN_ATTEMPT_MS`.
 */
export const SESSION_PROMPT_PUBLISH_ACK_TIMEOUT_MS = 7_000;
export const SESSION_PROMPT_PUBLISH_ATTEMPTS = 3;
export const SESSION_PROMPT_PUBLISH_RETRY_DELAY_MS = 250;
export const SESSION_PROMPT_PUBLISH_MIN_ATTEMPT_MS = 1_000;

/**
 * Where the publish stopped. `connect`, `infrastructure` and `budget` (no time left in the caller's budget) stop
 * before anything is sent, so the prompt is not queued; only `publish` may have reached the stream.
 */
export type SessionPromptPublishPhase = "connect" | "infrastructure" | "budget" | "publish";

/** The prompt stream never confirmed the prompt in time. Carries what a caller needs to explain it. */
export class SessionPromptPublishTimeoutError extends Error {
  readonly code = "PROMPT_PUBLISH_TIMEOUT";
  readonly phase: SessionPromptPublishPhase;
  readonly attempts: number;
  readonly messageId: string | undefined;
  readonly waitedMs: number;
  /** True only when the prompt may already be queued (the publish was sent). */
  readonly mayHaveRun: boolean;
  /**
   * True when repeating the caller's command cannot queue the prompt twice: it has a message id AND the caller
   * declared the id stable across runs (`repeatable`). A random id per run makes a repeat a second prompt.
   */
  readonly idempotent: boolean;
  constructor(input: {
    phase: SessionPromptPublishPhase;
    attempts: number;
    messageId: string | undefined;
    repeatable?: boolean;
    waitedMs: number;
    cause: unknown;
  }) {
    const where =
      input.phase === "publish"
        ? `the session prompt stream did not confirm the prompt after ${input.attempts} attempt(s) in ${Math.round(input.waitedMs / 1000)} s`
        : input.phase === "connect"
          ? "the connection to NATS did not answer in time, so nothing was sent"
          : input.phase === "budget"
            ? "the earlier steps used up the time budget before the publish, so nothing was sent"
            : "the session prompt stream did not answer its setup check in time, so nothing was sent";
    super(`Could not queue the session prompt: ${where}.`, { cause: input.cause });
    this.name = "SessionPromptPublishTimeoutError";
    this.phase = input.phase;
    this.attempts = input.attempts;
    this.messageId = input.messageId;
    this.waitedMs = input.waitedMs;
    this.mayHaveRun = input.phase === "publish";
    this.idempotent = Boolean(input.messageId) && input.repeatable === true;
  }
}

export function isSessionPromptPublishTimeoutError(error: unknown): error is SessionPromptPublishTimeoutError {
  return error instanceof SessionPromptPublishTimeoutError;
}

/** @internal A JetStream publish or NATS request whose answer did not come back in time (nats.js: TIMEOUT). */
export function isSessionPromptPublishAckTimeout(error: unknown): boolean {
  const value = error as { code?: unknown; message?: unknown; name?: unknown } | undefined;
  const code = typeof value?.code === "string" ? value.code.toUpperCase() : "";
  const name = typeof value?.name === "string" ? value.name.toUpperCase() : "";
  const message = typeof value?.message === "string" ? value.message.toUpperCase() : String(error).toUpperCase();
  return code === "TIMEOUT" || name === "TIMEOUT" || message === "TIMEOUT";
}

/** @internal Runs a step before the publish; its timeout becomes a typed failure that says nothing was sent. */
/** A step abandoned at the deadline may still reject later; nobody awaits it, so it is only logged. */
function logLateRejection(error: unknown): void {
  log.debug("A session prompt step rejected after its publish was aborted", { error });
}

/** @internal Waits for `promise`, or rejects with `onAbort()` as soon as `signal` aborts (without cancelling it). */
export function waitUnlessAborted<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
  onAbort: () => Error,
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch((lateError: unknown) => logLateRejection(lateError));
    return Promise.reject(onAbort());
  }
  return new Promise<T>((resolve, reject) => {
    const abort = () => {
      promise.catch((lateError: unknown) => logLateRejection(lateError));
      reject(onAbort());
    };
    signal.addEventListener("abort", abort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}

export async function runSessionPromptPrePublishStep<T>(
  phase: "connect" | "infrastructure",
  options: Pick<PublishSessionPromptOptions, "messageId" | "repeatable" | "signal">,
  step: () => Promise<T>,
  now: () => number = Date.now,
): Promise<T> {
  const startedAt = now();
  const stopped = (cause: unknown) =>
    new SessionPromptPublishTimeoutError({
      phase,
      attempts: 0,
      messageId: options.messageId,
      repeatable: options.repeatable,
      waitedMs: now() - startedAt,
      cause,
    });
  if (options.signal?.aborted) throw stopped(new Error("the publish was aborted before this step"));
  try {
    return await waitUnlessAborted(step(), options.signal, () =>
      stopped(new Error("the publish was aborted while this step was pending")),
    );
  } catch (error) {
    if (error instanceof SessionPromptPublishTimeoutError) throw error;
    if (!isSessionPromptPublishAckTimeout(error)) throw error;
    throw new SessionPromptPublishTimeoutError({
      phase,
      attempts: 0,
      messageId: options.messageId,
      repeatable: options.repeatable,
      waitedMs: now() - startedAt,
      cause: error,
    });
  }
}

/**
 * @internal Stops a publish whose caller's deadline has passed before anything is sent: a slow connect or setup
 * check must not lead to a publish after the caller has already given up.
 */
export function assertSessionPromptPublishBudget(
  options: Pick<PublishSessionPromptOptions, "messageId" | "repeatable" | "deadlineAt" | "signal">,
  startedAt: number,
  now: () => number = Date.now,
): void {
  const aborted = options.signal?.aborted === true;
  if (!aborted && options.deadlineAt === undefined) return;
  if (
    !aborted &&
    options.deadlineAt !== undefined &&
    options.deadlineAt - now() >= SESSION_PROMPT_PUBLISH_MIN_ATTEMPT_MS
  )
    return;
  throw new SessionPromptPublishTimeoutError({
    phase: "budget",
    attempts: 0,
    messageId: options.messageId,
    repeatable: options.repeatable,
    waitedMs: now() - startedAt,
    cause: new Error("no time left in the caller's budget to publish"),
  });
}

/**
 * @internal Publish once or, for an idempotent prompt, retry the ack timeout with the same id. The verdict handed
 * to `onAck` is `duplicate` only when the first ack says so. A duplicate after this call's own timed-out attempt is
 * reported as queued with `confirmedAfterTimeout`: the stream holds the prompt once, but it cannot say whether the
 * copy is this call's lost attempt or an identical send inside the window.
 */
export async function publishSessionPromptWithRetry(
  publish: (publishOptions: { msgID?: string; timeout?: number } | undefined) => Promise<{ duplicate?: boolean }>,
  options: PublishSessionPromptOptions,
  hooks: {
    delay?: (ms: number) => Promise<void>;
    onRetry?: (attempt: number, error: unknown) => void;
    now?: () => number;
  } = {},
): Promise<void> {
  const now = hooks.now ?? Date.now;
  const startedAt = now();
  const base = resolveSessionPromptPublishOptions(options);
  if (!base) {
    assertSessionPromptPublishBudget(options, startedAt, now);
    try {
      const ack = await waitUnlessAborted(
        publish(
          options.deadlineAt === undefined
            ? undefined
            : { timeout: Math.min(SESSION_PROMPT_PUBLISH_ACK_TIMEOUT_MS, options.deadlineAt - now()) },
        ),
        options.signal,
        () => Object.assign(new Error("TIMEOUT"), { code: "TIMEOUT" }),
      );
      reportSessionPromptPublishAck(options, ack);
      return;
    } catch (error) {
      if (!isSessionPromptPublishAckTimeout(error)) throw error;
      // Not repeated: without a message id a second publish could queue the prompt twice.
      throw new SessionPromptPublishTimeoutError({
        phase: "publish",
        attempts: 1,
        messageId: undefined,
        waitedMs: now() - startedAt,
        cause: error,
      });
    }
  }
  const wait = hooks.delay ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let lastError: unknown;
  let attempts = 0;
  for (let attempt = 1; attempt <= SESSION_PROMPT_PUBLISH_ATTEMPTS; attempt++) {
    const remaining = options.deadlineAt === undefined ? Number.POSITIVE_INFINITY : options.deadlineAt - now();
    if (remaining < SESSION_PROMPT_PUBLISH_MIN_ATTEMPT_MS) break;
    if (options.signal?.aborted) break;
    attempts = attempt;
    try {
      const ack = await waitUnlessAborted(
        publish({ ...base, timeout: Math.min(SESSION_PROMPT_PUBLISH_ACK_TIMEOUT_MS, remaining) }),
        options.signal,
        () => Object.assign(new Error("TIMEOUT"), { code: "TIMEOUT" }),
      );
      const duplicate = ack?.duplicate === true;
      options.onAck?.({
        duplicate: attempt === 1 && duplicate,
        ...(attempt > 1 && duplicate ? { confirmedAfterTimeout: true } : {}),
      });
      return;
    } catch (error) {
      lastError = error;
      if (!isSessionPromptPublishAckTimeout(error)) throw error;
      if (attempt === SESSION_PROMPT_PUBLISH_ATTEMPTS) break;
      // No pause before an attempt there is no time left for.
      const left = options.deadlineAt === undefined ? Number.POSITIVE_INFINITY : options.deadlineAt - now();
      if (left - SESSION_PROMPT_PUBLISH_RETRY_DELAY_MS < SESSION_PROMPT_PUBLISH_MIN_ATTEMPT_MS) break;
      hooks.onRetry?.(attempt, error);
      await wait(SESSION_PROMPT_PUBLISH_RETRY_DELAY_MS);
    }
  }
  throw new SessionPromptPublishTimeoutError({
    phase: attempts === 0 ? "budget" : "publish",
    attempts,
    messageId: options.messageId,
    repeatable: options.repeatable,
    waitedMs: now() - startedAt,
    cause: lastError ?? new Error("no time left in the caller's budget to publish"),
  });
}

export function getConsumerName(): string {
  return CONSUMER_NAME;
}

/**
 * Ensure the SESSION_PROMPTS JetStream stream exists.
 * Safe to call multiple times — idempotent.
 * Called once during daemon startup before bot and omni consumer start.
 */
export async function ensureSessionPromptsStream(existingJsm?: JetStreamManager): Promise<void> {
  const jsm = existingJsm ?? (await getNats().jetstreamManager());

  try {
    await jsm.streams.info(SESSION_STREAM);
    log.debug("SESSION_PROMPTS stream already exists");
    return;
  } catch {
    // Stream doesn't exist — create it
  }

  try {
    await jsm.streams.add({
      name: SESSION_STREAM,
      subjects: [SESSION_SUBJECT_FILTER],
      retention: RetentionPolicy.Workqueue,
      storage: "memory" as never, // prompts are ephemeral — no need for disk persistence
      max_age: 60_000_000_000, // 60s in nanoseconds — drop stale prompts
      num_replicas: 1,
    });
  } catch (err) {
    await ensureStreamExistsAfterRace(jsm, err);
    return;
  }

  log.info("Created SESSION_PROMPTS JetStream stream", {
    subjects: [SESSION_SUBJECT_FILTER],
    retention: "workqueue",
    storage: "memory",
    max_age_s: 60,
  });
}

/**
 * Clean up stale per-daemon consumers from previous code.
 * Old versions created consumers named "ravi-prompts-{pid}-{random}".
 * WorkQueue only allows one consumer — delete them before creating the shared one.
 */
async function cleanupLegacyConsumers(jsm: JetStreamManager): Promise<void> {
  const consumers = await jsm.consumers.list(SESSION_STREAM).next();
  for (const c of consumers) {
    if (c.name !== CONSUMER_NAME && c.name.startsWith("ravi-prompts")) {
      try {
        await jsm.consumers.delete(SESSION_STREAM, c.name);
        log.info("Deleted legacy consumer", { name: c.name });
      } catch (err) {
        if (isNotFoundError(err)) {
          log.debug("Legacy consumer already gone", { name: c.name });
          continue;
        }
        log.warn("Failed to delete legacy consumer", { name: c.name, error: err });
        throw err;
      }
    }
  }
}

async function ensureLegacyConsumersCleaned(jsm: JetStreamManager): Promise<void> {
  if (legacyConsumerCleanupComplete) return;
  if (!legacyConsumerCleanupInFlight) {
    legacyConsumerCleanupInFlight = cleanupLegacyConsumers(jsm)
      .then(() => {
        legacyConsumerCleanupComplete = true;
      })
      .catch((err) => {
        log.warn("Legacy consumer cleanup failed", { error: err });
        throw err;
      })
      .finally(() => {
        legacyConsumerCleanupInFlight = null;
      });
  }
  await legacyConsumerCleanupInFlight;
}

/**
 * Ensure the shared durable consumer exists on SESSION_PROMPTS.
 * Called during bot startup. Safe to call multiple times — idempotent.
 *
 * All daemons share this single consumer. NATS distributes messages
 * across active pull subscribers automatically (round-robin).
 */
export async function ensureSessionConsumer(jsm: JetStreamManager): Promise<void> {
  // One-time migration: delete old per-daemon consumers before adding the shared one.
  // If cleanup fails, the next recovery pass retries instead of permanently skipping it.
  await ensureLegacyConsumersCleaned(jsm);

  try {
    const consumerInfo = await jsm.consumers.info(SESSION_STREAM, CONSUMER_NAME);
    const streamInfo = await jsm.streams.info(SESSION_STREAM);
    if (isStaleSessionConsumer(consumerInfo, streamInfo)) {
      log.warn("Deleting stale session prompt consumer", {
        consumerName: CONSUMER_NAME,
        consumerStreamSeq: maxConsumerStreamSeq(consumerInfo),
        streamLastSeq: streamLastSeq(streamInfo),
      });
      await jsm.consumers.delete(SESSION_STREAM, CONSUMER_NAME);
    } else {
      log.debug("Session consumer already exists", { consumerName: CONSUMER_NAME });
      return;
    }
  } catch (err) {
    if (!isNotFoundError(err)) throw err;
    // Consumer doesn't exist — create it.
  }

  try {
    await jsm.consumers.add(SESSION_STREAM, {
      durable_name: CONSUMER_NAME,
      ack_policy: AckPolicy.Explicit,
      deliver_policy: DeliverPolicy.All,
      // ack_wait: 5 minutes (in nanoseconds) — long turns shouldn't timeout
      ack_wait: 300_000_000_000,
    });
  } catch (err) {
    await ensureConsumerExistsAfterRace(jsm, err);
    return;
  }

  log.info("Created session JetStream consumer", {
    stream: SESSION_STREAM,
    consumerName: CONSUMER_NAME,
    ack_wait_s: 300,
  });
}

/**
 * Ensure both sides of the prompt work queue exist.
 *
 * This is intentionally safe to call from publishers and health checks. If NATS
 * restarts, the memory-backed stream and durable consumer can disappear while
 * the daemon process stays alive; re-ensuring both pieces lets the pull loop
 * recover without requiring a full daemon restart.
 */
export async function ensureSessionPromptInfrastructure(
  existingJsm?: JetStreamManager,
  options: EnsureSessionPromptInfrastructureOptions = {},
): Promise<void> {
  if (sessionPromptInfrastructureReady && !options.force) return;
  if (sessionPromptInfrastructureInFlight) return sessionPromptInfrastructureInFlight;

  sessionPromptInfrastructureInFlight = ensureSessionPromptInfrastructureOnce(existingJsm)
    .then(() => {
      sessionPromptInfrastructureReady = true;
    })
    .catch((err) => {
      if (options.force) {
        sessionPromptInfrastructureReady = false;
      }
      throw err;
    })
    .finally(() => {
      sessionPromptInfrastructureInFlight = null;
    });
  return sessionPromptInfrastructureInFlight;
}

export function resetSessionPromptInfrastructureCacheForTests(): void {
  legacyConsumerCleanupComplete = false;
  legacyConsumerCleanupInFlight = null;
  sessionPromptInfrastructureInFlight = null;
  sessionPromptInfrastructureReady = false;
}

async function ensureSessionPromptInfrastructureOnce(existingJsm?: JetStreamManager): Promise<void> {
  const jsm = existingJsm ?? (await getNats().jetstreamManager());
  await ensureSessionPromptsStream(jsm);
  await ensureSessionConsumer(jsm);
}

/**
 * Publish a session prompt to the JetStream work queue.
 * Replaces: nats.emit(`ravi.session.${sessionName}.prompt`, payload)
 */
export async function publishSessionPrompt(
  sessionName: string,
  payload: Record<string, unknown>,
  options: PublishSessionPromptOptions = {},
): Promise<void> {
  const startedAt = Date.now();
  const nc = await runSessionPromptPrePublishStep("connect", options, () => ensureConnected());
  assertSessionPromptPublishBudget(options, startedAt);
  await runSessionPromptPrePublishStep("infrastructure", options, () => ensureSessionPromptInfrastructure());
  assertSessionPromptPublishBudget(options, startedAt);
  const js = nc.jetstream();
  const publishPrompt = (subject: string, encodedPayload: Uint8Array) =>
    publishSessionPromptWithRetry((publishOptions) => js.publish(subject, encodedPayload, publishOptions), options, {
      onRetry: (attempt, error) =>
        log.warn("SESSION_PROMPTS publish ack timed out; retrying with idempotent msgID", {
          sessionName,
          attempt,
          maxAttempts: SESSION_PROMPT_PUBLISH_ATTEMPTS,
          error,
        }),
    });
  const explicitDeliveryBarrier = typeof payload.deliveryBarrier === "string" ? payload.deliveryBarrier : undefined;
  const hasExplicitBarrier = Boolean(explicitDeliveryBarrier?.trim());
  const deliveryBarrier = hasExplicitBarrier
    ? requireDeliveryBarrier(explicitDeliveryBarrier, "deliveryBarrier")
    : inferDeliveryBarrier(payload);
  const deliveryBarrierSource =
    typeof payload.deliveryBarrierSource === "string" && isDeliveryBarrierSource(payload.deliveryBarrierSource)
      ? payload.deliveryBarrierSource
      : hasExplicitBarrier
        ? "explicit"
        : "inferred";
  const enrichedPayload = {
    ...payload,
    deliveryBarrier,
    deliveryBarrierSource,
  };
  const subject = `ravi.session.${sessionName}.prompt`;
  const encodedPayload = sc.encode(JSON.stringify(enrichedPayload));
  await publishSessionPromptPublication({
    sessionName,
    payload: enrichedPayload,
    publishDurably: async () => {
      try {
        await publishPrompt(subject, encodedPayload);
      } catch (error) {
        if (!isPromptPublishInfrastructureError(error)) {
          throw error;
        }
        sessionPromptInfrastructureReady = false;
        log.warn("SESSION_PROMPTS publish failed after cached infrastructure; revalidating once", {
          sessionName,
          error,
        });
        await runSessionPromptPrePublishStep("infrastructure", options, () =>
          ensureSessionPromptInfrastructure(undefined, { force: true }),
        );
        assertSessionPromptPublishBudget(options, startedAt);
        await publishPrompt(subject, encodedPayload);
      }
    },
    emitRuntimeEvent: (topic, eventPayload) => nats.emit(topic, eventPayload),
    recordPublishedTrace: recordPromptPublishedTrace,
    onRuntimeEventError: (error) => {
      log.warn("Failed to emit prompt published runtime event", {
        sessionName,
        error,
      });
    },
    onTraceError: (error) => {
      log.warn("Failed to record prompt published trace", { sessionName, error });
    },
  });
}

function isDeliveryBarrierSource(value: string): value is DeliveryBarrierSource {
  return value === "explicit" || value === "default" || value === "inferred";
}

async function ensureStreamExistsAfterRace(jsm: JetStreamManager, originalError: unknown): Promise<void> {
  try {
    await jsm.streams.info(SESSION_STREAM);
    log.debug("SESSION_PROMPTS stream created concurrently");
  } catch {
    throw originalError;
  }
}

async function ensureConsumerExistsAfterRace(jsm: JetStreamManager, originalError: unknown): Promise<void> {
  try {
    await jsm.consumers.info(SESSION_STREAM, CONSUMER_NAME);
    log.debug("Session consumer created concurrently", { consumerName: CONSUMER_NAME });
  } catch {
    throw originalError;
  }
}

function isNotFoundError(err: unknown): boolean {
  const message = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
  return message.includes("not found") || message.includes("deleted");
}

function isStaleSessionConsumer(consumerInfo: unknown, streamInfo: unknown): boolean {
  const consumerSeq = maxConsumerStreamSeq(consumerInfo);
  const lastSeq = streamLastSeq(streamInfo);
  return consumerSeq > 0 && lastSeq >= 0 && consumerSeq > lastSeq;
}

function maxConsumerStreamSeq(info: unknown): number {
  const record = info as {
    ack_floor?: { stream_seq?: unknown };
    delivered?: { stream_seq?: unknown };
  };
  return Math.max(toNumber(record.ack_floor?.stream_seq), toNumber(record.delivered?.stream_seq));
}

function streamLastSeq(info: unknown): number {
  const record = info as { state?: { last_seq?: unknown } };
  return toNumber(record.state?.last_seq, -1);
}

function toNumber(value: unknown, fallback = 0): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function isPromptPublishInfrastructureError(err: unknown): boolean {
  const message = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
  return (
    message.includes("stream not found") ||
    message.includes("consumer not found") ||
    message.includes("not found") ||
    message.includes("deleted") ||
    message.includes("no responders")
  );
}
