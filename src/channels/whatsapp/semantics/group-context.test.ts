import { afterAll, beforeEach, describe, expect, it, mock } from "bun:test";

// Copies: the namespace is mutated in place by mock.module.
const actualContactsModule = { ...(await import("../../../contacts.js")) };

const contextCalls: Array<Record<string, unknown>> = [];
mock.module("../../../contacts.js", () => ({
  ...actualContactsModule,
  getContactName: (id: string) => (id === "5511999990001" ? "Alice" : null),
  buildMentionedContactPromptContexts: mock((input: Record<string, unknown>) => {
    contextCalls.push(input);
    return [{ displayName: "Contato", summaryLines: ["resumo"] }];
  }),
}));

const { buildInboundGroupContext } = await import("./group-context.js");

afterAll(() => {
  mock.module("../../../contacts.js", () => actualContactsModule);
});

beforeEach(() => {
  contextCalls.length = 0;
});

const base = { channel: "whatsapp", instanceId: "instance-1" };

describe("buildInboundGroupContext", () => {
  it("prefers the transport name and members over the payload", () => {
    const context = buildInboundGroupContext({
      ...base,
      isGroup: true,
      rawPayload: { participants: ["5511999990002@s.whatsapp.net"] },
      rawGroupName: "Do payload",
      transportName: "Do transporte",
      transportMembers: ["Alice (admin)"],
    });
    expect(context.groupName).toBe("Do transporte");
    expect(context.groupMembers).toEqual(["Alice (admin)"]);
  });

  it("falls back to the payload name and members when the transport has none", () => {
    const context = buildInboundGroupContext({
      ...base,
      isGroup: true,
      rawPayload: { participants: ["5511999990001@s.whatsapp.net", "5511999990002@s.whatsapp.net"] },
      rawGroupName: "Do payload",
      transportName: null,
      transportMembers: undefined,
    });
    expect(context.groupName).toBe("Do payload");
    expect(context.groupMembers).toEqual(["Alice", "5511999990002"]);
  });

  it("has no members when nobody names them, and no name when nothing does", () => {
    const context = buildInboundGroupContext({ ...base, isGroup: true, rawPayload: {}, rawGroupName: undefined });
    expect(context.groupName).toBeUndefined();
    expect(context.groupMembers).toBeUndefined();
  });

  it("builds the mentioned-contact context from the mention targets of a group", () => {
    const context = buildInboundGroupContext({
      ...base,
      isGroup: true,
      rawPayload: { mentionedContacts: [{ jid: "5511999990002@s.whatsapp.net", name: "Bruno" }] },
      rawGroupName: undefined,
    });
    expect(context.mentionedContactsContext).toHaveLength(1);
    expect(contextCalls[0]).toEqual({
      channel: "whatsapp",
      instanceId: "instance-1",
      mentions: [{ id: "5511999990002@s.whatsapp.net", displayName: "Bruno" }],
    });
  });

  it("gives a dm no group context: no payload members, no mention context, only what the transport passes", () => {
    const context = buildInboundGroupContext({
      ...base,
      isGroup: false,
      rawPayload: { participants: ["5511999990002@s.whatsapp.net"], mentionedJids: ["5511999990002@s.whatsapp.net"] },
      rawGroupName: undefined,
    });
    expect(context).toEqual({ groupName: undefined, groupMembers: undefined, mentionedContactsContext: [] });
    expect(contextCalls).toHaveLength(0);
  });
});
