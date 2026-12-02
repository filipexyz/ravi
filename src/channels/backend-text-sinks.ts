import { dbGetChannelBackendRuntimeState } from "../router/router-db.js";
import type { ChannelAutomaticOutputOrigin, ChannelBackendPromptMetadata } from "../runtime/message-types.js";
import {
  PERSON_FAILURE_PREFIX,
  PERSON_FAILURE_SENTENCES,
  personFailureSentence,
} from "../runtime/person-failure-sentence.js";
import type { ChannelOutputEnvelope, ChannelSafeError } from "./backend.js";
import { createChannelBackendAutomaticOutputOrigin } from "./backend-output-origin.js";
import { NativeChannelDriverContractError, type NativeChannelDriverHost } from "./native/driver.js";
import {
  ChannelOutboundPublishHandoffError,
  channelOutboundPublishRequestFingerprint,
  type ChannelOutboundPublishResult,
} from "./outbound-publish-outbox.js";
import { buildChannelTextOutboundJob, type ChannelOutboundJob } from "./outbound-stream.js";
import {
  CHANNEL_OUTPUT_HANDOFF_CAPABILITY,
  CHANNEL_OUTPUT_HANDOFF_SCHEMA_VERSION,
  ChannelOutputEmissionContextSchema,
  ChannelOutputHandoffConfirmationSchema,
  ChannelOutputHandoffError,
  createChannelOutputHandoffIdentity,
} from "./output-handoff.js";

/** Where a backend turn's text goes, decoded by the driver from the accepted request's opaque conversation id. */
export interface ChannelBackendTextDestination {
  readonly chatId: string;
  readonly threadId?: string;
}

/**
 * What a native driver lends the shared backend text sinks. The sinks know no channel: the driver decodes the opaque
 * destination, renders the text, and names the account its outbound delivery serves.
 */
export interface ChannelBackendTextSinkOptions {
  /** The driver's provider: the sink scope (`channelKind`) and the outbound job's `channel`. */
  readonly provider: string;
  /** The `connectionId` the driver's ingress puts in `external`: the egress looks the sinks up by it. */
  readonly connectionId: string;
  /** The account the driver's outbound delivery `supports`, and its instance when it has one. */
  readonly accountId: string;
  readonly instanceId?: string;
  readonly decodeDestination: (conversationId: string) => ChannelBackendTextDestination;
  /** Final answer or safe error, as the channel shows it. */
  readonly renderOutput: (envelope: ChannelOutputEnvelope) => string;
  /** Commentary between tool calls; absent means the channel does not show commentary. */
  readonly renderCommentary?: (content: NonNullable<ChannelOutputEnvelope["content"]>) => string;
  readonly automaticOrigin?: (binding: ChannelBackendPromptMetadata["binding"]) => ChannelAutomaticOutputOrigin;
  readonly resolveCanonicalMessageId: (envelope: ChannelOutputEnvelope) => string | undefined;
  readonly publishOutbound: (job: ChannelOutboundJob) => Promise<ChannelOutboundPublishResult | undefined>;
  readonly onDeferred?: (result: Extract<ChannelOutboundPublishResult, { ok: false }>) => void;
  readonly now?: () => number;
}

/**
 * Registers the terminal-output sink and the runtime-event sink of a native channel connection, so a turn the channel
 * backend accepted can answer: the final text or safe error becomes a durable `CHANNEL_OUTBOUND` text job (the same
 * job, idempotency key and handoff confirmation every native driver uses), and commentary is published only when the
 * driver renders it. Other runtime events (status, turn completion) are accepted and dropped: a channel that does not
 * show them still must not fail their projection. Returns one idempotent unregister for both sinks.
 */
export function registerChannelBackendTextSinks(
  host: Pick<NativeChannelDriverHost, "registerOutputSink" | "registerRuntimeEventSink">,
  options: ChannelBackendTextSinkOptions,
): () => void {
  const automaticOrigin = options.automaticOrigin ?? createChannelBackendAutomaticOutputOrigin;
  const target = (destination: ChannelBackendTextDestination, canonicalChatId: string) => ({
    channel: options.provider,
    accountId: options.accountId,
    ...(options.instanceId !== undefined ? { instanceId: options.instanceId } : {}),
    chatId: destination.chatId,
    ...(destination.threadId ? { threadId: destination.threadId } : {}),
    canonicalChatId,
  });
  const publishOutboundObserved = async (
    job: ChannelOutboundJob,
  ): Promise<ChannelOutboundPublishResult | undefined> => {
    const result = await options.publishOutbound(job);
    if (!result) return undefined;
    if (!result.ok) options.onDeferred?.(result);
    return result;
  };
  const scope = { channelKind: options.provider, connectionId: options.connectionId };
  const unregisterOutputSink = host.registerOutputSink(scope, {
    handoffCapability: CHANNEL_OUTPUT_HANDOFF_CAPABILITY,
    /**
     * Publishes final text or a safe error with binding-derived automatic provenance and a stable output-id key.
     * Assistant output requires a canonical message id or fails before publication. Resolution is a publication
     * handoff, not a provider delivery receipt. The concrete request is fingerprinted once and any restriction is
     * checked before save. Only a validated outbox result supplies durable confirmation; an override returning void
     * remains unclassified.
     */
    async emit(envelope, emissionContext) {
      const identity = createChannelOutputHandoffIdentity(envelope);
      const restriction =
        emissionContext === undefined ? undefined : ChannelOutputEmissionContextSchema.parse(emissionContext);
      const destination = options.decodeDestination(envelope.target.conversationId);
      const canonicalMessageId =
        envelope.kind === "assistant_message" ? options.resolveCanonicalMessageId(envelope) : undefined;
      if (envelope.kind === "assistant_message" && !canonicalMessageId) {
        throw new NativeChannelDriverContractError("runtime_surface_mismatch");
      }
      const job = buildChannelTextOutboundJob({
        requestId: `channel-output:${envelope.outputId}`,
        sessionName: envelope.binding.sessionId,
        emitId: envelope.outputId,
        idempotencyKey: envelope.outputId,
        target: target(destination, envelope.binding.chatId),
        text: options.renderOutput(envelope),
        format: "markdown",
        responsePhase: envelope.kind === "assistant_message" ? "final_answer" : "safe_error",
        traceTurnId: envelope.traceTurnId,
        automatic: automaticOrigin(envelope.binding),
        ...(canonicalMessageId ? { canonicalMessageId } : {}),
        ...(options.now ? { now: options.now() } : {}),
      });
      const requestFingerprint = channelOutboundPublishRequestFingerprint(job);
      const prepared = {
        capability: CHANNEL_OUTPUT_HANDOFF_CAPABILITY,
        schemaVersion: CHANNEL_OUTPUT_HANDOFF_SCHEMA_VERSION,
        identity,
        idempotencyKey: job.request.idempotencyKey,
        requestFingerprint,
      };
      if (
        restriction?.expectedRequestFingerprint !== undefined &&
        restriction.expectedRequestFingerprint !== requestFingerprint
      ) {
        throw new ChannelOutputHandoffError({
          ...prepared,
          disposition: "conflict",
          operationFinished: true,
          code: "REQUEST_FINGERPRINT_CONFLICT",
        });
      }
      let result: ChannelOutboundPublishResult | undefined;
      try {
        result = await publishOutboundObserved(job);
      } catch (error) {
        if (
          error instanceof ChannelOutboundPublishHandoffError &&
          error.evidence.idempotencyKey === prepared.idempotencyKey &&
          error.evidence.requestFingerprint === requestFingerprint
        ) {
          // Only the outbox knows whether its synchronous save finished
          // with verified absence. Generic exceptions cannot assert that.
          throw new ChannelOutputHandoffError({
            ...prepared,
            ...error.evidence,
          });
        }
        throw error;
      }
      if (result === undefined) return;
      const record = result.record;
      const validDisposition =
        result.disposition === "published"
          ? result.ok === true && record.status === "published"
          : result.disposition === "suppressed"
            ? result.ok === true && record.status === "suppressed"
            : result.disposition === "deferred" && result.ok === false && record.status === "pending";
      if (
        !validDisposition ||
        record.idempotencyKey !== prepared.idempotencyKey ||
        record.requestFingerprint !== requestFingerprint ||
        record.sessionName !== job.request.origin.sessionName ||
        record.channelId !== job.request.channelId ||
        (record.status !== "suppressed" && channelOutboundPublishRequestFingerprint(record.job) !== requestFingerprint)
      ) {
        throw new ChannelOutputHandoffError({
          ...prepared,
          disposition: "unknown",
          operationFinished: true,
          code: "INVALID_CONFIRMATION",
        });
      }
      return ChannelOutputHandoffConfirmationSchema.parse({
        ...prepared,
        durableSaveConfirmed: true,
        disposition: record.supersededBy ? "suppressed" : result.disposition,
      });
    },
  });
  const unregisterRuntimeEventSink = host.registerRuntimeEventSink(scope, {
    /**
     * Projects commentary only, when the driver renders it, using the event id for publication identity and the
     * binding for automatic-output policy. Commentary requires an external target; other runtime events are ignored.
     * Publication completion does not establish provider delivery.
     */
    async emit(event, externalTarget) {
      if (!options.renderCommentary) return;
      if (event.kind !== "turn.assistant_message" || event.payload.phase !== "commentary") return;
      if (!externalTarget) {
        throw new NativeChannelDriverContractError("runtime_surface_mismatch");
      }
      const destination = options.decodeDestination(externalTarget.conversationId);
      await publishOutboundObserved(
        buildChannelTextOutboundJob({
          requestId: `channel-runtime:${event.eventId}`,
          sessionName: event.correlation.binding.sessionId,
          emitId: event.eventId,
          idempotencyKey: event.eventId,
          target: target(destination, event.correlation.binding.chatId),
          text: options.renderCommentary(event.payload.content),
          format: "markdown",
          responsePhase: "commentary",
          traceTurnId: event.correlation.traceTurnId,
          automatic: automaticOrigin(event.correlation.binding),
          ...(options.now ? { now: options.now() } : {}),
        }),
      );
    },
  });
  let disposed = false;
  return () => {
    if (disposed) return;
    disposed = true;
    unregisterRuntimeEventSink();
    unregisterOutputSink();
  };
}

/** A final answer as text, or the safe error a failed turn shows the person. */
export function renderChannelBackendOutput(envelope: ChannelOutputEnvelope): string {
  if (envelope.kind === "safe_error") return renderChannelBackendSafeError(envelope.error);
  return renderChannelBackendContent(envelope.content ?? []);
}

// What a person reads when a channel-backend turn fails: Portuguese, a friendly reason and, when
// the core knows it, when the service comes back (decision dec_51454dff79b149eda3ea514ba4483c12).
// The sentences live in the core; this renderer only picks one from the safe error's class.
const SAFE_ERROR_SENTENCES: Partial<Record<ChannelSafeError["code"], string>> = {
  OVERLOADED: PERSON_FAILURE_SENTENCES.providerUnavailable,
  PERMISSION_DENIED: PERSON_FAILURE_SENTENCES.permissionDenied,
  LOCAL_PERMISSION_DENIED: PERSON_FAILURE_SENTENCES.permissionDenied,
  NOT_FOUND: PERSON_FAILURE_SENTENCES.notFound,
  INVALID_REQUEST: PERSON_FAILURE_SENTENCES.invalidRequest,
};

/** The person-facing text of a safe error: no provider detail, only the reason and what to do next. */
export function renderChannelBackendSafeError(error: ChannelSafeError | undefined, now = Date.now()): string {
  return `${PERSON_FAILURE_PREFIX}${channelBackendSafeErrorSentence(error, now)}`;
}

function channelBackendSafeErrorSentence(error: ChannelSafeError | undefined, now: number): string {
  if (error?.code === "OVERLOADED" && error.category === "capacity" && !error.retryable) {
    return PERSON_FAILURE_SENTENCES.capacityUnsafe;
  }
  if (error?.reason) {
    return personFailureSentence(
      { reason: error.reason, ...(error.retryAt !== undefined ? { retryAt: error.retryAt } : {}) },
      now,
    );
  }
  if (error?.code === "RATE_LIMITED") {
    return personFailureSentence(
      { reason: "rate_limited", ...(error.retryAfterMs !== undefined ? { retryAt: now + error.retryAfterMs } : {}) },
      now,
    );
  }
  if (error?.code === "UNAVAILABLE") {
    return error.retryable ? PERSON_FAILURE_SENTENCES.providerUnavailable : PERSON_FAILURE_SENTENCES.accountProblem;
  }
  const sentence = error ? SAFE_ERROR_SENTENCES[error.code] : undefined;
  if (sentence) return sentence;
  return error?.retryable === false ? PERSON_FAILURE_SENTENCES.internalFinal : PERSON_FAILURE_SENTENCES.internal;
}

/** Text blocks as written; an artifact block becomes a named placeholder (its file travels as media, not as text). */
export function renderChannelBackendContent(content: NonNullable<ChannelOutputEnvelope["content"]>): string {
  return content
    .map((block) =>
      block.type === "text"
        ? block.text
        : block.name
          ? `[Attachment: ${block.name}]`
          : `[Attachment: ${block.artifactId}]`,
    )
    .join("\n");
}

/** The assistant row the runtime materialized for this turn: a final answer is published only with it. */
export function resolveChannelBackendCanonicalMessageId(envelope: ChannelOutputEnvelope): string | undefined {
  return dbGetChannelBackendRuntimeState(envelope.binding.turnId)?.assistantMessageId;
}
