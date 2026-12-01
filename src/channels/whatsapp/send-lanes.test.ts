import { describe, expect, it } from "bun:test";
import { ChatSendLanes, type SendLaneTimers } from "./send-lanes.js";
import { WhatsAppTransportError } from "./transport/port.js";

const CHAT = "5500000000001@s.whatsapp.net";
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** Timers moved by hand, with a clock the block expiry reads. */
class ManualTimers implements SendLaneTimers {
  private clock = 0;
  private seq = 0;
  private readonly tasks = new Map<number, { at: number; run: () => void }>();

  setTimeout(callback: () => void, ms: number): unknown {
    const id = ++this.seq;
    this.tasks.set(id, { at: this.clock + ms, run: callback });
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.tasks.delete(handle as number);
  }

  now(): number {
    return this.clock;
  }

  async advance(ms: number): Promise<void> {
    const target = this.clock + ms;
    for (;;) {
      const due = [...this.tasks.entries()]
        .filter(([, task]) => task.at <= target)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      this.tasks.delete(due[0]);
      this.clock = due[1].at;
      due[1].run();
      await settle();
    }
    this.clock = target;
    await settle();
  }
}

const refused = (code = "rate_limited") => new WhatsAppTransportError(code, "refused", true);

function lanesFor(timers: ManualTimers) {
  return new ChatSendLanes({ timers, initialDelayMs: 100, maxDelayMs: 100, maxHoldMs: 250, blockTtlMs: 1_000 });
}

/** Runs `key` against a send that is always refused, until its hold is spent. Returns the final error. */
async function spendHold(lanes: ChatSendLanes, timers: ManualTimers, key: string, options = {}) {
  const request = lanes.run(CHAT, key, () => Promise.reject(refused()), options).catch((error) => error);
  await settle();
  await timers.advance(250);
  return request;
}

describe("ChatSendLanes block after a spent hold", () => {
  it("blocks the chat for every other key until the refused one goes out", async () => {
    const timers = new ManualTimers();
    const lanes = lanesFor(timers);

    expect(await spendHold(lanes, timers, "A")).toMatchObject({ code: "rate_limited" });
    expect(lanes.blockedChats).toBe(1);
    await expect(lanes.run(CHAT, "B", async () => "sent")).rejects.toMatchObject({
      code: "chat_blocked",
      retryable: true,
    });

    expect(await lanes.run(CHAT, "A", async () => "sent")).toBe("sent");
    expect(lanes.blockedChats).toBe(0);
    expect(await lanes.run(CHAT, "B", async () => "sent")).toBe("sent");
  });

  it("does not block when the request opts out, because nobody will redeliver its key", async () => {
    const timers = new ManualTimers();
    const lanes = lanesFor(timers);

    expect(await spendHold(lanes, timers, "A", { blockOnSpentHold: false })).toMatchObject({ code: "rate_limited" });

    expect(lanes.blockedChats).toBe(0);
    expect(await lanes.run(CHAT, "B", async () => "sent")).toBe("sent");
  });

  it("holds the driver's own send_limited like a rate_limited", async () => {
    const timers = new ManualTimers();
    const lanes = lanesFor(timers);
    let open = false;
    const gated = () => (open ? Promise.resolve("sent") : Promise.reject(refused("send_limited")));

    const first = lanes.run(CHAT, "A", gated).catch((error) => error);
    await settle();
    await timers.advance(250);
    expect(await first).toMatchObject({ code: "send_limited" });
    await expect(lanes.run(CHAT, "B", async () => "sent")).rejects.toMatchObject({ code: "chat_blocked" });

    open = true;
    expect(await lanes.run(CHAT, "A", gated)).toBe("sent");
  });

  it("lets a chat go after the block expires", async () => {
    const timers = new ManualTimers();
    const lanes = lanesFor(timers);
    await spendHold(lanes, timers, "A");

    await timers.advance(900);
    expect(lanes.blockedChats).toBe(1);
    await timers.advance(200);

    expect(lanes.blockedChats).toBe(0);
    expect(await lanes.run(CHAT, "B", async () => "sent")).toBe("sent");
  });

  it("drops the expired blocks of other chats when a new block is added, so the map does not grow", async () => {
    const timers = new ManualTimers();
    const lanes = lanesFor(timers);
    const other = "5500000000003@s.whatsapp.net";
    await spendHold(lanes, timers, "A");
    expect(lanes.trackedBlocks).toBe(1);

    await timers.advance(1_100);
    const request = lanes.run(other, "C", () => Promise.reject(refused())).catch((error) => error);
    await settle();
    await timers.advance(250);
    expect(await request).toMatchObject({ code: "rate_limited" });

    // The block of the first chat expired and went away; only the new one is held.
    expect(lanes.trackedBlocks).toBe(1);
    expect(lanes.blockedChats).toBe(1);
  });

  it("keeps other chats free", async () => {
    const timers = new ManualTimers();
    const lanes = lanesFor(timers);
    await spendHold(lanes, timers, "A");

    expect(await lanes.run("5500000000002@s.whatsapp.net", "B", async () => "sent")).toBe("sent");
  });
});
