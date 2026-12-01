/**
 * Types and constants for `ravi.whatsapp.transport` v1, the JSON Lines protocol between the channel runner (host)
 * and the WhatsApp sidecar (whatsmeow, see `sidecars/whatsapp/`).
 *
 * `transport.v1.schema.json` is the contract. These types mirror it; `transport.v1.test.ts` fails when the operation,
 * event, error-code and connection-state lists drift from the schema. This module is inert: importing it opens no
 * process and no socket.
 */

export const TRANSPORT_PROTOCOL = "ravi.whatsapp.transport" as const;
export const TRANSPORT_PROTOCOL_VERSION = 1 as const;
/** Longest accepted line, in bytes. Media never travels inline: it moves by file path. */
export const TRANSPORT_MAX_LINE_BYTES = 8_388_608;

export const TRANSPORT_REQUEST_OPS = [
  "connect",
  "pair",
  "logout",
  "status",
  "sendText",
  "sendMedia",
  "sendReaction",
  "editMessage",
  "deleteMessage",
  "markRead",
  "setTyping",
  "downloadMedia",
  "groupInfo",
  "groupAdmin",
] as const;
export type TransportRequestOp = (typeof TRANSPORT_REQUEST_OPS)[number];

/**
 * Requests that change a chat. For one chat the sidecar executes them one at a time, in the order it read them;
 * responses of different chats may interleave. setTyping and markRead are not ordered.
 */
export const TRANSPORT_CHAT_ORDERED_OPS = [
  "sendText",
  "sendMedia",
  "sendReaction",
  "editMessage",
  "deleteMessage",
] as const;

/** Requests that may wait behind the running one for a single chat before the sidecar answers `rate_limited`. */
export const TRANSPORT_MAX_QUEUED_PER_CHAT = 256 as const;

export const TRANSPORT_EVENT_NAMES = [
  "connection",
  "pairing.qr",
  "pairing.code",
  "pairing.success",
  "pairing.failed",
  "message",
  "receipt",
  "presence",
  "reaction",
  "edit",
  "revoke",
  "group_update",
  "undecryptable",
] as const;
export type TransportEventName = (typeof TRANSPORT_EVENT_NAMES)[number];

/** Events the host must ack before the sidecar acknowledges the stanza to WhatsApp. */
export const TRANSPORT_ACK_EVENTS = ["message", "reaction", "edit", "revoke", "undecryptable"] as const;

export const TRANSPORT_ERROR_CODES = [
  "unsupported",
  "invalid_args",
  "not_connected",
  "not_paired",
  "already_paired",
  "rate_limited",
  "timeout",
  "protocol_version",
  "internal",
] as const;
export type TransportErrorCode = (typeof TRANSPORT_ERROR_CODES)[number];

export const TRANSPORT_CONNECTION_STATES = [
  "disconnected",
  "connecting",
  "connected",
  "reconnecting",
  "pairing",
  "logged_out",
  "failed",
] as const;
export type TransportConnectionState = (typeof TRANSPORT_CONNECTION_STATES)[number];

export type TransportAddressingMode = "pn" | "lid" | "unknown";
export type TransportMediaKind = "image" | "video" | "audio" | "voice" | "document" | "sticker";

export interface TransportError {
  code: TransportErrorCode;
  message: string;
  retryable: boolean;
}

/** `jid` is the raw sender; `lid` and `pn` are filled when WhatsApp or the LID store knows them. */
export interface TransportParticipant {
  jid: string;
  lid?: string;
  pn?: string;
}

export type TransportMessageBody =
  | { type: "text"; text: string }
  | {
      type: "media";
      kind: TransportMediaKind;
      mimeType: string;
      fileLength?: number;
      caption?: string;
      fileName?: string;
      durationSec?: number;
      mediaRef: string;
    }
  | { type: "other"; kind: string };

export interface TransportMessageEvent {
  chat: string;
  messageId: string;
  timestamp: number;
  sender: TransportParticipant;
  isGroup: boolean;
  isFromMe: boolean;
  addressingMode: TransportAddressingMode;
  pushName?: string;
  ingestMode: "realtime" | "history_sync";
  body: TransportMessageBody;
  quotedId?: string;
  quotedSender?: string;
  mentions?: string[];
}

export interface TransportUndecryptableEvent {
  chat: string;
  messageId: string;
  sender?: TransportParticipant;
  isGroup: boolean;
  isUnavailable: boolean;
  failureMode?: string;
  counters: { lastHour: number; total: number };
}

/** `expiresAt` is when the pairing code stops working (about 160 s after it is issued). */
export interface TransportPairingCodeEvent {
  code: string;
  phone?: string;
  expiresAt: number;
}

export interface TransportSidecarHello {
  v: 1;
  t: "hello";
  from: "sidecar";
  protocol: typeof TRANSPORT_PROTOCOL;
  versions: number[];
  build: { sidecar: string; whatsmeow: string; go?: string };
  features: string[];
}

export interface TransportHostHello {
  v: 1;
  t: "hello";
  from: "host";
  protocol: typeof TRANSPORT_PROTOCOL;
  version: number;
}

export interface TransportRequest {
  v: 1;
  t: "req";
  id: string;
  op: TransportRequestOp;
  args: Record<string, unknown>;
}

export type TransportResponse =
  | { v: 1; t: "res"; id: string; op: TransportRequestOp; ok: true; result: Record<string, unknown> }
  | { v: 1; t: "res"; id: string; op: TransportRequestOp; ok: false; error: TransportError };

export interface TransportEvent {
  v: 1;
  t: "evt";
  eventId: string;
  key?: string;
  ev: TransportEventName;
  at: number;
  ack: boolean;
  data: Record<string, unknown>;
}

export interface TransportAck {
  v: 1;
  t: "ack";
  eventId: string;
  status: "accepted" | "rejected" | "retry";
  reason?: string;
}

export interface TransportFatal {
  v: 1;
  t: "fatal";
  error: TransportError;
}

export type TransportFrame =
  | TransportSidecarHello
  | TransportHostHello
  | TransportRequest
  | TransportResponse
  | TransportEvent
  | TransportAck
  | TransportFatal;

/** True when the event must be acked by the host before the sidecar acknowledges the stanza. */
export function transportEventRequiresAck(name: TransportEventName): boolean {
  return (TRANSPORT_ACK_EVENTS as readonly string[]).includes(name);
}

/** The kinds of `sendMedia`; a sticker is an image to the upload and a voice note is audio. */
export const TRANSPORT_SEND_MEDIA_KINDS: readonly TransportMediaKind[] = [
  "image",
  "video",
  "audio",
  "voice",
  "document",
  "sticker",
];

/** Kinds that carry no caption: the sidecar refuses a caption on them. */
export const TRANSPORT_MEDIA_KINDS_WITHOUT_CAPTION: readonly TransportMediaKind[] = ["audio", "voice", "sticker"];

const countChars = (value: string): number => Array.from(value).length;

/**
 * The checks of `validateSendMedia` in `sidecars/whatsapp/media.go` that need no file system and no client, so the
 * fake transport and the codec never accept a `sendMedia` the real sidecar refuses with `invalid_args` (a bad kind,
 * a relative path, a malformed mime type, a too long caption or name, a caption on audio, voice or sticker, a
 * `fileName` on anything but a document). It returns the reason, or `undefined` when the arguments pass. Keep it in
 * step with the Go function; `transport.v1.test.ts` and the real-sidecar probe in the PR description pin it.
 */
export function transportSendMediaProblem(args: {
  readonly kind: string;
  readonly path: string;
  readonly mimeType: string;
  readonly caption?: string;
  readonly fileName?: string;
  readonly clientId?: string;
}): string | undefined {
  if (!(TRANSPORT_SEND_MEDIA_KINDS as readonly string[]).includes(args.kind)) {
    return "kind must be image, video, audio, voice, document or sticker";
  }
  if (!args.path.startsWith("/")) return "path must be absolute";
  if (args.mimeType.length < 3 || countChars(args.mimeType) > 127 || !args.mimeType.includes("/")) {
    return "mimeType must look like type/subtype";
  }
  if (countChars(args.caption ?? "") > 65_536 || countChars(args.fileName ?? "") > 255) {
    return "caption is at most 65536 characters and fileName at most 255";
  }
  if (args.caption && (TRANSPORT_MEDIA_KINDS_WITHOUT_CAPTION as readonly string[]).includes(args.kind)) {
    return `a ${args.kind} carries no caption`;
  }
  if (args.fileName && args.kind !== "document") return "fileName only applies to a document";
  if (countChars(args.clientId ?? "") > 64) return "clientId is at most 64 characters";
  return undefined;
}
