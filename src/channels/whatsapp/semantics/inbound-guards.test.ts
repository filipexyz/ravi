import { describe, expect, it } from "bun:test";
import { cloudChatInterceptInput, inboundDedupKey, linkingDirectMessage } from "./inbound-guards.js";

describe("inboundDedupKey", () => {
  it("keys a provider message by instance, chat and provider id", () => {
    expect(inboundDedupKey({ instanceId: "i1", chatJid: "123@g.us", externalId: "m1", isEdit: false })).toBe(
      "i1:123@g.us:m1",
    );
  });

  it("has no key for an edit or for a message without a provider id", () => {
    expect(inboundDedupKey({ instanceId: "i1", chatJid: "c", externalId: "m1", isEdit: true })).toBeUndefined();
    expect(inboundDedupKey({ instanceId: "i1", chatJid: "c", externalId: "", isEdit: false })).toBeUndefined();
  });
});

describe("linkingDirectMessage", () => {
  const base = {
    channel: "whatsapp",
    isGroup: false,
    threadId: undefined,
    isEdit: false,
    actorType: "contact",
    contactId: "contact_1",
    accountId: "main",
    chatJid: "5511999990001@s.whatsapp.net",
    routePattern: "5511999990001",
    platformUserId: "5511999990001",
    platformIdentityId: "pi_1",
    rawPayload: { pushName: "Alice" },
  };

  it("shapes the private message of a known contact", () => {
    expect(linkingDirectMessage(base)).toEqual({
      contactId: "contact_1",
      channel: "whatsapp",
      accountId: "main",
      chatId: "5511999990001@s.whatsapp.net",
      routePattern: "5511999990001",
      platformUserId: "5511999990001",
      platformIdentityId: "pi_1",
      displayName: "Alice",
    });
  });

  it("is not a private link message in a group, a thread, an edit, another channel or from a non-contact", () => {
    expect(linkingDirectMessage({ ...base, isGroup: true })).toBeNull();
    expect(linkingDirectMessage({ ...base, threadId: "t1" })).toBeNull();
    expect(linkingDirectMessage({ ...base, isEdit: true })).toBeNull();
    expect(linkingDirectMessage({ ...base, channel: "slack" })).toBeNull();
    expect(linkingDirectMessage({ ...base, actorType: "unknown" })).toBeNull();
    expect(linkingDirectMessage({ ...base, contactId: undefined })).toBeNull();
  });

  it("defaults missing identity and display name to null", () => {
    expect(linkingDirectMessage({ ...base, platformIdentityId: undefined, rawPayload: {} })).toMatchObject({
      platformIdentityId: null,
      displayName: null,
    });
  });
});

describe("cloudChatInterceptInput", () => {
  const base = {
    channel: "whatsapp",
    accountId: "main",
    instanceId: "i1",
    chatJid: "123@g.us",
    isGroup: true,
    isEdit: false,
    actorType: "contact",
    contactId: "contact_1",
    text: "aprovar 123",
    replyToId: undefined,
  };

  it("carries a contact's message to the cloud chat check", () => {
    expect(cloudChatInterceptInput(base)).toEqual({
      channel: "whatsapp",
      accountId: "main",
      instanceId: "i1",
      chatId: "123@g.us",
      isGroup: true,
      contactId: "contact_1",
      text: "aprovar 123",
      replyToId: null,
    });
  });

  it("does not check an edit, an agent or a message without a contact", () => {
    expect(cloudChatInterceptInput({ ...base, isEdit: true })).toBeNull();
    expect(cloudChatInterceptInput({ ...base, actorType: "agent" })).toBeNull();
    expect(cloudChatInterceptInput({ ...base, contactId: undefined })).toBeNull();
  });

  it("sends an empty text for a media-only message", () => {
    expect(cloudChatInterceptInput({ ...base, text: undefined })?.text).toBe("");
  });
});
