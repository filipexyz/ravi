import { describe, expect, it } from "bun:test";
import { resolveActorPrincipal, resolveActorResolution, resolveSurfacePrincipal } from "./turn-actor.js";

describe("who acted and where, read from the message metadata of a turn", () => {
  it("names the actor by its kind, and nothing when the metadata names none", () => {
    expect(resolveActorPrincipal({ actorType: "contact", contactId: "c1" })).toEqual({
      subjectType: "contact",
      subjectId: "c1",
    });
    expect(resolveActorPrincipal({ actorType: "agent", actorAgentId: "a1" })).toEqual({
      subjectType: "agent",
      subjectId: "a1",
    });
    expect(resolveActorPrincipal({ actorType: "automation", automationId: "j1" })).toEqual({
      subjectType: "automation",
      subjectId: "j1",
    });
    // The kind and the id must agree: an id of another kind names no one.
    expect(resolveActorPrincipal({ actorType: "contact", actorAgentId: "a1", automationId: "j1" })).toBeNull();
    expect(resolveActorPrincipal({ actorType: "contact" })).toBeNull();
    expect(resolveActorPrincipal({ actorType: "system", contactId: "c1" })).toBeNull();
    expect(resolveActorPrincipal(undefined)).toBeNull();
  });

  it("reads the chat as the canonical id first, the platform id as a fallback, and a non-string id as none", () => {
    expect(resolveSurfacePrincipal({ canonicalChatId: "chat_1", chatId: "120363@g.us" })).toEqual({
      subjectType: "chat",
      subjectId: "chat_1",
    });
    expect(resolveSurfacePrincipal({ chatId: "120363@g.us" })).toEqual({
      subjectType: "chat",
      subjectId: "120363@g.us",
    });
    expect(resolveSurfacePrincipal({ chatId: 42 })).toBeNull();
    expect(resolveSurfacePrincipal({})).toBeNull();
    expect(resolveSurfacePrincipal(undefined)).toBeNull();
  });

  it("resolves when an actor is named; otherwise it fails closed only when the producer supplied an external surface", () => {
    const person = { subjectType: "contact", subjectId: "c1" };
    expect(resolveActorResolution(person, { promptHasExternalSurface: false, actorHasExternalSurface: false })).toBe(
      "resolved",
    );
    expect(resolveActorResolution(null, { promptHasExternalSurface: true, actorHasExternalSurface: true })).toBe(
      "missing_contact",
    );
    // Either fact alone is not enough: the surface must come from the producer AND be external for the actor.
    expect(resolveActorResolution(null, { promptHasExternalSurface: true, actorHasExternalSurface: false })).toBe(
      "not_applicable",
    );
    expect(resolveActorResolution(null, { promptHasExternalSurface: false, actorHasExternalSurface: true })).toBe(
      "not_applicable",
    );
    expect(resolveActorResolution(null, { promptHasExternalSurface: false, actorHasExternalSurface: false })).toBe(
      "not_applicable",
    );
  });
});
