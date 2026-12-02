import { describe, expect, it } from "bun:test";
import { describeTurnActingFor, formatTurnActingFor, readTurnActingFor } from "./turn-acting-for.js";

const askOrigin = {
  protocol: "ravi.runtime.turn-origin",
  schemaVersion: 1,
  producer: "session-relay",
  action: "ask",
  principal: { type: "agent", id: "nba-pm" },
  session: { key: "agent:nba-pm:whatsapp:jarvis:group:g1", name: "nba-oraculo" },
  callerContextId: "ctx_caller",
};

describe("describeTurnActingFor", () => {
  it("describes the NBA relay: the person, verified as a human request, through the ask", () => {
    // The metadata the NBA host recorded for the relayed turn (turn_mx59cpj7_jgb53q), trimmed.
    const actingFor = describeTurnActingFor({
      actorPrincipal: "contact:e590283abe97",
      actorResolution: "resolved",
      actorDisplayName: "R M",
      turnOrigin: askOrigin,
      humanRequest: { callerContextId: "ctx_caller", originContextId: "ctx_caller" },
      ownerAuthority: "contact:e590283abe97",
    });
    expect(actingFor).toEqual({
      principal: "contact:e590283abe97",
      displayName: "R M",
      verifiedBy: "human_request",
      relay: { action: "ask", fromSession: "nba-oraculo", fromAgent: "nba-pm" },
      originContextId: "ctx_caller",
      ownerAuthority: true,
    });
    expect(formatTurnActingFor(actingFor!)).toBe(
      'actingFor=contact:e590283abe97 "R M" verifiedBy=human_request via=ask from nba-oraculo origin=ctx_caller ownerAuthority=true',
    );
  });

  it("never names a person for a relay the resolver did not verify", () => {
    // A relayed turn whose actor is still a contact but has no verified human request
    // can only be a person credential (a paired device or a call).
    expect(
      describeTurnActingFor({ actorPrincipal: "contact:c1", actorResolution: "resolved", turnOrigin: askOrigin })
        ?.verifiedBy,
    ).toBe("person_credential");
    // The relaying agent acts.
    expect(
      describeTurnActingFor({ actorPrincipal: "agent:nba-pm", actorResolution: "resolved", turnOrigin: askOrigin }),
    ).toEqual({
      principal: "agent:nba-pm",
      verifiedBy: "relay",
      relay: { action: "ask", fromSession: "nba-oraculo", fromAgent: "nba-pm" },
    });
    // An owner marker for someone else is not this actor's.
    expect(
      describeTurnActingFor({
        actorPrincipal: "contact:c1",
        actorResolution: "resolved",
        ownerAuthority: "contact:owner",
      })?.ownerAuthority,
    ).toBeUndefined();
  });

  it("describes nothing when the context resolved no actor", () => {
    expect(describeTurnActingFor(undefined)).toBeNull();
    expect(describeTurnActingFor({ actorPrincipal: "unknown", actorResolution: "not_applicable" })).toBeNull();
    expect(describeTurnActingFor({ actorPrincipal: "contact:c1", actorResolution: "missing_contact" })).toBeNull();
    expect(describeTurnActingFor({ actorPrincipal: "contact:", actorResolution: "resolved" })).toBeNull();
  });

  it("reads automation", () => {
    expect(
      describeTurnActingFor({ actorPrincipal: "automation:cron:j1", actorResolution: "resolved" })?.verifiedBy,
    ).toBe("automation");
  });

  it("calls a contact a channel sender only through a platform identity of that contact", () => {
    const platformActor = {
      actorType: "contact",
      contactId: "c1",
      channel: "slack",
      platformIdentityId: "pi_c1",
      identityProvenance: { source: "platform_identities" },
    };
    expect(
      describeTurnActingFor({ actorPrincipal: "contact:c1", actorResolution: "resolved", actor: platformActor }),
    ).toEqual({ principal: "contact:c1", verifiedBy: "channel_sender" });
    // The same contact with no platform identity behind it (a producer supplied it): never "verified".
    for (const actor of [
      undefined,
      { ...platformActor, platformIdentityId: undefined },
      { ...platformActor, platformIdentityId: "  " },
      { ...platformActor, channel: undefined },
      { ...platformActor, contactId: "someone-else" },
      { ...platformActor, actorType: "agent" },
    ]) {
      expect(
        describeTurnActingFor({ actorPrincipal: "contact:c1", actorResolution: "resolved", actor })?.verifiedBy,
      ).toBe("unverified");
    }
    // channelId (the context's own field) counts as the channel too.
    expect(
      describeTurnActingFor({
        actorPrincipal: "contact:c1",
        actorResolution: "resolved",
        actor: { ...platformActor, channel: undefined, channelId: "whatsapp" },
      })?.verifiedBy,
    ).toBe("channel_sender");
  });
});

describe("readTurnActingFor", () => {
  it("round-trips what the trace stored and ignores rows from before the field", () => {
    const stored = describeTurnActingFor({
      actorPrincipal: "contact:c1",
      actorResolution: "resolved",
      turnOrigin: askOrigin,
      humanRequest: { originContextId: "ctx_o" },
    });
    expect(readTurnActingFor(JSON.parse(JSON.stringify(stored)))).toEqual(stored);
    expect(readTurnActingFor(null)).toBeNull();
    expect(readTurnActingFor(undefined)).toBeNull();
    expect(readTurnActingFor({ principal: "contact:c1", verifiedBy: "trust_me" })).toBeNull();
    expect(readTurnActingFor({ principal: "contact:c1", verifiedBy: "unverified" })?.verifiedBy).toBe("unverified");
    expect(readTurnActingFor({ principal: "someone", verifiedBy: "relay" })).toBeNull();
  });
});
