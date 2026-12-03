import { describe, expect, it } from "bun:test";
import { NOT_HELD_REASONS, recordHeldOutcomes } from "./held-recorder.js";
import { acceptEvent, rejectEventByPolicy, retryEvent, type WhatsAppTransportEvent } from "./transport/port.js";

function event(overrides: Partial<WhatsAppTransportEvent> = {}): WhatsAppTransportEvent {
  return { eventId: "ev-1", key: "stanza-1", name: "message", at: 1, ack: true, data: {}, ...overrides };
}

function registry() {
  const calls: Array<[string, string, string | undefined]> = [];
  return {
    calls,
    held: (key: string, reason: string | undefined) => {
      calls.push(["held", key, reason]);
    },
    released: (key: string) => {
      calls.push(["released", key, undefined]);
    },
  };
}

describe("recordHeldOutcomes", () => {
  it("a retry is a held message, keyed by the redelivery key, with its reason", async () => {
    const reg = registry();
    const outcome = await recordHeldOutcomes(async () => retryEvent("native_media_unsupported"), reg)(event());
    expect(outcome).toEqual(retryEvent("native_media_unsupported"));
    expect(reg.calls).toEqual([["held", "stanza-1", "native_media_unsupported"]]);
  });

  it("a stanza without a redelivery key is held by its event id", async () => {
    const reg = registry();
    await recordHeldOutcomes(async () => retryEvent("ingress_failed"), reg)(event({ key: undefined }));
    expect(reg.calls).toEqual([["held", "ev-1", "ingress_failed"]]);
  });

  it("a transient wait is not a held message", async () => {
    for (const reason of NOT_HELD_REASONS) {
      const reg = registry();
      await recordHeldOutcomes(async () => retryEvent(reason), reg)(event());
      expect(reg.calls).toEqual([]);
    }
  });

  it("accepted and rejected release the message", async () => {
    const reg = registry();
    await recordHeldOutcomes(async () => acceptEvent(), reg)(event());
    await recordHeldOutcomes(async () => rejectEventByPolicy("blocked_sender"), reg)(event({ key: "stanza-2" }));
    expect(reg.calls).toEqual([
      ["released", "stanza-1", undefined],
      ["released", "stanza-2", undefined],
    ]);
  });

  it("a handler that throws is held as handler_error and the error still reaches the transport", async () => {
    const reg = registry();
    const wrapped = recordHeldOutcomes(async () => {
      throw new Error("boom");
    }, reg);
    await expect(wrapped(event())).rejects.toThrow("boom");
    expect(reg.calls).toEqual([["held", "stanza-1", "handler_error"]]);
  });

  it("events without an ack and abstentions change nothing", async () => {
    const reg = registry();
    await recordHeldOutcomes(async () => retryEvent("x"), reg)(event({ ack: false }));
    await recordHeldOutcomes(async () => undefined, reg)(event());
    expect(reg.calls).toEqual([]);
  });
});
