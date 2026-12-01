import type {
  TransportAddressingMode,
  TransportConnectionState,
  TransportEventName,
  TransportMediaKind,
} from "../protocol/transport.v1.js";

/**
 * The WhatsApp transport port: what the `whatsapp` channel driver needs from whatever holds the WhatsApp link.
 * It has two implementations: `SidecarTransport` (the Go sidecar over whatsmeow) and `FakeWhatsAppTransport` (CI).
 *
 * WhatsApp ids (JIDs) live only here and in the driver. They are raw: turning them into Ravi identities is the driver's
 * job, with the same functions the Omni path uses (`semantics/identity.ts`).
 */

// ---------------------------------------------------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------------------------------------------------

/** Codes the host raises itself, next to the codes the sidecar sends (`TRANSPORT_ERROR_CODES`). */
export type WhatsAppHostErrorCode =
  | "transport_unavailable"
  | "transport_stopped"
  | "request_timeout"
  | "process_exited"
  | "invalid_target"
  | "sidecar_not_found"
  | "unsupported_platform"
  | "protocol_violation";

/**
 * A failed transport operation. `code` is a sidecar code (`not_connected`, `rate_limited`...) or a host code.
 * `retryable` says whether trying the same request again can succeed; `rate_limited` is always retryable because the
 * request never ran (the chat queue was full) and a retry carries the same `clientId`.
 */
export class WhatsAppTransportError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = "WhatsAppTransportError";
  }

  /** The stable code the native host may show in status and logs when this error stops a runtime from starting. */
  get startupDetail(): string {
    return this.code;
  }
}

/** Codes a retry can fix no matter what the sidecar said about them. */
const ALWAYS_RETRYABLE_CODES = new Set(["rate_limited", "transport_unavailable", "process_exited", "request_timeout"]);

export function transportErrorFromFrame(error: {
  code: string;
  message: string;
  retryable: boolean;
}): WhatsAppTransportError {
  return new WhatsAppTransportError(
    error.code,
    error.message,
    error.retryable || ALWAYS_RETRYABLE_CODES.has(error.code),
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// Events and acks
// ---------------------------------------------------------------------------------------------------------------------

export interface WhatsAppTransportEvent {
  readonly eventId: string;
  /** Stable across redeliveries of the same stanza (the eventId changes). Deduplicate on this. */
  readonly key?: string;
  readonly name: TransportEventName;
  readonly at: number;
  /** True when the transport waits for this handler's outcome before acknowledging the stanza to WhatsApp. */
  readonly ack: boolean;
  readonly data: Record<string, unknown>;
}

/**
 * What a handler answers for an event that needs an ack.
 *
 * - `accepted`: the host durably took the event.
 * - `rejected`: the host refuses the event for good. WhatsApp stops redelivering it and the decrypted plaintext leaves
 *   the sidecar's `device.db`, so the message is GONE. Only a definitive policy refusal may use it (blocked sender,
 *   a payload the host will never accept).
 * - `retry`: not now. WhatsApp redelivers. Every transient failure (database busy, NATS down, shutdown) is a `retry`.
 */
export type WhatsAppAckOutcome =
  | { readonly status: "accepted" }
  | { readonly status: "rejected"; readonly reason: string }
  | { readonly status: "retry"; readonly reason?: string };

export const acceptEvent = (): WhatsAppAckOutcome => ({ status: "accepted" });
export const retryEvent = (reason?: string): WhatsAppAckOutcome => ({ status: "retry", ...(reason ? { reason } : {}) });
/** Definitive refusal by policy. Never use this for a failure that can heal on its own. */
export const rejectEventByPolicy = (reason: string): WhatsAppAckOutcome => ({ status: "rejected", reason });

/**
 * A handler returns the outcome for events with `ack: true`. Returning nothing is an abstention: the handler did not
 * take the event, so it does not count as `accepted` (an auxiliary handler such as a metric or a presence observer
 * must not confirm a stanza that no inbound handler saw). Throwing means `retry`, never `rejected`. For events without
 * an ack the return value is ignored.
 */
// A handler is often a plain callback that returns nothing, which TypeScript types as `void`, not `undefined`.
// biome-ignore lint/suspicious/noConfusingVoidType: handlers may return nothing
export type WhatsAppHandlerResult = void | WhatsAppAckOutcome;

export type WhatsAppEventHandler = (
  event: WhatsAppTransportEvent,
) => WhatsAppHandlerResult | Promise<WhatsAppHandlerResult>;

/** What one handler answered: an explicit outcome, or `undefined` when it abstained (returned nothing). */
export function outcomeForHandlerResult(result: WhatsAppHandlerResult): WhatsAppAckOutcome | undefined {
  return result === undefined ? undefined : (result as WhatsAppAckOutcome);
}

/**
 * Combines the handlers' outcomes. A retry wins over a rejection, a rejection over an acceptance, and `accepted` needs
 * at least one explicit `acceptEvent()`: when nobody took the event (no handler, or only abstentions) the answer is
 * `retry("no_handler")`, so the stanza is redelivered instead of confirmed and lost.
 */
export function combineAckOutcomes(outcomes: ReadonlyArray<WhatsAppAckOutcome | undefined>): WhatsAppAckOutcome {
  const explicit = outcomes.filter((outcome): outcome is WhatsAppAckOutcome => outcome !== undefined);
  if (explicit.length === 0) return retryEvent("no_handler");
  const retry = explicit.find((outcome) => outcome.status === "retry");
  if (retry) return retry;
  const rejected = explicit.find((outcome) => outcome.status === "rejected");
  return rejected ?? acceptEvent();
}

// ---------------------------------------------------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------------------------------------------------

export type WhatsAppTransportPhase =
  /** Not running, by request. */
  | "stopped"
  /** First launch in progress. */
  | "starting"
  /** The process is up and the protocol handshake is done. */
  | "running"
  /** The process went away and a new one is scheduled or launching. */
  | "restarting"
  /** Not recoverable without a change (missing binary, unsupported platform, protocol mismatch). */
  | "failed";

export interface WhatsAppTransportSnapshot {
  readonly phase: WhatsAppTransportPhase;
  /** Last connection state the sidecar reported; `disconnected` until it reports one. */
  readonly connection: TransportConnectionState;
  /** Stable code that narrows `phase` or `connection` (for example `not_paired`, `sidecar_not_found`). */
  readonly reason?: string;
  readonly connectedAt?: number;
  readonly lastEventAt?: number;
  /** Times the process was launched again after the first launch. */
  readonly restartCount: number;
  readonly undecryptable?: { readonly lastHour: number; readonly total: number };
  readonly sidecarVersion?: string;
}

// ---------------------------------------------------------------------------------------------------------------------
// Operations (arguments and results mirror transport.v1.schema.json)
// ---------------------------------------------------------------------------------------------------------------------

export interface SentResult {
  readonly messageId: string;
  readonly timestamp: number;
}

export interface TransportStatusResult {
  readonly state: TransportConnectionState;
  readonly jid?: string;
  readonly lid?: string;
  readonly paired: boolean;
  readonly undecryptable: { readonly lastHour: number; readonly total: number };
  readonly sidecarVersion?: string;
}

export interface SendTextArgs {
  readonly to: string;
  readonly text: string;
  readonly quotedId?: string;
  readonly quotedSender?: string;
  readonly mentions?: readonly string[];
  /** Idempotency key: the transport sends the same `clientId` at most once for about an hour. At most 64 characters. */
  readonly clientId?: string;
}

export interface SendMediaArgs {
  readonly to: string;
  readonly kind: TransportMediaKind;
  readonly path: string;
  readonly mimeType: string;
  readonly caption?: string;
  readonly fileName?: string;
  readonly quotedId?: string;
  readonly clientId?: string;
}

export interface SendReactionArgs {
  readonly chat: string;
  readonly messageId: string;
  readonly sender?: string;
  readonly emoji: string;
}

export interface EditMessageArgs {
  readonly chat: string;
  readonly messageId: string;
  readonly text: string;
}

export interface DeleteMessageArgs {
  readonly chat: string;
  readonly messageId: string;
  readonly sender?: string;
  readonly forEveryone: boolean;
}

export interface MarkReadArgs {
  readonly chat: string;
  readonly messageIds: readonly string[];
  readonly sender?: string;
}

export type TypingState = "composing" | "recording" | "paused";

export interface SetTypingArgs {
  readonly chat: string;
  readonly state: TypingState;
}

export interface DownloadMediaArgs {
  readonly mediaRef: string;
  readonly destPath: string;
}

export interface DownloadMediaResult {
  readonly path: string;
  readonly bytes: number;
  readonly mimeType?: string;
}

export interface GroupInfoResult {
  readonly group: string;
  readonly name?: string;
  readonly description?: string;
  readonly addressingMode?: TransportAddressingMode;
  readonly participants: ReadonlyArray<{
    readonly jid: string;
    readonly lid?: string;
    readonly pn?: string;
    readonly admin?: boolean;
    readonly superAdmin?: boolean;
  }>;
}

export type GroupAdminAction =
  | "create"
  | "add"
  | "remove"
  | "promote"
  | "demote"
  | "invite"
  | "join"
  | "leave"
  | "rename"
  | "setDescription"
  | "setSettings";

export interface GroupAdminArgs {
  readonly action: GroupAdminAction;
  readonly group?: string;
  readonly participants?: readonly string[];
  readonly name?: string;
  readonly description?: string;
  readonly code?: string;
  readonly settings?: {
    readonly announce?: boolean;
    readonly locked?: boolean;
    readonly memberAddMode?: "admin_add" | "all_member_add";
  };
}

export interface GroupAdminResult {
  readonly group?: string;
  readonly inviteLink?: string;
}

export interface PairArgs {
  readonly mode: "qr" | "code";
  /** Digits only, 6 to 20. Required by the sidecar for `code`. */
  readonly phone?: string;
}

export interface WhatsAppTransport {
  /**
   * Brings the transport up: launches the process, does the handshake and asks the sidecar to connect. Resolves once
   * the handshake is done; it does not wait for the WhatsApp network. Rejects only for what a retry cannot fix.
   */
  start(): Promise<void>;
  /** Stops for good. Idempotent. Pending requests fail with `transport_stopped`; unacked events stay unacked. */
  stop(): Promise<void>;
  snapshot(): WhatsAppTransportSnapshot;
  /** Registers an event handler. The returned function unregisters it. */
  onEvent(handler: WhatsAppEventHandler): () => void;

  connect(): Promise<{ readonly state: TransportConnectionState }>;
  pair(args: PairArgs): Promise<{ readonly started: true }>;
  logout(): Promise<Record<string, never>>;
  status(): Promise<TransportStatusResult>;
  sendText(args: SendTextArgs): Promise<SentResult>;
  sendMedia(args: SendMediaArgs): Promise<SentResult>;
  sendReaction(args: SendReactionArgs): Promise<SentResult>;
  editMessage(args: EditMessageArgs): Promise<SentResult>;
  deleteMessage(args: DeleteMessageArgs): Promise<Record<string, never>>;
  markRead(args: MarkReadArgs): Promise<Record<string, never>>;
  setTyping(args: SetTypingArgs): Promise<Record<string, never>>;
  downloadMedia(args: DownloadMediaArgs): Promise<DownloadMediaResult>;
  groupInfo(args: { readonly group: string }): Promise<GroupInfoResult>;
  groupAdmin(args: GroupAdminArgs): Promise<GroupAdminResult>;
}
