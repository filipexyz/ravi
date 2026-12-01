import { realpathSync, statSync } from "node:fs";
import { sep } from "node:path";
import {
  transportEventRequiresAck,
  TRANSPORT_CHAT_ORDERED_OPS,
  transportSendMediaProblem,
  type TransportConnectionState,
  type TransportEventName,
} from "../protocol/transport.v1.js";
import { TransportEventHub } from "./events.js";
import {
  acceptEvent,
  WhatsAppTransportError,
  type DeleteMessageArgs,
  type DownloadMediaArgs,
  type DownloadMediaResult,
  type EditMessageArgs,
  type GroupAdminArgs,
  type GroupAdminResult,
  type GroupInfoResult,
  type MarkReadArgs,
  type PairArgs,
  type SendMediaArgs,
  type SendReactionArgs,
  type SendTextArgs,
  type SentResult,
  type SetTypingArgs,
  type TransportStatusResult,
  type WhatsAppAckOutcome,
  type WhatsAppEventHandler,
  type WhatsAppTransport,
  type WhatsAppTransportPhase,
  type WhatsAppTransportSnapshot,
} from "./port.js";

export interface FakeWhatsAppTransportOptions {
  readonly now?: () => number;
  /** Connection state right after `start()`. Default `connected`. */
  readonly initialConnection?: TransportConnectionState;
  /** Chat-ordered requests allowed in flight per chat before `rate_limited`, like the sidecar's per-chat queue. */
  readonly maxQueuePerChat?: number;
  /**
   * The media directory the sidecar is started with (`--media-dir`). With it the fake refuses a media path whose real
   * location is outside, like the real sidecar (`invalid_args`, "path is outside the media directory"); a missing or
   * non-regular file is refused too. Without it there is no confinement, which is what an empty `--media-dir` means.
   */
  readonly mediaDir?: string;
}

export interface FakeCall {
  readonly op: string;
  readonly args: unknown;
}

interface Gate {
  readonly promise: Promise<void>;
  release(): void;
}

function createGate(): Gate {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

const CHAT_ORDERED = new Set<string>(TRANSPORT_CHAT_ORDERED_OPS);

/**
 * The sidecar's `checkMediaSource` (`sidecars/whatsapp/media.go`): a media path must be a regular file whose real
 * location (symlinks resolved) lies inside the media directory. The messages are the sidecar's own.
 */
function mediaSourceProblem(mediaDir: string, path: string): string | undefined {
  let info: ReturnType<typeof statSync>;
  try {
    info = statSync(path);
  } catch {
    // no-cause: the fake reports what the sidecar reports for an unreadable path.
    return "the media file cannot be read";
  }
  if (!info.isFile()) return "path is not a regular file";
  let root: string;
  let real: string;
  try {
    root = realpathSync(mediaDir);
    real = realpathSync(path);
  } catch {
    // no-cause: an unresolvable path is outside the directory for the sidecar too.
    return "path is outside the media directory";
  }
  const inside = real !== root && real.startsWith(root + sep);
  return inside ? undefined : "path is outside the media directory";
}

/** Same chat in any device form is one queue, like the contract says the host sends it. */
function chatKey(chat: string): string {
  return chat.replace(/:\d+@/, "@").toLowerCase();
}

/**
 * In-memory transport for the CI. It mirrors the contract the driver relies on, not the whatsmeow behavior:
 * `sendText` with the same `clientId` sends once per process (a crash forgets it, as the sidecar does), chat-ordered requests run one at a time per chat in call order,
 * a full per-chat queue answers `rate_limited` (the code the sidecar sends), and an event that needs an ack returns the outcome the sidecar would send.
 * Nothing here touches the network, a process or a clock other than the injected `now`.
 */
export class FakeWhatsAppTransport implements WhatsAppTransport {
  /** Every request in the order it was made, including retries and failures. */
  readonly calls: FakeCall[] = [];
  /** Text and media that were actually sent (an idempotent repeat is not sent twice). */
  readonly sent: Array<{ op: "sendText" | "sendMedia"; args: SendTextArgs | SendMediaArgs; result: SentResult }> = [];
  /** Outcomes the fake returned for events that needed an ack, in order. */
  readonly ackOutcomes: Array<{ eventId: string; outcome: WhatsAppAckOutcome }> = [];

  private readonly hub = new TransportEventHub();
  private readonly now: () => number;
  private readonly maxQueuePerChat: number;
  private readonly initialConnection: TransportConnectionState;
  private readonly mediaDir: string | undefined;
  private phase: WhatsAppTransportPhase = "stopped";
  private connection: TransportConnectionState = "disconnected";
  private reason: string | undefined;
  private connectedAt: number | undefined;
  private restartCount = 0;
  private sequence = 0;
  private startCount = 0;
  private readonly failures = new Map<string, WhatsAppTransportError[]>();
  private readonly holds = new Map<string, Gate[]>();
  private readonly chains = new Map<string, Promise<unknown>>();
  private readonly inFlight = new Map<string, number>();
  private readonly byClientId = new Map<string, SentResult>();

  constructor(options: FakeWhatsAppTransportOptions = {}) {
    this.now = options.now ?? Date.now;
    this.maxQueuePerChat = options.maxQueuePerChat ?? Number.POSITIVE_INFINITY;
    this.initialConnection = options.initialConnection ?? "connected";
    this.mediaDir = options.mediaDir;
  }

  // --- lifecycle ---------------------------------------------------------------------------------------------------

  /** How many times `start()` actually brought the fake up. */
  get starts(): number {
    return this.startCount;
  }

  async start(): Promise<void> {
    if (this.phase === "running") return;
    this.phase = "running";
    this.startCount += 1;
    this.setConnectionState(this.initialConnection);
  }

  async stop(): Promise<void> {
    this.phase = "stopped";
    this.connection = "disconnected";
    this.connectedAt = undefined;
  }

  snapshot(): WhatsAppTransportSnapshot {
    return {
      phase: this.phase,
      connection: this.connection,
      ...(this.reason ? { reason: this.reason } : {}),
      ...(this.connectedAt !== undefined ? { connectedAt: this.connectedAt } : {}),
      restartCount: this.restartCount,
    };
  }

  onEvent(handler: WhatsAppEventHandler): () => void {
    return this.hub.add(handler);
  }

  // --- scripting ---------------------------------------------------------------------------------------------------

  /** The next `times` requests of `op` fail with `error`. */
  failNext(op: string, error: WhatsAppTransportError, times = 1): void {
    const queue = this.failures.get(op) ?? [];
    for (let i = 0; i < times; i++) queue.push(error);
    this.failures.set(op, queue);
  }

  /** The next request of `op` waits until the returned `release` is called (a slow send). */
  holdNext(op: string): { release(): void } {
    const gate = createGate();
    this.holds.set(op, [...(this.holds.get(op) ?? []), gate]);
    return { release: gate.release };
  }

  /** The sidecar reported a new connection state. */
  setConnection(state: TransportConnectionState, reason?: string): void {
    this.reason = reason;
    this.setConnectionState(state);
    void this.emit("connection", { state, ...(reason ? { reason } : {}) });
  }

  /**
   * The process went away. Requests fail with `transport_unavailable` until `recover()`. Like the real sidecar, whose
   * `clientId` memory lives in the process, a crash forgets which `clientId`s were already sent.
   */
  crash(): void {
    this.byClientId.clear();
    this.phase = "restarting";
    this.connection = "disconnected";
    this.connectedAt = undefined;
    this.restartCount += 1;
  }

  recover(): void {
    this.phase = "running";
    this.setConnection(this.initialConnection);
  }

  /**
   * Delivers an event to the handlers. Returns the ack outcome the sidecar would send for it; an event without an ack
   * returns `accepted`.
   */
  async emit(
    name: TransportEventName,
    data: Record<string, unknown>,
    options: { key?: string; ack?: boolean } = {},
  ): Promise<WhatsAppAckOutcome> {
    this.sequence += 1;
    const eventId = `f${this.sequence}`;
    const needsAck = options.ack ?? transportEventRequiresAck(name);
    const outcome = await this.hub.dispatch({
      eventId,
      ...(options.key ? { key: options.key } : {}),
      name,
      at: this.now(),
      ack: needsAck,
      data,
    });
    if (!needsAck) return acceptEvent();
    this.ackOutcomes.push({ eventId, outcome });
    return outcome;
  }

  // --- operations --------------------------------------------------------------------------------------------------

  connect(): Promise<{ state: TransportConnectionState }> {
    return this.run("connect", {}, undefined, () => ({ state: this.connection }));
  }

  pair(args: PairArgs): Promise<{ started: true }> {
    return this.run("pair", args, undefined, () => ({ started: true as const }));
  }

  logout(): Promise<Record<string, never>> {
    return this.run("logout", {}, undefined, () => ({}));
  }

  status(): Promise<TransportStatusResult> {
    return this.run("status", {}, undefined, () => ({
      state: this.connection,
      paired: this.connection === "connected",
      undecryptable: { lastHour: 0, total: 0 },
    }));
  }

  sendText(args: SendTextArgs): Promise<SentResult> {
    return this.run("sendText", args, args.to, () => {
      const repeated = args.clientId ? this.byClientId.get(args.clientId) : undefined;
      if (repeated) return repeated;
      const result = this.nextSent();
      if (args.clientId) this.byClientId.set(args.clientId, result);
      this.sent.push({ op: "sendText", args, result });
      return result;
    });
  }

  sendMedia(args: SendMediaArgs): Promise<SentResult> {
    return this.run("sendMedia", args, args.to, () => {
      // The refusals of the real sidecar's validator, so a test cannot send what the sidecar would not take.
      const problem = transportSendMediaProblem(args);
      if (problem) throw new WhatsAppTransportError("invalid_args", problem, false);
      const confinement = this.mediaDir ? mediaSourceProblem(this.mediaDir, args.path) : undefined;
      if (confinement) throw new WhatsAppTransportError("invalid_args", confinement, false);
      const repeated = args.clientId ? this.byClientId.get(args.clientId) : undefined;
      if (repeated) return repeated;
      const result = this.nextSent();
      if (args.clientId) this.byClientId.set(args.clientId, result);
      this.sent.push({ op: "sendMedia", args, result });
      return result;
    });
  }

  sendReaction(args: SendReactionArgs): Promise<SentResult> {
    return this.run("sendReaction", args, args.chat, () => this.nextSent());
  }

  editMessage(args: EditMessageArgs): Promise<SentResult> {
    return this.run("editMessage", args, args.chat, () => this.nextSent());
  }

  deleteMessage(args: DeleteMessageArgs): Promise<Record<string, never>> {
    return this.run("deleteMessage", args, args.chat, () => ({}));
  }

  markRead(args: MarkReadArgs): Promise<Record<string, never>> {
    return this.run("markRead", args, undefined, () => ({}));
  }

  setTyping(args: SetTypingArgs): Promise<Record<string, never>> {
    return this.run("setTyping", args, undefined, () => ({}));
  }

  downloadMedia(args: DownloadMediaArgs): Promise<DownloadMediaResult> {
    return this.run("downloadMedia", args, undefined, () => ({ path: args.destPath, bytes: 0 }));
  }

  groupInfo(args: { group: string }): Promise<GroupInfoResult> {
    return this.run("groupInfo", args, undefined, () => ({ group: args.group, participants: [] }));
  }

  groupAdmin(args: GroupAdminArgs): Promise<GroupAdminResult> {
    return this.run("groupAdmin", args, undefined, () => ({ ...(args.group ? { group: args.group } : {}) }));
  }

  // --- internals ---------------------------------------------------------------------------------------------------

  private setConnectionState(state: TransportConnectionState): void {
    this.connection = state;
    if (state === "connected") this.connectedAt = this.now();
    else this.connectedAt = undefined;
  }

  private nextSent(): SentResult {
    this.sequence += 1;
    return { messageId: `FAKE${this.sequence.toString().padStart(6, "0")}`, timestamp: this.now() };
  }

  private run<T>(op: string, args: unknown, chat: string | undefined, execute: () => T): Promise<T> {
    this.calls.push({ op, args });
    if (this.phase !== "running") {
      return Promise.reject(new WhatsAppTransportError("transport_unavailable", `transport is ${this.phase}`, true));
    }
    const failure = this.failures.get(op)?.shift();
    if (failure) return Promise.reject(failure);

    const gate = this.holds.get(op)?.shift();
    const task = async (): Promise<T> => {
      if (gate) await gate.promise;
      return execute();
    };
    if (!chat || !CHAT_ORDERED.has(op)) return task();

    const key = chatKey(chat);
    const pending = this.inFlight.get(key) ?? 0;
    if (pending >= this.maxQueuePerChat) {
      return Promise.reject(new WhatsAppTransportError("rate_limited", "the per-chat send queue is full", true));
    }
    this.inFlight.set(key, pending + 1);
    const previous = this.chains.get(key) ?? Promise.resolve();
    const result = previous.then(task, task);
    const settled = result.then(
      () => undefined,
      () => undefined,
    );
    this.chains.set(
      key,
      settled.then(() => {
        this.inFlight.set(key, (this.inFlight.get(key) ?? 1) - 1);
      }),
    );
    return result;
  }
}
