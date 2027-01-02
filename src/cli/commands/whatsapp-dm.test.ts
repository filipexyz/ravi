import { describe, expect, it } from "bun:test";
import { RequestReplyTimeoutError } from "../../utils/request-reply.js";
import { sendDmThroughGateway } from "./whatsapp-dm.js";

const input = { accountId: "main", jid: "5511999990000@s.whatsapp.net", text: "oi", displayName: "Ana" };

describe("sendDmThroughGateway", () => {
  it("reports no answer in time as uncertain, not as a failure or a sent message", async () => {
    await expect(
      sendDmThroughGateway({
        ...input,
        asJson: true,
        timeoutMs: 20,
        request: async () => {
          throw new RequestReplyTimeoutError("Request timeout (20ms) on ravi.outbound.deliver");
        },
      }),
    ).rejects.toMatchObject({
      code: "DELIVERY_UNCERTAIN",
      details: { mayHaveRun: true, retryable: false },
    });
  });

  it("lets a refusal from the gateway fail the command", async () => {
    await expect(
      sendDmThroughGateway({
        ...input,
        request: async () => {
          throw new Error("Knowledge guard unavailable: disk I/O error");
        },
      }),
    ).rejects.toThrow("Knowledge guard unavailable");
  });

  it("sends the message to the gateway and waits for it", async () => {
    const calls: unknown[][] = [];
    await sendDmThroughGateway({
      ...input,
      request: (async (...args: unknown[]) => {
        calls.push(args);
        return { success: true };
      }) as never,
    });
    expect(calls[0]?.[0]).toBe("ravi.outbound.deliver");
    expect(calls[0]?.[1]).toEqual({ channel: "whatsapp", accountId: "main", to: input.jid, text: "oi" });
  });
});
