import { describe, expect, it } from "bun:test";
import { TRANSPORT_MAX_LINE_BYTES } from "../protocol/transport.v1.js";
import { encodeFrame, JsonLineFramer, parseFrame } from "./framing.js";
import { WhatsAppTransportError } from "./port.js";

describe("JsonLineFramer", () => {
  it("splits chunks into lines and keeps a partial line for the next chunk", () => {
    const framer = new JsonLineFramer();

    expect(framer.push('{"a":1}\n{"b"')).toEqual({ lines: ['{"a":1}'], oversize: 0 });
    expect(framer.push(':2}\n\n{"c":3}\n')).toEqual({ lines: ['{"b":2}', '{"c":3}'], oversize: 0 });
  });

  it("does not break a multi-byte character split between two chunks", () => {
    const framer = new JsonLineFramer();
    const bytes = Buffer.from('{"text":"olá ✓"}\n', "utf8");
    const cut = bytes.indexOf(0xe2) + 1; // inside the 3-byte check mark

    expect(framer.push(bytes.subarray(0, cut)).lines).toEqual([]);
    expect(framer.push(bytes.subarray(cut)).lines).toEqual(['{"text":"olá ✓"}']);
  });

  it("accepts CRLF line ends", () => {
    expect(new JsonLineFramer().push('{"a":1}\r\n').lines).toEqual(['{"a":1}']);
  });

  it("drops a line over the limit, counts it, and keeps reading the next line", () => {
    const framer = new JsonLineFramer(32);

    const out = framer.push(`${"x".repeat(100)}\n{"ok":true}\n`);

    expect(out).toEqual({ lines: ['{"ok":true}'], oversize: 1 });
  });

  it("drops an oversize line that arrives across several chunks without buffering it", () => {
    const framer = new JsonLineFramer(16);

    expect(framer.push("x".repeat(10)).lines).toEqual([]);
    expect(framer.push("x".repeat(10)).lines).toEqual([]);
    const out = framer.push('yyyy\n{"ok":1}\n');

    expect(out).toEqual({ lines: ['{"ok":1}'], oversize: 1 });
  });
});

describe("parseFrame", () => {
  it("parses the frames a sidecar sends", () => {
    expect(
      parseFrame(
        JSON.stringify({
          v: 1,
          t: "hello",
          from: "sidecar",
          protocol: "ravi.whatsapp.transport",
          versions: [1],
          build: { sidecar: "0.1.0", whatsmeow: "v0", go: "go1.26.0" },
          features: ["ack_events"],
        }),
      ),
    ).toMatchObject({
      t: "hello",
      versions: [1],
      build: { sidecar: "0.1.0", go: "go1.26.0" },
      features: ["ack_events"],
    });

    expect(
      parseFrame('{"v":1,"t":"res","id":"h1","op":"status","ok":true,"result":{"state":"connected"}}'),
    ).toMatchObject({
      t: "res",
      ok: true,
      result: { state: "connected" },
    });
    expect(
      parseFrame(
        '{"v":1,"t":"res","id":"h1","op":"sendText","ok":false,"error":{"code":"rate_limited","message":"slow","retryable":true}}',
      ),
    ).toMatchObject({ ok: false, error: { code: "rate_limited", retryable: true } });
    expect(
      parseFrame('{"v":1,"t":"evt","eventId":"e1","key":"k","ev":"message","at":5,"ack":true,"data":{"chat":"c"}}'),
    ).toMatchObject({ t: "evt", eventId: "e1", key: "k", ev: "message", ack: true });
    expect(
      parseFrame('{"v":1,"t":"fatal","error":{"code":"protocol_version","message":"no","retryable":false}}'),
    ).toMatchObject({
      t: "fatal",
    });
  });

  it("passes an event name it does not know to the handlers instead of failing", () => {
    expect(
      parseFrame('{"v":1,"t":"evt","eventId":"e1","ev":"newsletter_update","at":5,"ack":false,"data":{}}'),
    ).toMatchObject({
      ev: "newsletter_update",
    });
  });

  it.each([
    ["not json", "nope"],
    ["wrong version", '{"v":2,"t":"res","id":"h1","op":"x","ok":true,"result":{}}'],
    ["unknown type", '{"v":1,"t":"mystery"}'],
    ["array", "[]"],
    ["response without ok", '{"v":1,"t":"res","id":"h1","op":"x"}'],
    ["success without result", '{"v":1,"t":"res","id":"h1","op":"x","ok":true}'],
    ["failure without error body", '{"v":1,"t":"res","id":"h1","op":"x","ok":false,"error":{"code":"x"}}'],
    ["event without data", '{"v":1,"t":"evt","eventId":"e1","ev":"message","at":1,"ack":true}'],
    ["a request from the sidecar", '{"v":1,"t":"req","id":"r","op":"connect","args":{}}'],
    ["an ack from the sidecar", '{"v":1,"t":"ack","eventId":"e","status":"accepted"}'],
    ["hello from the host", '{"v":1,"t":"hello","from":"host","protocol":"ravi.whatsapp.transport","version":1}'],
  ])("refuses %s as a protocol violation", (_name, line) => {
    expect(() => parseFrame(line)).toThrow(WhatsAppTransportError);
    try {
      parseFrame(line);
    } catch (error) {
      expect(error).toMatchObject({ code: "protocol_violation", retryable: false });
    }
  });
});

describe("encodeFrame", () => {
  it("writes one JSON line", () => {
    expect(encodeFrame({ v: 1, t: "ack", eventId: "e1", status: "accepted" })).toBe(
      '{"v":1,"t":"ack","eventId":"e1","status":"accepted"}\n',
    );
  });

  it("refuses a frame longer than the protocol allows, with a typed error", () => {
    const frame = {
      v: 1,
      t: "req",
      id: "r1",
      op: "sendText",
      args: { text: "x".repeat(TRANSPORT_MAX_LINE_BYTES) },
    } as const;

    expect(() => encodeFrame(frame)).toThrow(WhatsAppTransportError);
  });
});
