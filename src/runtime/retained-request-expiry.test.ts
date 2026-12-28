import { describe, expect, it } from "bun:test";
import { formatRetainedRequestExpiredNotice, notifyRetainedRequestExpired } from "./retained-request-expiry.js";

const SOURCE = { channel: "slack", accountId: "ravi-slack", chatId: "C0EXPIRE" };

describe("notifyRetainedRequestExpired", () => {
  it("emits the expiry event and tells a person once, with the receipt and the cause", async () => {
    const emitted: Array<{ topic: string; payload: Record<string, unknown> }> = [];
    const result = await notifyRetainedRequestExpired(
      async (topic, payload) => {
        emitted.push({ topic, payload });
      },
      { sessionName: "main", prompt: { prompt: "mergeia", source: SOURCE }, receipt: "r1", cause: "credential" },
    );
    expect(result).toEqual({ notified: true });
    expect(emitted.map((item) => item.topic)).toEqual(["ravi.session.main.runtime", "ravi.session.main.response"]);
    expect(emitted[0]!.payload).toMatchObject({ type: "dispatch.resume_expired", receipt: "r1", cause: "credential" });
    expect(emitted[1]!.payload).toMatchObject({
      response: formatRetainedRequestExpiredNotice("r1", "credential"),
      target: SOURCE,
      _emitId: "credential-expired:r1",
    });
  });

  it("still records each expiry when a sibling already notified the same chat", async () => {
    const topics: string[] = [];
    const result = await notifyRetainedRequestExpired(
      async (topic) => {
        topics.push(topic);
      },
      {
        sessionName: "main",
        prompt: { prompt: "held", source: SOURCE },
        receipt: "sibling",
        cause: "credential",
        suppressNotice: true,
      },
    );
    expect(result.notified).toBe(false);
    expect(topics).toEqual(["ravi.session.main.runtime"]);
  });

  it("reports not notified when the notice could not be sent, so the caller can tell the chat again", async () => {
    const result = await notifyRetainedRequestExpired(
      async (topic) => {
        if (topic.endsWith(".response")) throw new Error("nats down");
      },
      { sessionName: "main", prompt: { prompt: "mergeia", source: SOURCE }, receipt: "r2", cause: "credential" },
    );
    expect(result).toEqual({ notified: false });
  });

  it("tells nobody for an automation turn", async () => {
    const topics: string[] = [];
    const result = await notifyRetainedRequestExpired(
      async (topic) => {
        topics.push(topic);
      },
      {
        sessionName: "main",
        prompt: { prompt: "cron", source: SOURCE, _cron: true },
        receipt: "r3",
        cause: "capacity",
      },
    );
    expect(result).toEqual({ notified: false });
    expect(topics).toEqual(["ravi.session.main.runtime"]);
  });

  it("keeps the capacity notice text of #1036", () => {
    expect(formatRetainedRequestExpiredNotice("r4", "capacity")).toBe(
      "Seu pedido salvo (recibo r4) não pôde ser retomado a tempo por falta de capacidade. Se ainda precisar, envie de novo.",
    );
  });
});
