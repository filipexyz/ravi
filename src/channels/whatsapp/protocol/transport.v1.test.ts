import { describe, expect, it } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  TRANSPORT_ACK_EVENTS,
  TRANSPORT_CHAT_ORDERED_OPS,
  TRANSPORT_CONNECTION_STATES,
  TRANSPORT_ERROR_CODES,
  TRANSPORT_EVENT_NAMES,
  TRANSPORT_MAX_LINE_BYTES,
  TRANSPORT_MAX_QUEUED_PER_CHAT,
  TRANSPORT_PROTOCOL,
  TRANSPORT_PROTOCOL_VERSION,
  TRANSPORT_REQUEST_OPS,
  transportEventRequiresAck,
  transportSendMediaProblem,
} from "./transport.v1.js";

const dir = import.meta.dir;
const schema = JSON.parse(readFileSync(join(dir, "transport.v1.schema.json"), "utf8")) as {
  description: string;
  "x-ravi": Record<string, unknown>;
  $defs: Record<string, unknown>;
};
const meta = schema["x-ravi"] as {
  protocol: string;
  version: number;
  ops: string[];
  events: string[];
  ackEvents: string[];
  orderedOps: string[];
  maxQueuedPerChat: number;
  errorCodes: string[];
  connectionStates: string[];
  maxLineBytes: number;
};

function goldenLines(file: string): Array<Record<string, unknown>> {
  return readFileSync(join(dir, "golden", file), "utf8")
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("ravi.whatsapp.transport v1 schema and TypeScript mirror", () => {
  it("keeps the protocol identity in sync", () => {
    expect(meta.protocol).toBe(TRANSPORT_PROTOCOL);
    expect(meta.version).toBe(TRANSPORT_PROTOCOL_VERSION);
    expect(meta.maxLineBytes).toBe(TRANSPORT_MAX_LINE_BYTES);
    expect(meta.maxQueuedPerChat).toBe(TRANSPORT_MAX_QUEUED_PER_CHAT);
  });

  it("keeps the operation, event, error and state lists in sync with the schema", () => {
    expect([...TRANSPORT_REQUEST_OPS] as string[]).toEqual(meta.ops);
    expect([...TRANSPORT_EVENT_NAMES] as string[]).toEqual(meta.events);
    expect([...TRANSPORT_ACK_EVENTS] as string[]).toEqual(meta.ackEvents);
    expect([...TRANSPORT_CHAT_ORDERED_OPS] as string[]).toEqual(meta.orderedOps);
    for (const op of TRANSPORT_CHAT_ORDERED_OPS) expect(TRANSPORT_REQUEST_OPS as readonly string[]).toContain(op);
    expect([...TRANSPORT_ERROR_CODES] as string[]).toEqual(meta.errorCodes);
    expect([...TRANSPORT_CONNECTION_STATES] as string[]).toEqual(meta.connectionStates);
  });

  it("states the host rules the sidecar relies on: ack meanings, chat order, window and rate_limited", () => {
    for (const phrase of [
      "x-ravi.orderedOps",
      "x-ravi.maxQueuedPerChat",
      "unanswered",
      "rate_limited",
      "until its queue has drained",
      "original order",
      "one at a time in their original order",
      "repeated after a wait",
      "counts as drained",
      "a partial barrier only",
      "rejected = the host refuses it for good",
    ]) {
      expect(schema.description, phrase).toContain(phrase);
    }
  });

  it("defines a request and a response schema for every operation and an event schema for every event", () => {
    for (const op of TRANSPORT_REQUEST_OPS) {
      expect(schema.$defs[`req_${op}`]).toBeDefined();
      expect(schema.$defs[`res_${op}`]).toBeDefined();
    }
    for (const ev of TRANSPORT_EVENT_NAMES) {
      expect(schema.$defs[`evt_${ev.replace(".", "_")}`]).toBeDefined();
    }
  });

  it("requires an ack exactly for the events that carry state the host must durably accept", () => {
    for (const ev of TRANSPORT_EVENT_NAMES) {
      expect(transportEventRequiresAck(ev)).toBe((meta.ackEvents as string[]).includes(ev));
    }
  });

  it("keeps every golden frame structurally aligned with the lists above", () => {
    const files = readdirSync(join(dir, "golden")).filter((f) => f.endsWith(".jsonl") && f !== "invalid.jsonl");
    expect(files.length).toBeGreaterThan(0);
    const seenOps = new Set<string>();
    const seenEvents = new Set<string>();
    for (const file of files) {
      for (const frame of goldenLines(file)) {
        expect(frame.v).toBe(1);
        if (frame.t === "req") {
          expect(TRANSPORT_REQUEST_OPS as readonly string[]).toContain(frame.op as string);
          seenOps.add(frame.op as string);
        }
        if (frame.t === "evt") {
          expect(TRANSPORT_EVENT_NAMES as readonly string[]).toContain(frame.ev as string);
          expect(frame.ack).toBe(transportEventRequiresAck(frame.ev as never));
          seenEvents.add(frame.ev as string);
          if (frame.ev === "pairing.code") {
            expect(typeof (frame.data as { expiresAt?: unknown }).expiresAt).toBe("number");
          }
        }
        if (frame.t === "res" && frame.ok === false) {
          const code = (frame.error as { code: string }).code;
          expect(TRANSPORT_ERROR_CODES as readonly string[]).toContain(code);
        }
      }
    }
    // The golden set must exercise the minimum vertical slice (DM text and group with LID).
    for (const op of ["connect", "status", "pair", "sendText", "setTyping", "markRead", "groupInfo", "downloadMedia"]) {
      expect(seenOps.has(op)).toBe(true);
    }
    for (const ev of [
      "message",
      "receipt",
      "undecryptable",
      "pairing.qr",
      "pairing.code",
      "connection",
      "group_update",
    ]) {
      expect(seenEvents.has(ev)).toBe(true);
    }
  });

  it("keeps the negative corpus non-empty so the Go validation test has something to reject", () => {
    expect(goldenLines("invalid.jsonl").length).toBeGreaterThanOrEqual(8);
  });
});

describe("transportSendMediaProblem mirrors validateSendMedia of the sidecar", () => {
  const ok = { kind: "image", path: "/srv/out/foto.png", mimeType: "image/png" };

  it("accepts the arguments of every kind that the sidecar accepts", () => {
    for (const args of [
      { ...ok, caption: "x" },
      { ...ok, kind: "video", mimeType: "video/mp4", caption: "x" },
      { ...ok, kind: "audio", mimeType: "audio/mpeg" },
      { ...ok, kind: "voice", mimeType: "audio/ogg" },
      { ...ok, kind: "sticker", mimeType: "image/webp" },
      { ...ok, kind: "document", mimeType: "application/pdf", caption: "x", fileName: "a.pdf" },
    ]) {
      expect(transportSendMediaProblem(args)).toBeUndefined();
    }
  });

  it.each([
    [{ kind: "gif" }, "kind must be"],
    [{ path: "relative.png" }, "path must be absolute"],
    [{ mimeType: "png" }, "mimeType must look like type/subtype"],
    [{ mimeType: "a/" + "b".repeat(126) }, "mimeType must look like type/subtype"],
    [{ caption: "c".repeat(65_537) }, "caption is at most 65536"],
    [{ kind: "document", fileName: "n".repeat(256) }, "fileName at most 255"],
    [{ kind: "audio", caption: "x" }, "a audio carries no caption"],
    [{ kind: "voice", caption: "x" }, "a voice carries no caption"],
    [{ kind: "sticker", caption: "x" }, "a sticker carries no caption"],
    [{ kind: "image", fileName: "a.png" }, "fileName only applies to a document"],
    [{ clientId: "c".repeat(65) }, "clientId is at most 64"],
  ])("refuses %j", (overrides, reason) => {
    expect(transportSendMediaProblem({ ...ok, ...overrides })).toContain(reason);
  });

  it("counts characters, not bytes, like the sidecar", () => {
    expect(transportSendMediaProblem({ ...ok, caption: "ã".repeat(65_536) })).toBeUndefined();
    expect(transportSendMediaProblem({ ...ok, kind: "document", fileName: "é".repeat(255) })).toBeUndefined();
  });
});
