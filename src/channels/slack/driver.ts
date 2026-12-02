import type { ChannelConfig } from "../../router/router-db.js";
import { logger } from "../../utils/logger.js";
import type { ChannelOutputEnvelope, ChannelSafeError } from "../backend.js";
import {
  registerChannelBackendTextSinks,
  resolveChannelBackendCanonicalMessageId,
  renderChannelBackendContent,
  renderChannelBackendSafeError,
} from "../backend-text-sinks.js";
import { publishChannelOutboundJobDurably, type ChannelOutboundPublishResult } from "../outbound-publish-outbox.js";
import type { ChannelOutboundJob } from "../outbound-stream.js";
import {
  NATIVE_CHANNEL_DRIVER_PROTOCOL,
  NATIVE_CHANNEL_DRIVER_SCHEMA_VERSION,
  NativeChannelDriverContractError,
  NativeChannelDriverDescriptorSchema,
  NativeChannelRuntimeDescriptorSchema,
  type NativeChannelDriver,
  type NativeChannelRuntimeHealth,
} from "../native/driver.js";
import {
  createSlackNativeRuntimeFromEnv,
  decodeSlackBackendConversationId,
  type SlackNativeRuntime,
  type SlackSocketModeStatus,
} from "./socket-mode.js";
import { createChannelBackendAutomaticOutputOrigin } from "./automatic-output-origin.js";

export interface SlackNativeChannelDriverOptions {
  readonly createRuntime?: (
    env: NodeJS.ProcessEnv,
    options: { channel: ChannelConfig },
  ) => Promise<SlackNativeRuntime | null>;
  readonly publishOutbound?: (job: ChannelOutboundJob) => Promise<ChannelOutboundPublishResult | undefined>;
  readonly resolveCanonicalMessageId?: (envelope: ChannelOutputEnvelope) => string | undefined;
  readonly now?: () => number;
}

const log = logger.child("channels:slack:driver");

/**
 * Builds the Slack driver contract without starting a connection. Runtime
 * creation resolves credentials and installs host sinks; outbound jobs use
 * the durable publisher unless the caller supplies a replacement.
 */
export function createSlackNativeChannelDriver(
  env: NodeJS.ProcessEnv = process.env,
  options: SlackNativeChannelDriverOptions = {},
): NativeChannelDriver {
  const descriptor = NativeChannelDriverDescriptorSchema.parse({
    protocol: NATIVE_CHANNEL_DRIVER_PROTOCOL,
    schemaVersion: NATIVE_CHANNEL_DRIVER_SCHEMA_VERSION,
    driverId: "ravi.slack",
    provider: "slack",
    capabilities: ["inbound", "text_delivery", "chat_actions", "presence"],
  });

  return {
    descriptor,
    /**
     * Resolves a native runtime for the configured channel and registers its
     * terminal-output and commentary sinks. A missing runtime is a credentials
     * contract error. The returned start/stop methods own the socket lifecycle;
     * stop unregisters both sinks before awaiting socket shutdown.
     */
    async createRuntime(context) {
      const channel: ChannelConfig = {
        name: context.channel.name,
        provider: context.channel.provider,
        ...(context.channel.credentialConnection ? { credentialConnection: context.channel.credentialConnection } : {}),
        ...(context.channel.defaults ? { defaults: { ...context.channel.defaults } } : {}),
        createdAt: 0,
        updatedAt: 0,
      };
      const native = await (options.createRuntime ?? createSlackNativeRuntimeFromEnv)(env, { channel });
      if (!native) {
        throw new NativeChannelDriverContractError("missing_credentials");
      }
      const runtimeDescriptor = NativeChannelRuntimeDescriptorSchema.parse({
        protocol: NATIVE_CHANNEL_DRIVER_PROTOCOL,
        schemaVersion: NATIVE_CHANNEL_DRIVER_SCHEMA_VERSION,
        driverId: descriptor.driverId,
        provider: descriptor.provider,
        runtimeId: channel.name,
        channelInstanceId: channel.name,
        capabilities: [...descriptor.capabilities],
      });
      const disposeBackendSinks = registerChannelBackendTextSinks(context.host, {
        provider: descriptor.provider,
        connectionId: native.accountId,
        accountId: native.accountId,
        ...(native.instanceId !== undefined ? { instanceId: native.instanceId } : {}),
        decodeDestination: (conversationId) => {
          const target = decodeSlackBackendConversationId(conversationId);
          return { chatId: target.channelId, ...(target.threadTs ? { threadId: target.threadTs } : {}) };
        },
        renderOutput: renderSlackBackendOutput,
        renderCommentary: renderSlackContent,
        automaticOrigin: createChannelBackendAutomaticOutputOrigin,
        resolveCanonicalMessageId: options.resolveCanonicalMessageId ?? resolveChannelBackendCanonicalMessageId,
        publishOutbound:
          options.publishOutbound ?? ((job: ChannelOutboundJob) => publishChannelOutboundJobDurably(job)),
        onDeferred: (result) =>
          log.warn("Slack outbound publish deferred; durable retry remains pending", {
            jobId: result.record.jobId,
            attemptCount: result.record.attemptCount,
            nextAttemptAt: result.nextAttemptAt,
            error: result.error,
          }),
        ...(options.now ? { now: options.now } : {}),
      });
      return {
        descriptor: runtimeDescriptor,
        delivery: native.delivery,
        actions: native.actions,
        presence: native.presence,
        start: () => native.socketMode.start(),
        async stop() {
          disposeBackendSinks();
          await native.socketMode.stop();
        },
        health: () => slackNativeRuntimeHealth(native.socketMode.status()),
      };
    },
  };
}

export function renderSlackBackendOutput(envelope: ChannelOutputEnvelope): string {
  if (envelope.kind === "safe_error") {
    return renderSlackSafeError(envelope.error);
  }
  return renderSlackContent(envelope.content ?? []);
}

export function renderSlackSafeError(error: ChannelSafeError | undefined): string {
  return renderChannelBackendSafeError(error);
}

/** The reply as Markdown; Slack delivery renders it as Block Kit. */
export function renderSlackContent(content: NonNullable<ChannelOutputEnvelope["content"]>): string {
  return renderChannelBackendContent(content);
}

export function slackNativeRuntimeHealth(status: SlackSocketModeStatus): NativeChannelRuntimeHealth {
  return {
    status:
      status.state === "stopped"
        ? "disconnected"
        : status.state === "connecting"
          ? "starting"
          : status.state === "reconnecting"
            ? "reconnecting"
            : "connected",
    ...(status.reason ? { reason: status.reason } : {}),
    ...(status.connectedAt !== undefined ? { connectedAt: status.connectedAt } : {}),
    ...(status.lastPongAt !== undefined ? { lastPongAt: status.lastPongAt } : {}),
    reconnectCount: status.reconnectCount,
  };
}
