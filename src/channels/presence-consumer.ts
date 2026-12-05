import { SessionResponseQueue } from "../gateway-response-order.js";
import { StringCodec, type Subscription } from "nats";
import { getNats } from "../nats.js";
import type { MessageTarget } from "../runtime/message-types.js";
import { logger } from "../utils/logger.js";
import type { NativePresenceDelivery } from "./native/types.js";

const log = logger.child("channels:presence-consumer");
const sc = StringCodec();

export const CHANNEL_PRESENCE_SUBJECT_FILTER = "ravi.channel.presence.*";
export const CHANNEL_PRESENCE_QUEUE_GROUP = "ravi-channel-presence";

export interface ChannelPresenceRequest {
  channelId: string;
  sessionName: string;
  target: MessageTarget;
  active: boolean;
  reason?: string;
  timestamp: number;
}

export interface ChannelPresenceState {
  activeTargetsBySession: Map<string, MessageTarget>;
  recentTargetsBySession?: Map<string, Map<string, MessageTarget>>;
  /** Indicators whose clear the platform refused or failed: retried on the session's next requests. */
  pendingClearsBySession?: Map<string, Map<string, PendingPresenceClear>>;
}

interface PendingPresenceClear {
  target: MessageTarget;
  attempts: number;
}

/** A clear that keeps failing stops being retried after this many attempts (the platform TTL ends it). */
const MAX_PENDING_CLEAR_ATTEMPTS = 5;

export interface ChannelPresenceConsumerOptions {
  deliveries: NativePresenceDelivery[];
  isRunning?: () => boolean;
  presenceState?: ChannelPresenceState;
}

export class ChannelPresenceConsumer {
  private readonly presenceQueue = new SessionResponseQueue();
  private readonly deliveriesInFlight = new Set<Promise<void>>();
  private running = false;
  private loopPromise: Promise<void> | null = null;
  private subscription: Subscription | null = null;
  private readonly presenceState: ChannelPresenceState;

  constructor(private readonly options: ChannelPresenceConsumerOptions) {
    this.presenceState = normalizePresenceState(options.presenceState);
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.subscription = getNats().subscribe(CHANNEL_PRESENCE_SUBJECT_FILTER, {
      queue: CHANNEL_PRESENCE_QUEUE_GROUP,
    });
    this.loopPromise = this.runLoop(this.subscription);
  }

  async stop(): Promise<void> {
    this.running = false;
    this.subscription?.unsubscribe();
    await this.loopPromise?.catch((error) => {
      log.debug("Channel presence consumer stopped after loop error", { error });
    });
    await Promise.allSettled(this.deliveriesInFlight);
    this.subscription = null;
    this.loopPromise = null;
  }

  isConsuming(): boolean {
    return this.running;
  }

  private shouldContinue(): boolean {
    return this.running && (this.options.isRunning?.() ?? true);
  }

  private async runLoop(subscription: Subscription): Promise<void> {
    for await (const msg of subscription) {
      if (!this.shouldContinue()) break;

      let request: ChannelPresenceRequest;
      try {
        request = JSON.parse(sc.decode(msg.data)) as ChannelPresenceRequest;
      } catch (error) {
        log.warn("Failed to parse channel presence request", { subject: msg.subject, error });
        continue;
      }

      // A slow Slack API request must not hold presence for unrelated sessions.
      const delivery = this.presenceQueue
        .run(request.sessionName, () =>
          processChannelPresenceRequest(request, {
            ...this.options,
            presenceState: this.presenceState,
          }),
        )
        .catch((error) => log.warn("Native presence delivery failed", { sessionName: request.sessionName, error }));
      this.deliveriesInFlight.add(delivery);
      void delivery.finally(() => this.deliveriesInFlight.delete(delivery));
    }
  }
}

export async function processChannelPresenceRequest(
  request: ChannelPresenceRequest,
  options: ChannelPresenceConsumerOptions,
): Promise<void> {
  const state = options.presenceState;
  const currentTarget = state?.activeTargetsBySession.get(request.sessionName);
  await retryPendingClears(request, options);
  const adapter = options.deliveries.find((candidate) => candidate.supports(request.target));
  if (!adapter) {
    log.debug("No native presence adapter registered for channel", {
      channelId: request.channelId,
      sessionName: request.sessionName,
    });
    // The session moved to a target no adapter serves (another installation that failed to start, a
    // channel without presence). The indicator it left on is still cleared by its own adapter: a missing
    // adapter for the new target must never keep the old one lit.
    // A clear the platform refuses stays pending and is retried on the next request, so a transient API
    // error never leaves the old indicator lit for good.
    if (state && currentTarget && !presenceTargetsMatch(currentTarget, request.target)) {
      await clearShownTarget(
        options,
        request.sessionName,
        currentTarget,
        appendPresenceReason(request.reason, "current-anchor"),
      );
      state.activeTargetsBySession.delete(request.sessionName);
    }
    return;
  }

  // An active request the channel cannot show (no message or thread to anchor it to), on the same chat as
  // the indicator already shown, must not replace it: clearing the shown anchor and then skipping the new
  // one leaves the person with no indicator while the turn runs (05/12 12:35Z, a clone's anchorless renew
  // wiped the status under the owner's message for 2 min 25 s). It changes nothing; the stop still clears
  // it. On another chat, the session moved: the shown indicator is cleared as before.
  if (
    request.active &&
    currentTarget &&
    samePresenceSurface(currentTarget, request.target) &&
    adapter.canShow &&
    !adapter.canShow(request.target)
  ) {
    log.debug("Skipping active presence the channel cannot show; the shown indicator stays", {
      channelId: request.channelId,
      sessionName: request.sessionName,
      reason: request.reason,
    });
    return;
  }

  try {
    const cleanupTargets: MessageTarget[] = [];

    if (request.active && currentTarget && !presenceTargetsMatch(currentTarget, request.target)) {
      cleanupTargets.push(currentTarget);
    }

    if (request.active) {
      for (const recentTarget of recentPresenceTargets(state, request.sessionName)) {
        if (!presenceTargetsMatch(recentTarget, request.target)) cleanupTargets.push(recentTarget);
      }
      const previousAnchorTarget = sourceFallbackAnchorTarget(request.target);
      if (previousAnchorTarget) {
        cleanupTargets.push(previousAnchorTarget);
      }
    }

    // Each clear goes to the adapter that serves the target being cleared (the one that lit it), not to the
    // adapter of the new request: a session that moves to another channel or Slack installation must still
    // turn off the indicator it left on the first one.
    for (const target of uniquePresenceTargets(cleanupTargets)) {
      await clearShownTarget(
        options,
        request.sessionName,
        target,
        appendPresenceReason(request.reason, "replace-anchor"),
      );
    }

    if (!request.active && currentTarget && !presenceTargetsMatch(currentTarget, request.target)) {
      await clearShownTarget(
        options,
        request.sessionName,
        currentTarget,
        appendPresenceReason(request.reason, "current-anchor"),
      );
    }

    const result = await adapter.sendPresence({
      sessionName: request.sessionName,
      target: request.target,
      active: request.active,
      reason: request.reason,
    });
    if (state) {
      if (request.active && result.status === "active") {
        state.activeTargetsBySession.set(request.sessionName, request.target);
        rememberPresenceTarget(state, request.sessionName, request.target);
      } else if (!request.active) {
        state.activeTargetsBySession.delete(request.sessionName);
      }
    }
  } catch (error) {
    log.debug("Native channel presence update failed", {
      channelId: request.channelId,
      sessionName: request.sessionName,
      active: request.active,
      error,
    });
  }
}

function adapterFor(
  options: ChannelPresenceConsumerOptions,
  target: MessageTarget,
): NativePresenceDelivery | undefined {
  return options.deliveries.find((candidate) => candidate.supports(target));
}

function samePresenceSurface(left: MessageTarget, right: MessageTarget): boolean {
  return (
    left.channel.toLowerCase() === right.channel.toLowerCase() &&
    (left.accountId ?? left.instanceId) === (right.accountId ?? right.instanceId) &&
    left.chatId === right.chatId
  );
}

/** Clears a target on its own adapter; a failed clear is kept to be retried, a done one is forgotten. */
async function clearShownTarget(
  options: ChannelPresenceConsumerOptions,
  sessionName: string,
  target: MessageTarget,
  reason: string,
): Promise<void> {
  const done = await sendPresenceUpdate(adapterFor(options, target), { sessionName, target, active: false, reason });
  const pending = pendingClears(options.presenceState, sessionName);
  if (!pending) return;
  const key = presenceTargetKey(target);
  if (done) {
    pending.delete(key);
    return;
  }
  const attempts = (pending.get(key)?.attempts ?? 0) + 1;
  if (attempts >= MAX_PENDING_CLEAR_ATTEMPTS) {
    log.warn("Giving up on a presence clear the platform keeps refusing", { sessionName, attempts });
    pending.delete(key);
    return;
  }
  pending.set(key, { target, attempts });
}

async function retryPendingClears(
  request: ChannelPresenceRequest,
  options: ChannelPresenceConsumerOptions,
): Promise<void> {
  const pending = pendingClears(options.presenceState, request.sessionName);
  if (!pending || pending.size === 0) return;
  for (const [key, entry] of Array.from(pending.entries())) {
    if (request.active && presenceTargetsMatch(entry.target, request.target)) {
      // Lit again by this request: nothing to clear.
      pending.delete(key);
      continue;
    }
    await clearShownTarget(
      options,
      request.sessionName,
      entry.target,
      appendPresenceReason(request.reason, "retry-clear"),
    );
  }
}

function pendingClears(
  state: ChannelPresenceState | undefined,
  sessionName: string,
): Map<string, PendingPresenceClear> | undefined {
  if (!state) return undefined;
  state.pendingClearsBySession ??= new Map();
  let pending = state.pendingClearsBySession.get(sessionName);
  if (!pending) {
    pending = new Map();
    state.pendingClearsBySession.set(sessionName, pending);
  }
  return pending;
}

/** True when the clear is done or cannot ever be done here (no adapter); false when the platform failed. */
async function sendPresenceUpdate(
  adapter: NativePresenceDelivery | undefined,
  request: Parameters<NativePresenceDelivery["sendPresence"]>[0],
): Promise<boolean> {
  if (!adapter) {
    log.debug("No native presence adapter serves the target to clear", {
      sessionName: request.sessionName,
      channel: request.target.channel,
    });
    return true;
  }
  try {
    await adapter.sendPresence(request);
    return true;
  } catch (error) {
    log.debug("Native channel presence cleanup failed", {
      channelId: adapter.channelId,
      sessionName: request.sessionName,
      active: request.active,
      error,
    });
    return false;
  }
}

function appendPresenceReason(reason: string | undefined, suffix: string): string {
  return reason ? `${reason}:${suffix}` : suffix;
}

function normalizePresenceState(state: ChannelPresenceState | undefined): ChannelPresenceState {
  return {
    activeTargetsBySession: state?.activeTargetsBySession ?? new Map(),
    recentTargetsBySession: state?.recentTargetsBySession ?? new Map(),
    pendingClearsBySession: state?.pendingClearsBySession ?? new Map(),
  };
}

function recentPresenceTargets(state: ChannelPresenceState | undefined, sessionName: string): MessageTarget[] {
  return Array.from(state?.recentTargetsBySession?.get(sessionName)?.values() ?? []);
}

function uniquePresenceTargets(targets: MessageTarget[]): MessageTarget[] {
  const uniqueTargets = new Map<string, MessageTarget>();
  for (const target of targets) {
    uniqueTargets.set(presenceTargetKey(target), target);
  }
  return Array.from(uniqueTargets.values());
}

function rememberPresenceTarget(state: ChannelPresenceState, sessionName: string, target: MessageTarget): void {
  state.recentTargetsBySession ??= new Map();
  const targets = state.recentTargetsBySession.get(sessionName) ?? new Map<string, MessageTarget>();
  targets.set(presenceTargetKey(target), target);
  while (targets.size > 8) {
    const firstKey = targets.keys().next().value;
    if (!firstKey) break;
    targets.delete(firstKey);
  }
  state.recentTargetsBySession.set(sessionName, targets);
}

function sourceFallbackAnchorTarget(target: MessageTarget): MessageTarget | null {
  if (!target.statusAnchorMessageId || !target.sourceMessageId) return null;
  if (target.statusAnchorMessageId === target.sourceMessageId) return null;
  const {
    statusAnchorMessageId: _statusAnchorMessageId,
    statusAnchorKind: _statusAnchorKind,
    ...sourceTarget
  } = target;
  return sourceTarget;
}

function presenceTargetsMatch(left: MessageTarget, right: MessageTarget): boolean {
  return presenceTargetKey(left) === presenceTargetKey(right);
}

function presenceTargetKey(target: MessageTarget): string {
  return [
    target.channel.toLowerCase(),
    target.instanceId ?? target.accountId,
    target.chatId,
    target.threadId ?? "",
    target.statusAnchorMessageId ?? target.sourceMessageId ?? "",
  ].join("\u0000");
}

export function subjectForChannelPresence(channelId: string): string {
  return `ravi.channel.presence.${toNatsToken(channelId)}`;
}

function toNatsToken(value: string): string {
  const token = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return token || "unknown";
}
