import { describe, expect, it } from "bun:test";
import type { PlatformIdentity } from "../../../contacts.js";
import { buildSourceActor, resolveEffectiveActor } from "./inbound-ledger.js";

const base = {
  canonicalChatId: "chat_1",
  senderPhone: "5511999990001",
  normalizedSenderId: "5511999990001",
  instanceId: "instance-1",
  accountId: "main",
  provenance: { source: "omni.message.received", eventId: "evt-1" },
};

function identity(ownerType: "contact" | "agent", ownerId: string): PlatformIdentity {
  return {
    id: `pi_${ownerId}`,
    ownerType,
    ownerId,
    channel: "whatsapp",
    instanceId: "instance-1",
    platformUserId: "5511999990001",
    normalizedPlatformUserId: "5511999990001",
    confidence: 1,
  } as unknown as PlatformIdentity;
}

describe("buildSourceActor", () => {
  it("is an agent when the provider says the linked account sent it, even without an identity", () => {
    const actor = buildSourceActor({
      ...base,
      providerSelfEcho: true,
      senderPlatformIdentity: null,
      senderContact: null,
    });
    expect(actor.actorType).toBe("agent");
    expect(actor.actorAgentId).toBeUndefined();
  });

  it("is the agent that owns the platform identity", () => {
    const actor = buildSourceActor({
      ...base,
      providerSelfEcho: false,
      senderPlatformIdentity: identity("agent", "main"),
      senderContact: null,
    });
    expect(actor.actorType).toBe("agent");
    expect(actor.actorAgentId).toBe("main");
    expect(actor.sourceActorMetadata).toMatchObject({
      canonicalChatId: "chat_1",
      actorType: "agent",
      actorAgentId: "main",
      platformIdentityId: "pi_main",
      identityConfidence: 1,
      identityProvenance: {
        source: "omni.message.received",
        eventId: "evt-1",
        instanceId: "instance-1",
        accountId: "main",
        platformIdentityId: "pi_main",
        ownerType: "agent",
        ownerId: "main",
      },
    });
  });

  it("is a contact when a contact is known, and carries its id", () => {
    const actor = buildSourceActor({
      ...base,
      providerSelfEcho: false,
      senderPlatformIdentity: identity("contact", "contact_1"),
      senderContact: { id: "contact_1" } as never,
    });
    expect(actor.actorType).toBe("contact");
    expect(actor.sourceActorMetadata.contactId).toBe("contact_1");
    expect(actor.sourceActorMetadata.rawSenderId).toBe("5511999990001");
  });

  it("is unknown without identity or contact, and leaves out identity fields", () => {
    const actor = buildSourceActor({
      ...base,
      providerSelfEcho: false,
      senderPlatformIdentity: null,
      senderContact: null,
    });
    expect(actor.actorType).toBe("unknown");
    expect(actor.sourceActorMetadata).not.toHaveProperty("platformIdentityId");
    expect(actor.sourceActorMetadata.identityProvenance).toEqual({
      source: "omni.message.received",
      eventId: "evt-1",
      instanceId: "instance-1",
      accountId: "main",
    });
  });
});

describe("resolveEffectiveActor", () => {
  const source = {
    actorType: "contact" as const,
    actorAgentId: undefined,
    senderContact: { id: "contact_1" } as never,
    senderPlatformIdentity: identity("contact", "contact_1"),
    senderPhone: "5511999990001",
    normalizedSenderId: "5511999990001",
  };

  it("keeps the source actor when the message is not an edit", () => {
    const effective = resolveEffectiveActor({
      ...source,
      effectiveActorMetadata: { canonicalChatId: "chat_1" } as never,
    });
    expect(effective).toEqual({
      actorType: "contact",
      actorAgentId: undefined,
      contactId: "contact_1",
      platformIdentityId: "pi_contact_1",
      rawSenderId: "5511999990001",
      normalizedSenderId: "5511999990001",
    });
  });

  it("takes the original author of an edited message", () => {
    const effective = resolveEffectiveActor({
      ...source,
      effectiveActorMetadata: {
        canonicalChatId: "chat_1",
        actorType: "agent",
        actorAgentId: "main",
        platformIdentityId: "pi_agent",
        rawSenderId: "agent-raw",
        normalizedSenderId: "agent-norm",
      } as never,
    });
    expect(effective).toEqual({
      actorType: "agent",
      actorAgentId: "main",
      contactId: undefined,
      platformIdentityId: "pi_agent",
      rawSenderId: "agent-raw",
      normalizedSenderId: "agent-norm",
    });
  });
  it("keeps the inherited contact over the contact that sent the edit", () => {
    const effective = resolveEffectiveActor({
      ...source,
      senderContact: { id: "contact_editor" } as never,
      senderPlatformIdentity: identity("contact", "contact_editor"),
      effectiveActorMetadata: {
        canonicalChatId: "chat_1",
        actorType: "contact",
        contactId: "contact_author",
        platformIdentityId: "pi_author",
        rawSenderId: "author-raw",
        normalizedSenderId: "author-norm",
      } as never,
    });
    expect(effective).toEqual({
      actorType: "contact",
      actorAgentId: undefined,
      contactId: "contact_author",
      platformIdentityId: "pi_author",
      rawSenderId: "author-raw",
      normalizedSenderId: "author-norm",
    });
  });

  it("falls back to the source agent when the effective actor is an agent without an id", () => {
    const effective = resolveEffectiveActor({
      ...source,
      actorType: "agent",
      actorAgentId: "main",
      senderContact: null,
      senderPlatformIdentity: identity("agent", "main"),
      effectiveActorMetadata: { canonicalChatId: "chat_1", actorType: "agent" } as never,
    });
    expect(effective.actorType).toBe("agent");
    expect(effective.actorAgentId).toBe("main");
    expect(effective.contactId).toBeUndefined();
  });

  it("never invents a contact id for an unknown actor", () => {
    const effective = resolveEffectiveActor({
      ...source,
      actorType: "unknown",
      senderContact: { id: "contact_1" } as never,
      effectiveActorMetadata: { canonicalChatId: "chat_1", actorType: "unknown" } as never,
    });
    expect(effective.actorType).toBe("unknown");
    expect(effective.contactId).toBeUndefined();
  });
});
