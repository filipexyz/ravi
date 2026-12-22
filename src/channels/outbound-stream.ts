import { createHash, randomUUID } from "node:crypto";
import { AckPolicy, DeliverPolicy, RetentionPolicy, StringCodec, type JetStreamManager } from "nats";
import { ensureConnected, getNats } from "../nats.js";
import type { ChannelAutomaticOutputOrigin, MessageTarget, ResponseMessage } from "../runtime/message-types.js";
import { isSilentTokenText } from "../silent-token.js";
import { logger } from "../utils/logger.js";
import type { ChannelChatActionContent } from "./chat-actions.js";
import type { ChannelMediaDescriptor, ChannelMediaOutboundContent } from "./outbound-media-staging.js";

const log = logger.child("channels:outbound-stream");
const sc = StringCodec();

export const CHANNEL_OUTBOUND_STREAM = "CHANNEL_OUTBOUND";
export const CHANNEL_OUTBOUND_SUBJECT_FILTER = "ravi.channel.outbound.*";
export const CHANNEL_OUTBOUND_CONSUMER = "ravi-channel-outbound";

/** How long the stream keeps a job (and so how long a job can still be redelivered). */
export const CHANNEL_OUTBOUND_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1_000;
const MAX_AGE_NS = CHANNEL_OUTBOUND_MAX_AGE_MS * 1_000_000;
const MAX_BYTES = 256 * 1024 * 1024;
const PUBLISH_ACK_TIMEOUT_MS = 10_000;
const PUBLISH_RETRY_ATTEMPTS = 3;
const PUBLISH_RETRY_DELAY_MS = 250;

let channelOutboundInfrastructureInFlight: Promise<void> | null = null;
let channelOutboundInfrastructureReady = false;

export type ChannelOutboundJobStatus =
  | "queued"
  | "claimed"
  | "rendering"
  | "sending"
  | "sent"
  | "delivered"
  | "failed"
  | "cancelled"
  | "dead_lettered";

export interface ChannelOutboundRequest {
  requestId: string;
  channelId: string;
  instanceId?: string;
  accountId: string;
  targetChatId: string;
  targetThreadId?: string;
  origin: {
    sessionName: string;
    emitId: string;
    traceTurnId?: string;
    responseVersion?: number;
    runtimePid?: number;
    responsePhase?: string;
    canonicalMessageId?: string;
    automatic?: ChannelAutomaticOutputOrigin;
    automaticTerminalResponseId?: string;
  };
  content:
    | {
        type: "text";
        text: string;
        /** `markdown`: the delivering adapter renders `text` (Slack: Block Kit). */
        format?: "markdown";
      }
    | ChannelChatActionContent
    | ChannelMediaOutboundContent;
  idempotencyKey: string;
  /**
   * Keep this send's receipt (and the platform message id it records) after the receipt retention: the sender needs to
   * know later that the message went out and where it is (a notice it edits in place). Never pruned.
   */
  retainReceipt?: true;
  policyHints?: Record<string, unknown>;
  target: MessageTarget;
  metadata?: ResponseMessage["metadata"];
}

export interface ChannelOutboundJob {
  jobId: string;
  status: ChannelOutboundJobStatus;
  request: ChannelOutboundRequest;
  attemptCount: number;
  createdAt: number;
  updatedAt: number;
  nextAttemptAt?: number;
  terminalError?: {
    code: string;
    message: string;
    retryable: boolean;
  };
}

export interface ChannelTextOutboundJobInput {
  traceTurnId?: string;
  requestId: string;
  sessionName: string;
  emitId: string;
  idempotencyKey: string;
  target: MessageTarget;
  text: string;
  format?: "markdown";
  responsePhase?: string;
  canonicalMessageId?: string;
  automatic?: ChannelAutomaticOutputOrigin;
  automaticTerminalResponseId?: string;
  metadata?: ResponseMessage["metadata"];
  /** See `ChannelOutboundRequest.retainReceipt`. */
  retainReceipt?: true;
  now?: number;
}

export type BuildChannelOutboundJobResult =
  | { ok: true; job: ChannelOutboundJob }
  | { ok: false; reason: "missing_target" | "missing_emit_id" | "empty_response" | "silent_response" };

export async function ensureChannelOutboundStream(existingJsm?: JetStreamManager): Promise<void> {
  const jsm = existingJsm ?? (await getNats().jetstreamManager());

  try {
    await jsm.streams.info(CHANNEL_OUTBOUND_STREAM);
    log.debug("CHANNEL_OUTBOUND stream already exists");
    return;
  } catch {
    // Stream does not exist yet.
  }

  try {
    await jsm.streams.add({
      name: CHANNEL_OUTBOUND_STREAM,
      description: "Durable channel outbound delivery jobs",
      subjects: [CHANNEL_OUTBOUND_SUBJECT_FILTER],
      retention: RetentionPolicy.Workqueue,
      storage: "file" as never,
      max_age: MAX_AGE_NS,
      max_bytes: MAX_BYTES,
      num_replicas: 1,
    });
  } catch (err) {
    await ensureStreamExistsAfterRace(jsm, err);
    return;
  }

  log.info("Created CHANNEL_OUTBOUND JetStream stream", {
    subjects: [CHANNEL_OUTBOUND_SUBJECT_FILTER],
    retention: "workqueue",
    storage: "file",
    max_age_days: 7,
    max_bytes: MAX_BYTES,
  });
}

export async function ensureChannelOutboundConsumer(existingJsm?: JetStreamManager): Promise<void> {
  const jsm = existingJsm ?? (await getNats().jetstreamManager());

  try {
    const consumerInfo = await jsm.consumers.info(CHANNEL_OUTBOUND_STREAM, CHANNEL_OUTBOUND_CONSUMER);
    const streamInfo = await jsm.streams.info(CHANNEL_OUTBOUND_STREAM);
    if (isStaleChannelOutboundConsumer(consumerInfo, streamInfo)) {
      log.warn("Deleting stale channel outbound consumer", {
        consumerName: CHANNEL_OUTBOUND_CONSUMER,
        consumerStreamSeq: maxConsumerStreamSeq(consumerInfo),
        streamLastSeq: streamLastSeq(streamInfo),
      });
      await jsm.consumers.delete(CHANNEL_OUTBOUND_STREAM, CHANNEL_OUTBOUND_CONSUMER);
    } else {
      log.debug("Channel outbound consumer already exists", { consumerName: CHANNEL_OUTBOUND_CONSUMER });
      return;
    }
  } catch (err) {
    if (!isNotFoundError(err)) throw err;
    // Consumer does not exist yet.
  }

  try {
    await jsm.consumers.add(CHANNEL_OUTBOUND_STREAM, {
      durable_name: CHANNEL_OUTBOUND_CONSUMER,
      ack_policy: AckPolicy.Explicit,
      deliver_policy: DeliverPolicy.All,
      ack_wait: 300_000_000_000,
    });
  } catch (err) {
    await ensureConsumerExistsAfterRace(jsm, err);
    return;
  }

  log.info("Created CHANNEL_OUTBOUND JetStream consumer", {
    stream: CHANNEL_OUTBOUND_STREAM,
    consumerName: CHANNEL_OUTBOUND_CONSUMER,
    ack_wait_s: 300,
  });
}

function isStaleChannelOutboundConsumer(consumerInfo: unknown, streamInfo: unknown): boolean {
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

function isNotFoundError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /not found|not exist|404/i.test(message);
}

export async function ensureChannelOutboundInfrastructure(existingJsm?: JetStreamManager): Promise<void> {
  if (channelOutboundInfrastructureReady) return;
  if (channelOutboundInfrastructureInFlight) return channelOutboundInfrastructureInFlight;

  channelOutboundInfrastructureInFlight = ensureChannelOutboundInfrastructureOnce(existingJsm)
    .then(() => {
      channelOutboundInfrastructureReady = true;
    })
    .finally(() => {
      channelOutboundInfrastructureInFlight = null;
    });
  return channelOutboundInfrastructureInFlight;
}

/**
 * True when JetStream says the CHANNEL_OUTBOUND stream or its durable consumer is gone: API error 404 or
 * `err_code` 10059 (stream not found) / 10014 (consumer not found), the `stream not found` and `consumer not found`
 * messages, or a `503` "no responders" on publish (no stream owns the subject any more). A missing resource is
 * recoverable by recreating it; any other error is not, and must not be treated as one.
 */
export function isChannelOutboundMissingResourceError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as { message?: unknown; code?: unknown; err_code?: unknown; api_error?: unknown };
  const api = (typeof record.api_error === "object" && record.api_error ? record.api_error : {}) as {
    code?: unknown;
    err_code?: unknown;
  };
  const codes = [record.code, record.err_code, api.code, api.err_code].map((value) => String(value ?? ""));
  if (codes.some((code) => code === "404" || code === "503" || code === "10059" || code === "10014")) return true;
  const message = error instanceof Error ? error.message : String(record.message ?? "");
  return /stream not found|consumer not found|no responders available|no stream matches subject/i.test(message);
}

/**
 * Forgets that the stream and consumer exist so the next `ensureChannelOutboundInfrastructure()` checks again and
 * recreates what is missing. The ready flag is a cache of "this process already checked"; a stream deleted while
 * the process lives (restored or swapped NATS, wiped JetStream: the 31/10 incident) makes that cache wrong, and
 * without this the consume loop retries `stream not found` forever while no reply is delivered.
 */
export function invalidateChannelOutboundInfrastructureCache(reason: { phase: string; error?: unknown }): void {
  const wasReady = channelOutboundInfrastructureReady;
  channelOutboundInfrastructureReady = false;
  log.warn("CHANNEL_OUTBOUND stream or consumer is missing; will recreate it", {
    phase: reason.phase,
    wasReady,
    error: reason.error === undefined ? undefined : formatErrorMessage(reason.error),
    nextStep: "the infrastructure check runs again on the next attempt; no restart is needed",
  });
}

export function resetChannelOutboundInfrastructureCacheForTests(): void {
  channelOutboundInfrastructureInFlight = null;
  channelOutboundInfrastructureReady = false;
}

async function ensureChannelOutboundInfrastructureOnce(existingJsm?: JetStreamManager): Promise<void> {
  const jsm = existingJsm ?? (await getNats().jetstreamManager());
  await ensureChannelOutboundStream(jsm);
  await ensureChannelOutboundConsumer(jsm);
}

export async function publishChannelOutboundJob(job: ChannelOutboundJob): Promise<void> {
  const nc = await ensureConnected();
  await ensureChannelOutboundInfrastructure();
  const js = nc.jetstream();
  const subject = subjectForChannel(job.request.channelId);
  const payload = sc.encode(JSON.stringify(job));
  let lastError: unknown;

  for (let attempt = 1; attempt <= PUBLISH_RETRY_ATTEMPTS; attempt++) {
    try {
      await js.publish(subject, payload, {
        msgID: job.request.idempotencyKey,
        timeout: PUBLISH_ACK_TIMEOUT_MS,
        expect: {
          streamName: CHANNEL_OUTBOUND_STREAM,
        },
      });
      return;
    } catch (error) {
      lastError = error;
      if (isChannelOutboundMissingResourceError(error) && attempt < PUBLISH_RETRY_ATTEMPTS) {
        // The stream vanished under a live process: recreate it and publish again with the same idempotent msgID.
        invalidateChannelOutboundInfrastructureCache({ phase: "publish", error });
        try {
          await ensureChannelOutboundInfrastructure();
        } catch (recreateError) {
          lastError = recreateError;
          break;
        }
        continue;
      }
      if (!isPublishAckTimeout(error) || attempt === PUBLISH_RETRY_ATTEMPTS) break;
      log.warn("CHANNEL_OUTBOUND publish ack timed out; retrying with idempotent msgID", {
        jobId: job.jobId,
        channelId: job.request.channelId,
        attempt,
        maxAttempts: PUBLISH_RETRY_ATTEMPTS,
        error: formatErrorMessage(error),
      });
      await delay(PUBLISH_RETRY_DELAY_MS);
    }
  }

  throw lastError;
}

/**
 * Builds, but does not publish, a text job; returns a reason when target, emit
 * ID or text is missing, or the text is a silence-only marker. Slack Markdown
 * travels unchanged and automatic origin metadata is copied for later checks.
 * The wrapper key derives from session, emit and destination; it is distinct
 * from the canonical automatic part identity validated by the consumer.
 */
export function buildChannelOutboundJobFromResponse(
  sessionName: string,
  response: ResponseMessage,
  options: { now?: number } = {},
): BuildChannelOutboundJobResult {
  const target = response.target;
  if (!target) return { ok: false, reason: "missing_target" };

  const emitId = response._emitId;
  if (!emitId) return { ok: false, reason: "missing_emit_id" };

  const rawText = response.error ? `Error: ${response.error}` : response.response;
  if (!rawText) return { ok: false, reason: "empty_response" };
  // Last boundary before the channel job: a marker-only delivery is silence,
  // including whitespace/truncated variants. Mixed prose is left untouched.
  if (isSilentTokenText(rawText)) return { ok: false, reason: "silent_response" };
  // Slack renders the agent's Markdown at delivery (Block Kit), so it travels as written.
  const markdown = isSlackChannel(target.channel);

  const now = options.now ?? Date.now();
  const requestId = `runtime:${sessionName}:${emitId}`;
  const channelId = target.channel || "unknown";
  const idempotencyKey = `${requestId}:${channelId}:${target.accountId}:${target.chatId}:${target.threadId ?? "root"}`;

  return {
    ok: true,
    job: {
      jobId: requestId,
      status: "queued",
      attemptCount: 0,
      createdAt: now,
      updatedAt: now,
      request: {
        requestId,
        channelId,
        ...(target.instanceId ? { instanceId: target.instanceId } : {}),
        accountId: target.accountId,
        targetChatId: target.chatId,
        ...(target.threadId ? { targetThreadId: target.threadId } : {}),
        origin: {
          sessionName,
          emitId,
          traceTurnId: response.traceTurnId,
          responseVersion:
            typeof (response as { _v?: unknown })._v === "number" ? (response as { _v: number })._v : undefined,
          runtimePid:
            typeof (response as { _pid?: unknown })._pid === "number" ? (response as { _pid: number })._pid : undefined,
          responsePhase: response.metadata?.item?.phase,
          ...(response._automaticOutputOrigin ? { automatic: structuredClone(response._automaticOutputOrigin) } : {}),
          ...(response._automaticTerminalResponseId
            ? { automaticTerminalResponseId: response._automaticTerminalResponseId }
            : {}),
        },
        content: {
          type: "text",
          text: rawText,
          ...(markdown ? { format: "markdown" as const } : {}),
        },
        idempotencyKey,
        target,
        ...(response.metadata && typeof response.metadata === "object" ? { metadata: response.metadata } : {}),
      },
    },
  };
}

/**
 * Builds an unsent job, trimming required identifiers and rejecting blank text
 * while retaining the original text bytes and target object. Copies automatic
 * origin metadata but does not validate a terminal manifest or grant frozen
 * target treatment/authority; those checks belong to the delivery boundary.
 */
export function buildChannelTextOutboundJob(input: ChannelTextOutboundJobInput): ChannelOutboundJob {
  const requestId = input.requestId.trim();
  const sessionName = input.sessionName.trim();
  const emitId = input.emitId.trim();
  const idempotencyKey = input.idempotencyKey.trim();
  const canonicalMessageId = input.canonicalMessageId?.trim();
  if (!requestId) throw new Error("requestId is required");
  if (!sessionName) throw new Error("sessionName is required");
  if (!emitId) throw new Error("emitId is required");
  if (!idempotencyKey) throw new Error("idempotencyKey is required");
  if (!input.text.trim()) throw new Error("text is required");

  const now = input.now ?? Date.now();
  const channelId = input.target.channel.trim().toLowerCase() || "unknown";
  return {
    jobId: requestId,
    status: "queued",
    attemptCount: 0,
    createdAt: now,
    updatedAt: now,
    request: {
      requestId,
      channelId,
      ...(input.target.instanceId ? { instanceId: input.target.instanceId } : {}),
      accountId: input.target.accountId,
      targetChatId: input.target.chatId,
      ...(input.target.threadId ? { targetThreadId: input.target.threadId } : {}),
      origin: {
        sessionName,
        emitId,
        ...(input.traceTurnId ? { traceTurnId: input.traceTurnId } : {}),
        ...(input.responsePhase ? { responsePhase: input.responsePhase } : {}),
        ...(canonicalMessageId ? { canonicalMessageId } : {}),
        ...(input.automatic ? { automatic: structuredClone(input.automatic) } : {}),
        ...(input.automaticTerminalResponseId
          ? { automaticTerminalResponseId: input.automaticTerminalResponseId }
          : {}),
      },
      content: {
        type: "text",
        text: input.text,
        ...(input.format ? { format: input.format } : {}),
      },
      idempotencyKey,
      ...(input.retainReceipt ? { retainReceipt: true as const } : {}),
      target: input.target,
      ...(input.metadata ? { metadata: input.metadata } : {}),
    },
  };
}

export function buildChannelChatActionJob(input: {
  sessionName: string;
  target: MessageTarget;
  content: ChannelChatActionContent;
  requestId?: string;
  now?: number;
}): ChannelOutboundJob {
  const sessionName = input.sessionName.trim();
  if (!sessionName) throw new Error("sessionName is required");
  const now = input.now ?? Date.now();
  const requestId = input.requestId?.trim() || `chat-action:${randomUUID()}`;
  const channelId = input.target.channel.trim().toLowerCase() || "unknown";
  const actionTarget = "providerMessageId" in input.content ? input.content.providerMessageId : input.content.actionId;
  const idempotencyKey = [
    requestId,
    channelId,
    input.target.accountId,
    input.target.chatId,
    input.content.actionId,
    actionTarget,
  ].join(":");

  return {
    jobId: requestId,
    status: "queued",
    attemptCount: 0,
    createdAt: now,
    updatedAt: now,
    request: {
      requestId,
      channelId,
      ...(input.target.instanceId ? { instanceId: input.target.instanceId } : {}),
      accountId: input.target.accountId,
      targetChatId: input.target.chatId,
      ...(input.target.threadId ? { targetThreadId: input.target.threadId } : {}),
      origin: {
        sessionName,
        emitId: requestId,
        responsePhase: "chat_action",
      },
      content: input.content,
      idempotencyKey,
      target: input.target,
    },
  };
}

/**
 * A media delivery job. `media` is what `stageOutboundMedia` returned plus the caption and kind: the job names a file in
 * the outbound media area, never a path of the agent's, so the consumer can verify what it sends. The idempotency key
 * is stable per request (a retry of the same request is one message; sending the same file twice on purpose is two
 * requests).
 */
export function buildChannelMediaOutboundJob(input: {
  sessionName: string;
  target: MessageTarget;
  media: ChannelMediaDescriptor;
  requestId?: string;
  idempotencyKey?: string;
  emitId?: string;
  responsePhase?: string;
  canonicalMessageId?: string;
  now?: number;
}): ChannelOutboundJob {
  const sessionName = input.sessionName.trim();
  if (!sessionName) throw new Error("sessionName is required");
  const now = input.now ?? Date.now();
  const requestId = input.requestId?.trim() || `media:${randomUUID()}`;
  const channelId = input.target.channel.trim().toLowerCase() || "unknown";
  const idempotencyKey =
    input.idempotencyKey?.trim() ||
    [requestId, channelId, input.target.accountId, input.target.chatId, "media"].join(":");
  const canonicalMessageId = input.canonicalMessageId?.trim();

  return {
    jobId: requestId,
    status: "queued",
    attemptCount: 0,
    createdAt: now,
    updatedAt: now,
    request: {
      requestId,
      channelId,
      ...(input.target.instanceId ? { instanceId: input.target.instanceId } : {}),
      accountId: input.target.accountId,
      targetChatId: input.target.chatId,
      ...(input.target.threadId ? { targetThreadId: input.target.threadId } : {}),
      origin: {
        sessionName,
        emitId: input.emitId?.trim() || requestId,
        responsePhase: input.responsePhase ?? "media",
        ...(canonicalMessageId ? { canonicalMessageId } : {}),
      },
      content: { type: "media", media: { ...input.media } },
      idempotencyKey,
      target: input.target,
    },
  };
}

export function subjectForChannel(channelId: string): string {
  return `ravi.channel.outbound.${toNatsToken(channelId)}`;
}

function toNatsToken(value: string): string {
  const token = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return token || "unknown";
}

function isPublishAckTimeout(error: unknown): boolean {
  const value = error as { code?: unknown; message?: unknown; name?: unknown } | undefined;
  const code = typeof value?.code === "string" ? value.code.toUpperCase() : "";
  const name = typeof value?.name === "string" ? value.name.toUpperCase() : "";
  const message = typeof value?.message === "string" ? value.message.toUpperCase() : String(error).toUpperCase();
  return code === "TIMEOUT" || name === "TIMEOUT" || message === "TIMEOUT" || message.includes("TIMEOUT");
}

function isSlackChannel(channelId: string): boolean {
  return channelId.trim().toLowerCase() === "slack";
}

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function ensureStreamExistsAfterRace(jsm: JetStreamManager, originalError: unknown): Promise<void> {
  try {
    await jsm.streams.info(CHANNEL_OUTBOUND_STREAM);
    log.debug("CHANNEL_OUTBOUND stream created concurrently");
  } catch {
    throw originalError;
  }
}

async function ensureConsumerExistsAfterRace(jsm: JetStreamManager, originalError: unknown): Promise<void> {
  try {
    await jsm.consumers.info(CHANNEL_OUTBOUND_STREAM, CHANNEL_OUTBOUND_CONSUMER);
    log.debug("CHANNEL_OUTBOUND consumer created concurrently", { consumerName: CHANNEL_OUTBOUND_CONSUMER });
  } catch {
    throw originalError;
  }
}

export function channelOutboundRequestFingerprint(job: ChannelOutboundJob): string {
  const canonicalRequest = JSON.stringify(job.request, (_key, value: unknown) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).sort(([left], [right]) =>
        left < right ? -1 : left > right ? 1 : 0,
      ),
    );
  });
  if (!canonicalRequest) throw new Error("Outbound request cannot be fingerprinted");
  return createHash("sha256").update(canonicalRequest).digest("hex");
}
