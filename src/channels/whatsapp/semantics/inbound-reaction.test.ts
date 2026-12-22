import { afterAll, beforeEach, describe, expect, it, mock } from "bun:test";

// Copies: the namespace is mutated in place by mock.module.
const actualRouterDbModule = { ...(await import("../../../router/router-db.js")) };
const actualContactsModule = { ...(await import("../../../contacts.js")) };

let chat: { id: string } | null = { id: "chat_1" };
let writeError: Error | null = null;
const findChatMock = mock((_input: unknown) => chat);
const writes: Array<Record<string, unknown>> = [];

mock.module("../../../router/router-db.js", () => ({
  ...actualRouterDbModule,
  dbFindChat: findChatMock,
  dbUpsertChatMessage: mock((input: Record<string, unknown>) => {
    if (writeError) throw writeError;
    writes.push(input);
  }),
}));
mock.module("../../../contacts.js", () => ({
  ...actualContactsModule,
  resolvePlatformIdentity: () => null,
  resolveAgentPlatformIdentity: () => null,
  getContact: (ref: string) => (ref === "5511999990001" ? { id: "contact_a" } : null),
}));

const { reactionDedupKey, reactionTimestampMs, recordInboundReaction } = await import("./inbound-reaction.js");

afterAll(() => {
  mock.module("../../../router/router-db.js", () => actualRouterDbModule);
  mock.module("../../../contacts.js", () => actualContactsModule);
});

const input = {
  channel: "whatsapp",
  instanceId: "instance-1",
  accountId: "main",
  chatId: "120363000000000001@g.us",
  from: "5511999990001:12@s.whatsapp.net",
  senderId: "5511999990001",
  messageId: "m-1",
  emoji: "👍",
  reactionTs: 1790000000000,
  provenance: {
    source: "omni.reaction.received",
    eventId: "evt-1",
    subject: "reaction.received.x.y",
    channelType: "whatsapp-baileys",
  },
};

beforeEach(() => {
  chat = { id: "chat_1" };
  writeError = null;
  writes.length = 0;
  findChatMock.mockClear();
});

describe("reactionTimestampMs and reactionDedupKey", () => {
  it("converts seconds to milliseconds and leaves milliseconds alone", () => {
    expect(reactionTimestampMs(1790000000)).toBe(1790000000000);
    expect(reactionTimestampMs(1790000000000)).toBe(1790000000000);
    expect(reactionTimestampMs(1e12)).toBe(1e15);
    expect(reactionTimestampMs(1e12 + 1)).toBe(1e12 + 1);
  });

  it("keys a reaction by message, emoji and sender", () => {
    expect(reactionDedupKey("m-1", "👍", "55")).toBe("m-1:👍:55");
    expect(reactionDedupKey("m-1", "👍", "55")).not.toBe(reactionDedupKey("m-1", "❤️", "55"));
  });
});

describe("recordInboundReaction", () => {
  it("writes a reaction row with a deterministic id for a known contact", () => {
    recordInboundReaction(input);
    expect(findChatMock.mock.calls[0]?.[0]).toEqual({
      channel: "whatsapp",
      instanceId: "instance-1",
      platformChatId: input.chatId,
    });
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({
      chatId: "chat_1",
      providerMessageId: "reaction:m-1:👍:5511999990001",
      rawChatId: input.chatId,
      rawSenderId: input.from,
      normalizedSenderId: "5511999990001",
      actorType: "contact",
      contactId: "contact_a",
      agentId: null,
      messageType: "reaction",
      content: { type: "reaction", targetMessageId: "m-1", emoji: "👍", senderId: "5511999990001" },
      rawProvenance: {
        source: "omni.reaction.received",
        eventId: "evt-1",
        subject: "reaction.received.x.y",
        channelType: "whatsapp-baileys",
        instanceId: "instance-1",
        accountId: "main",
        chatId: input.chatId,
        from: input.from,
      },
      providerTimestamp: 1790000000000,
    });
  });

  it("records an unknown sender without a contact id", () => {
    recordInboundReaction({ ...input, senderId: "stranger", from: "stranger@lid" });
    expect(writes[0]).toMatchObject({ actorType: "unknown", contactId: null, agentId: null });
  });

  it("writes nothing when the chat was never seen", () => {
    chat = null;
    recordInboundReaction(input);
    expect(writes).toHaveLength(0);
  });

  it("never throws when the write fails", () => {
    writeError = new Error("ledger down");
    expect(() => recordInboundReaction(input)).not.toThrow();
    expect(writes).toHaveLength(0);
  });
});
