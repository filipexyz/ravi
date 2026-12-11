import type {
  SlackEventPayload,
  SlackRootReplyMode,
  SlackRoutingPolicy,
  SlackSocketEnvelope,
  SlackSubscriptionScope,
  SlackThreadContext,
  SlackThreadReplyMode,
} from "./types.js";

/** Slack user mention as delivered in message text: `<@U…>` or the legacy `<@U…|name>`. */
export const SLACK_USER_MENTION_RE = /<@([UW][A-Z0-9]+)(?:\|([^>]*))?>/g;

export const DEFAULT_SLACK_ROUTING_POLICY: SlackRoutingPolicy = {
  subscriptionScope: "thread",
  threadReplyMode: "same_thread",
  rootReplyMode: "channel_root",
};

export interface SlackMessageEventIgnoreOptions {
  readonly selfBotId?: string;
  readonly selfUserId?: string;
}

/**
 * Returns a complete policy without mutating input. Each absent or unrecognized
 * field independently falls back to the built-in policy, preserving valid peers.
 */
export function normalizeSlackRoutingPolicy(input: Partial<SlackRoutingPolicy> = {}): SlackRoutingPolicy {
  return {
    subscriptionScope: isSlackSubscriptionScope(input.subscriptionScope)
      ? input.subscriptionScope
      : DEFAULT_SLACK_ROUTING_POLICY.subscriptionScope,
    threadReplyMode: isSlackThreadReplyMode(input.threadReplyMode)
      ? input.threadReplyMode
      : DEFAULT_SLACK_ROUTING_POLICY.threadReplyMode,
    rootReplyMode: isSlackRootReplyMode(input.rootReplyMode)
      ? input.rootReplyMode
      : DEFAULT_SLACK_ROUTING_POLICY.rootReplyMode,
  };
}

export function slackRoutingPolicyFromEnv(env: NodeJS.ProcessEnv = process.env): SlackRoutingPolicy {
  return normalizeSlackRoutingPolicy({
    subscriptionScope: env.RAVI_SLACK_SUBSCRIPTION_SCOPE as SlackSubscriptionScope | undefined,
    threadReplyMode: env.RAVI_SLACK_THREAD_REPLY_MODE as SlackThreadReplyMode | undefined,
    rootReplyMode: env.RAVI_SLACK_ROOT_REPLY_MODE as SlackRootReplyMode | undefined,
  });
}

/**
 * Resolves each field from valid channel defaults, then the environment, then
 * built-in defaults. Invalid channel values do not mask a valid environment value.
 */
export function slackRoutingPolicyFromChannelDefaults(
  defaults: Record<string, unknown> | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): SlackRoutingPolicy {
  const environmentPolicy = slackRoutingPolicyFromEnv(env);
  return normalizeSlackRoutingPolicy({
    subscriptionScope: isSlackSubscriptionScope(defaults?.subscriptionScope)
      ? defaults.subscriptionScope
      : environmentPolicy.subscriptionScope,
    threadReplyMode: isSlackThreadReplyMode(defaults?.threadReplyMode)
      ? defaults.threadReplyMode
      : environmentPolicy.threadReplyMode,
    rootReplyMode: isSlackRootReplyMode(defaults?.rootReplyMode)
      ? defaults.rootReplyMode
      : environmentPolicy.rootReplyMode,
  });
}

export function resolveSlackThreadContext(
  event: Pick<SlackEventPayload, "ts" | "thread_ts">,
  policy: SlackRoutingPolicy,
): SlackThreadContext {
  const ts = cleanSlackId(event.ts);
  const threadTs = cleanSlackId(event.thread_ts);
  const isThreadReply = Boolean(threadTs && ts && threadTs !== ts);

  if (isThreadReply) {
    const outboundThreadTs = policy.threadReplyMode === "channel_root" ? undefined : threadTs;
    return {
      inboundThreadTs: threadTs,
      routeThreadTs: policy.subscriptionScope === "chat" ? undefined : threadTs,
      ...(outboundThreadTs ? { outboundThreadTs } : {}),
    };
  }

  if (ts && policy.rootReplyMode === "new_thread") {
    return {
      routeThreadTs: policy.subscriptionScope === "chat" ? undefined : ts,
      outboundThreadTs: ts,
    };
  }

  return {};
}

/**
 * Marks an event that arrived without `channel_type`. The type is never guessed from the event: the adapter asks
 * Slack for the conversation, and holds the message when Slack does not answer (spec channels/owner-dm-guard).
 */
export const SLACK_CHANNEL_TYPE_UNKNOWN = "unknown";

/** The conversation types the adapter routes on without asking: a DM (`im`) and the three group kinds. */
const SLACK_RECOGNIZED_CHANNEL_TYPES: ReadonlySet<string> = new Set(["im", "mpim", "channel", "group"]);

export function slackPeerKindForChannelType(channelType: string | undefined): "dm" | "group" {
  return channelType === "im" ? "dm" : "group";
}

/**
 * True when the event named a conversation type the adapter knows. A type that is absent, empty, the sentinel or any
 * other string (`app_home`, a value Slack adds later) is not recognized: Slack is asked, or the message is held.
 */
export function slackChannelTypeIsRecognized(channelType: string | undefined): boolean {
  return channelType !== undefined && SLACK_RECOGNIZED_CHANNEL_TYPES.has(channelType);
}

/**
 * Rejects structurally unsupported events, unidentified senders and local-bot
 * echoes. Bot candidates require at least one known local identity for the
 * self check; eligible foreign bots need no mention or addressing prefix.
 * Installation proof and route/channel admission remain caller responsibilities.
 */
export function shouldIgnoreSlackMessageEvent(
  event: SlackEventPayload,
  options: SlackMessageEventIgnoreOptions = {},
): boolean {
  if (!isSlackMessageEventStructurallyEligible(event)) return true;

  const userId = cleanSlackId(event.user);
  const botId = cleanSlackId(event.bot_id);
  const isBotMessage = Boolean(botId || event.subtype === "bot_message");
  if (!isBotMessage) return !userId;

  if (!botId && !userId) return true;
  const selfBotId = cleanSlackId(options.selfBotId);
  const selfUserId = cleanSlackId(options.selfUserId);
  if (!selfBotId && !selfUserId) return true;
  if ((selfBotId && botId === selfBotId) || (selfUserId && userId === selfUserId)) return true;

  // Foreign bots follow the normal route/channel policy without an extra addressing gate.
  return false;
}

/** True when the text carries an explicit Slack mention of `userId` (`<@U…>` or `<@U…|label>`). */
export function slackTextMentionsUser(text: string, userId: string | undefined): boolean {
  const target = cleanSlackId(userId);
  if (!target || !text) return false;
  for (const match of text.matchAll(SLACK_USER_MENTION_RE)) {
    if (match[1] === target) return true;
  }
  return false;
}

export function isSlackMessageEventStructurallyEligible(event: SlackEventPayload): boolean {
  return (
    (event.type === "message" || event.type === "app_mention") &&
    event.hidden !== true &&
    Boolean(cleanSlackId(event.channel)) &&
    Boolean(cleanSlackId(event.ts)) &&
    isSupportedSlackMessageSubtype(event.subtype)
  );
}

export function slackSenderIdForEvent(event: SlackEventPayload): string | undefined {
  return cleanSlackId(event.user) ?? cleanSlackId(event.bot_id);
}

export function slackTsToMs(ts: string | undefined, fallback = Date.now()): number {
  const cleaned = cleanSlackId(ts);
  if (!cleaned) return fallback;
  const seconds = Number(cleaned);
  if (!Number.isFinite(seconds)) return fallback;
  return Math.trunc(seconds * 1000);
}

export function cleanSlackId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

export function envelopeEvent(envelope: SlackSocketEnvelope): SlackEventPayload | undefined {
  const payload = envelope.payload;
  if (!payload || typeof payload !== "object") return undefined;
  const maybeEvent = (payload as { event?: unknown }).event;
  return maybeEvent && typeof maybeEvent === "object" ? (maybeEvent as SlackEventPayload) : undefined;
}

function isSlackSubscriptionScope(value: unknown): value is SlackSubscriptionScope {
  return value === "chat" || value === "thread" || value === "chat_and_thread";
}

function isSlackThreadReplyMode(value: unknown): value is SlackThreadReplyMode {
  return value === "same_thread" || value === "channel_root" || value === "policy_default";
}

function isSlackRootReplyMode(value: unknown): value is SlackRootReplyMode {
  return value === "channel_root" || value === "new_thread" || value === "policy_default";
}

function isSupportedSlackMessageSubtype(value: string | undefined): boolean {
  return !value || value === "thread_broadcast" || value === "file_share" || value === "bot_message";
}
