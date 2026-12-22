import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { loadRouterConfig } from "../../router/config.js";
import { dbGetChannel, dbUpdateChannel, dbUpsertChannel } from "../../router/router-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { nativeOwnsMessage } from "../account-resolution.js";
import type { NativeChannelDriverRuntime } from "../native/driver.js";
import type { NativeChannelDriverHostLease } from "../native/host.js";
import { createWhatsAppNativeChannelDriver } from "./driver.js";
import { FakeWhatsAppTransport } from "./transport/fake.js";

/**
 * The switch from the reference path (Omni) to the native channel, end to end with the real router database, the real
 * ownership rule on both sides and the fake transport. The Omni side is the one call its consumer makes at its gate
 * (`nativeOwnsMessage` on the stored config); the native side is the driver, which reads the row at every message.
 * Every message must end with exactly one owner: nothing lost, nothing answered twice.
 */

const CHAT = "5511900000001@s.whatsapp.net";
const ACCOUNT = "main";

const lease: NativeChannelDriverHostLease = {
  host: {
    ingress: async () => {
      throw new Error("unused");
    },
    interrupt: async () => {
      throw new Error("unused");
    },
    readback: async () => {
      throw new Error("unused");
    },
    registerOutputSink: () => () => {},
    registerRuntimeEventSink: () => () => {},
  },
  dispose() {},
};

let stateDir: string | null = null;
let clock = 0;
const realNow = Date.now;

function at<T>(ms: number, run: () => T): T {
  clock = ms;
  return run();
}

describe("handover from the reference path to the native channel", () => {
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-whatsapp-handover-");
    clock = 0;
    // `mode_since` is stamped with `Date.now()` when the mode changes: the test owns the clock.
    Date.now = () => clock;
  });

  afterEach(async () => {
    Date.now = realNow;
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  async function startDriver() {
    const fake = new FakeWhatsAppTransport({ now: () => 2_000 });
    const nativeTook: string[] = [];
    const nativeOnlyRecorded: string[] = [];
    const driver = createWhatsAppNativeChannelDriver({
      createTransport: () => fake,
      now: () => clock,
      inbound: {
        dispatcher: {
          dispatch: async (input) => {
            nativeTook.push(input.externalId);
            return { status: "accepted" };
          },
        },
        shadowSink: { record: (observation) => void nativeOnlyRecorded.push(observation.messageId) },
        deps: {
          resolveInboundChat: (() => ({
            canonicalChat: { id: "chat_1" },
            senderPlatformIdentity: null,
            senderContact: null,
          })) as never,
          recordInboundLedger: (() => ({ canonicalMessageId: "cm_test" })) as never,
        },
        guardEffects: { answerLinkingDm: async () => false, interceptCloudChat: async () => false },
      },
    });
    const runtime = (await driver.createRuntime({
      // The runtime starts from the row as it was stored at the time; the live reads take over after that.
      channel: dbGetChannel(ACCOUNT) as never,
      host: lease.host,
    })) as NativeChannelDriverRuntime;
    await runtime.start();
    const deliver = (messageId: string, timestamp: number, ingestMode: "realtime" | "history_sync" = "realtime") =>
      fake.emit("message", {
        chat: CHAT,
        messageId,
        timestamp,
        sender: { jid: CHAT },
        isGroup: false,
        isFromMe: false,
        addressingMode: "pn",
        ingestMode,
        body: { type: "text", text: "oi" },
      });
    return { runtime, deliver, nativeTook, nativeOnlyRecorded };
  }

  /** What the Omni consumer does at its gate for the same message. */
  function omniKeeps(timestamp: number): boolean {
    return !nativeOwnsMessage(loadRouterConfig(), "whatsapp", ACCOUNT, timestamp, clock);
  }

  it("gives every message exactly one owner across shadow, active and back, with no restart", async () => {
    at(1_000, () => dbUpsertChannel({ name: ACCOUNT, provider: "whatsapp", mode: "shadow" }));
    const { runtime, deliver, nativeTook, nativeOnlyRecorded } = await startDriver();
    const omniHandled: string[] = [];
    const seen: string[] = [];

    // Both paths receive every message once, each from its own connection to the same number.
    async function message(
      id: string,
      sentAt: number,
      arrivesAt: number,
      ingest: "realtime" | "history_sync" = "realtime",
    ) {
      clock = arrivesAt;
      seen.push(id);
      expect(await deliver(id, sentAt, ingest)).toEqual({ status: "accepted" });
      if (omniKeeps(sentAt)) omniHandled.push(id);
    }
    // The sidecar redelivers a message the native side already took; the Omni does not see it again.
    async function nativeRedelivery(id: string, sentAt: number, arrivesAt: number) {
      clock = arrivesAt;
      expect(await deliver(id, sentAt)).toEqual({ status: "accepted" });
    }

    // Shadow: the Omni answers, the native side only records.
    await message("S1", 2_000, 2_000);
    await message("S2", 3_000, 3_001);

    // The switch: `ravi channels set main mode active` at 5_000. No runner restart.
    at(5_000, () => dbUpdateChannel(ACCOUNT, { mode: "active" }));

    // Sent before the switch but arriving after it (slow delivery, redelivery, history sync): still the Omni's.
    await message("LATE-1", 4_999, 5_100);
    await message("HIST-1", 1_500, 5_200, "history_sync");
    // Sent at and after the switch: the native channel's.
    await message("A1", 5_000, 5_300);
    await message("A2", 6_000, 6_001);

    // The way back at 8_000: new messages are the Omni's again; one the native took is not taken twice.
    at(8_000, () => dbUpdateChannel(ACCOUNT, { mode: "shadow" }));
    await message("B1", 8_500, 8_501);
    await nativeRedelivery("A2", 6_000, 8_600); // after the way back, a redelivery is not taken a second time

    // Every distinct message has exactly one owner: the Omni handled it or the native dispatched it, never both, never neither.
    const distinct = [...new Set(seen)];
    for (const id of distinct) {
      const byOmni = omniHandled.filter((handled) => handled === id).length > 0;
      const byNative = nativeTook.includes(id);
      expect(byOmni !== byNative).toBe(true);
    }
    expect(omniHandled).toEqual(["S1", "S2", "LATE-1", "HIST-1", "B1"]);
    expect(nativeTook).toEqual(["A1", "A2"]);
    // The native side recorded what was not its own (the comparison material of the shadow report).
    expect(nativeOnlyRecorded).toEqual(["S1", "S2", "LATE-1", "HIST-1", "B1", "A2"]);
    await runtime.stop();
  });
});
