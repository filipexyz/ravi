import {
  TRANSPORT_MAX_LINE_BYTES,
  TRANSPORT_PROTOCOL,
  type TransportAck,
  type TransportEvent,
  type TransportEventName,
  type TransportFatal,
  type TransportHostHello,
  type TransportRequest,
  type TransportResponse,
  type TransportSidecarHello,
} from "../protocol/transport.v1.js";
import { WhatsAppTransportError } from "./port.js";

/**
 * JSON Lines framing for `ravi.whatsapp.transport` v1. Frames are small (media moves by file path), so a line over the
 * limit is a protocol violation: it is dropped and counted, never buffered without bound.
 */

export interface FramerOutput {
  readonly lines: string[];
  /** Lines dropped for being longer than the limit. */
  readonly oversize: number;
}

export class JsonLineFramer {
  private readonly decoder = new TextDecoder("utf-8");
  private partial = "";
  private partialBytes = 0;
  private discarding = false;

  constructor(private readonly maxLineBytes: number = TRANSPORT_MAX_LINE_BYTES) {}

  push(chunk: Uint8Array | string): FramerOutput {
    const text = typeof chunk === "string" ? chunk : this.decoder.decode(chunk, { stream: true });
    const lines: string[] = [];
    let oversize = 0;
    let start = 0;
    while (start <= text.length) {
      const newline = text.indexOf("\n", start);
      const segment = newline === -1 ? text.slice(start) : text.slice(start, newline);
      if (!this.discarding) {
        this.partial += segment;
        this.partialBytes += Buffer.byteLength(segment, "utf8");
        if (this.partialBytes > this.maxLineBytes) {
          this.discarding = true;
          this.partial = "";
          this.partialBytes = 0;
        }
      }
      if (newline === -1) break;
      if (this.discarding) {
        oversize += 1;
        this.discarding = false;
      } else {
        const line = this.partial.endsWith("\r") ? this.partial.slice(0, -1) : this.partial;
        if (line.length > 0) lines.push(line);
      }
      this.partial = "";
      this.partialBytes = 0;
      start = newline + 1;
    }
    return { lines, oversize };
  }
}

export function encodeFrame(frame: TransportHostHello | TransportRequest | TransportAck): string {
  const line = `${JSON.stringify(frame)}\n`;
  if (Buffer.byteLength(line, "utf8") > TRANSPORT_MAX_LINE_BYTES) {
    throw new WhatsAppTransportError("invalid_args", "frame is longer than the protocol allows", false);
  }
  return line;
}

/** Frames that travel from the sidecar to the host. */
export type SidecarFrame = TransportSidecarHello | TransportResponse | TransportEvent | TransportFatal;

const FRAME_TYPES = new Set(["hello", "req", "res", "evt", "ack", "fatal"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function violation(message: string): WhatsAppTransportError {
  return new WhatsAppTransportError("protocol_violation", message, false);
}

function parseErrorBody(value: unknown): { code: string; message: string; retryable: boolean } {
  if (!isRecord(value) || typeof value.code !== "string" || typeof value.message !== "string") {
    throw violation("error body is malformed");
  }
  return { code: value.code, message: value.message, retryable: value.retryable === true };
}

/**
 * Parses one line into a frame. It checks the envelope (version, type, the fields the host reads), not the full JSON
 * Schema: the sidecar's own tests validate every frame it emits against `transport.v1.schema.json`.
 */
export function parseFrame(line: string): SidecarFrame {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    // no-cause: A JSON syntax error echoes a slice of the line, which can carry message text, so it is deliberately not attached.
    throw violation("line is not JSON");
  }
  if (!isRecord(value) || value.v !== 1 || typeof value.t !== "string" || !FRAME_TYPES.has(value.t)) {
    throw violation("frame has no known version and type");
  }
  switch (value.t) {
    case "hello": {
      if (value.from !== "sidecar" || !Array.isArray(value.versions) || !isRecord(value.build)) {
        throw violation("hello is malformed");
      }
      const versions = value.versions.filter((item): item is number => typeof item === "number");
      return {
        v: 1,
        t: "hello",
        from: "sidecar",
        // Not narrowed here: `SidecarTransport` checks it and refuses a sidecar that speaks another protocol.
        protocol: value.protocol as typeof TRANSPORT_PROTOCOL,
        versions,
        build: {
          sidecar: String(value.build.sidecar ?? ""),
          whatsmeow: String(value.build.whatsmeow ?? ""),
          ...(typeof value.build.go === "string" ? { go: value.build.go } : {}),
        },
        features: Array.isArray(value.features) ? value.features.filter((f): f is string => typeof f === "string") : [],
      } satisfies TransportSidecarHello;
    }
    case "res": {
      if (typeof value.id !== "string" || typeof value.op !== "string" || typeof value.ok !== "boolean") {
        throw violation("response is malformed");
      }
      if (value.ok) {
        if (!isRecord(value.result)) throw violation("response has no result");
        return { v: 1, t: "res", id: value.id, op: value.op, ok: true, result: value.result } as TransportResponse;
      }
      return {
        v: 1,
        t: "res",
        id: value.id,
        op: value.op,
        ok: false,
        error: parseErrorBody(value.error),
      } as TransportResponse;
    }
    case "evt": {
      if (
        typeof value.eventId !== "string" ||
        typeof value.ev !== "string" ||
        typeof value.at !== "number" ||
        typeof value.ack !== "boolean" ||
        !isRecord(value.data)
      ) {
        throw violation("event is malformed");
      }
      return {
        v: 1,
        t: "evt",
        eventId: value.eventId,
        ...(typeof value.key === "string" ? { key: value.key } : {}),
        // A newer sidecar may send an event name this host does not know; it is passed on and the handlers decide.
        ev: value.ev as TransportEventName,
        at: value.at,
        ack: value.ack,
        data: value.data,
      } satisfies TransportEvent;
    }
    case "fatal":
      return { v: 1, t: "fatal", error: parseErrorBody(value.error) } as TransportFatal;
    default:
      // `req`, `ack` and the host `hello` only travel host to sidecar.
      throw violation(`frame type ${value.t} does not come from the sidecar`);
  }
}
