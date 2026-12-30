import { describe, expect, it } from "bun:test";
import { CHAT_GRANTS_AUTHORIZATION_MODE } from "./hold.js";
import { mediaTargetLockedToTurnChat } from "./media-target-hold.js";

const turn = (metadata: Record<string, unknown>, capabilities: string[] = []) => ({
  metadata,
  capabilities: capabilities.map((value) => {
    const [permission, objectType, objectId] = value.split(":");
    return { permission: permission!, objectType: objectType!, objectId: objectId! };
  }),
});

describe("who may send media only to the turn's own chat", () => {
  it("holds a contact's turn and a relay a contact's turn produced", () => {
    expect(mediaTargetLockedToTurnChat(turn({ actorPrincipal: "contact:person-1" }))).toBe(true);
    expect(
      mediaTargetLockedToTurnChat(
        turn({
          actorPrincipal: "agent:a",
          relayNarrowing: true,
          relayCallerUnrestricted: true,
          relayCallerContactId: "person-1",
        }),
      ),
    ).toBe(true);
  });

  it("holds a turn confined to the session workspace, with or without a contact principal", () => {
    expect(mediaTargetLockedToTurnChat(turn({ actorPrincipal: "agent:a", relayNarrowing: true }))).toBe(true);
    expect(mediaTargetLockedToTurnChat(turn({}, ["deny_execute:executable:*"]))).toBe(true);
    expect(mediaTargetLockedToTurnChat(turn({ actorAuthorizationMode: CHAT_GRANTS_AUTHORIZATION_MODE }))).toBe(true);
  });

  it("does not hold the owner acting with the owner's authority, nor that owner's relay", () => {
    expect(
      mediaTargetLockedToTurnChat(turn({ actorPrincipal: "contact:owner-1", ownerAuthority: "contact:owner-1" })),
    ).toBe(false);
    expect(
      mediaTargetLockedToTurnChat(
        turn({
          actorPrincipal: "agent:a",
          relayNarrowing: true,
          relayCallerUnrestricted: true,
          relayCallerContactId: "owner-1",
          ownerAuthority: "contact:owner-1",
        }),
      ),
    ).toBe(false);
  });

  it("holds a contact whose turn carries another person's owner authority", () => {
    expect(
      mediaTargetLockedToTurnChat(turn({ actorPrincipal: "contact:person-1", ownerAuthority: "contact:owner-1" })),
    ).toBe(true);
  });

  it("does not hold a turn no person is behind, nor a missing context", () => {
    expect(mediaTargetLockedToTurnChat(turn({ actorPrincipal: "agent:a" }))).toBe(false);
    expect(mediaTargetLockedToTurnChat(undefined)).toBe(false);
  });
});
