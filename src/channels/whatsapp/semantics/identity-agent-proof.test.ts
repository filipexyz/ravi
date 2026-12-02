import { describe, expect, it } from "bun:test";
import type { PlatformIdentity } from "../../../contacts.js";
import {
  findForeignAgentIdentity,
  isForeignAgentIdentity,
  resolveSenderPlatformIdentity,
  type PlatformIdentityLookups,
  type SenderIdentityInput,
} from "./identity.js";

// Fake ids only (public repo).
const PERSON = "5500000000401";

function identity(overrides: Partial<PlatformIdentity>): PlatformIdentity {
  return {
    id: "pi_x",
    ownerType: "agent",
    ownerId: "omni-agent",
    channel: "whatsapp",
    instanceId: "other-instance",
    platformUserId: PERSON,
    normalizedPlatformUserId: PERSON,
    platformDisplayName: null,
    avatarUrl: null,
    profileData: null,
    isPrimary: true,
    confidence: 1,
    linkedBy: "omni_instance_connected",
    linkReason: null,
    firstSeenAt: null,
    lastSeenAt: null,
    createdAt: "2026-12-02T00:00:00Z",
    updatedAt: "2026-12-02T00:00:00Z",
    ...overrides,
  };
}

function lookups(table: {
  instance?: Record<string, PlatformIdentity>;
  agent?: PlatformIdentity | null;
  phone?: PlatformIdentity | null;
}): PlatformIdentityLookups {
  return {
    resolvePlatformIdentity: ((input: { channel: string; instanceId?: string | null; platformUserId: string }) => {
      if (input.channel === "phone") return table.phone ?? null;
      return table.instance?.[`${input.instanceId}|${input.platformUserId}`] ?? null;
    }) as PlatformIdentityLookups["resolvePlatformIdentity"],
    resolveAgentPlatformIdentity: (() =>
      table.agent ?? null) as PlatformIdentityLookups["resolveAgentPlatformIdentity"],
  };
}

const input = (overrides: Partial<SenderIdentityInput> = {}): SenderIdentityInput => ({
  channel: "whatsapp",
  instanceId: "line",
  normalizedSenderId: PERSON,
  rawSenderId: PERSON,
  rawProviderSenderId: `${PERSON}@s.whatsapp.net`,
  ...overrides,
});

const personPhone = identity({
  id: "pi_phone",
  ownerType: "contact",
  ownerId: "contact_1",
  channel: "phone",
  instanceId: "",
});

describe("sender identity: an agent identity another instance registered needs Ravi's send record", () => {
  it("is not the sender without the proof: the person's identity after it is", () => {
    const result = resolveSenderPlatformIdentity(
      input({ foreignAgentProof: () => false }),
      lookups({ agent: identity({}), phone: personPhone }),
    );
    expect(result?.id).toBe("pi_phone");
  });

  it("is the sender with the proof", () => {
    const result = resolveSenderPlatformIdentity(
      input({ foreignAgentProof: () => true }),
      lookups({ agent: identity({}), phone: personPhone }),
    );
    expect(result?.ownerType).toBe("agent");
  });

  it("decides by the number alone when the caller gives no proof (the Omni consumer, a group)", () => {
    const result = resolveSenderPlatformIdentity(input(), lookups({ agent: identity({}), phone: personPhone }));
    expect(result?.ownerType).toBe("agent");
  });

  it("keeps an agent identity of the receiving instance and of the legacy empty scope, proof or not", () => {
    const own = identity({ id: "pi_own", instanceId: "line" });
    expect(
      resolveSenderPlatformIdentity(
        input({ foreignAgentProof: () => false }),
        lookups({ instance: { [`line|${PERSON}`]: own } }),
      )?.id,
    ).toBe("pi_own");
    const legacy = identity({ id: "pi_legacy", instanceId: "" });
    expect(
      resolveSenderPlatformIdentity(input({ foreignAgentProof: () => false }), lookups({ agent: legacy }))?.id,
    ).toBe("pi_legacy");
  });

  it("asks for the proof only when an agent identity of another instance was found", () => {
    let asked = 0;
    resolveSenderPlatformIdentity(
      input({
        foreignAgentProof: () => {
          asked += 1;
          return false;
        },
      }),
      lookups({ phone: personPhone }),
    );
    expect(asked).toBe(0);
  });
});

describe("findForeignAgentIdentity", () => {
  it("finds the other instance's agent identity the cross-instance step would take", () => {
    expect(findForeignAgentIdentity(input(), lookups({ agent: identity({}) }))?.id).toBe("pi_x");
  });

  it("is null when the receiving instance already knows the sender, or the identity is not another instance's", () => {
    const known = identity({ id: "pi_known", ownerType: "contact", ownerId: "contact_1", instanceId: "line" });
    expect(
      findForeignAgentIdentity(input(), lookups({ instance: { [`line|${PERSON}`]: known }, agent: identity({}) })),
    ).toBeNull();
    expect(findForeignAgentIdentity(input(), lookups({ agent: identity({ instanceId: "" }) }))).toBeNull();
    expect(findForeignAgentIdentity(input(), lookups({}))).toBeNull();
  });

  it("only an agent's identity of a named other instance is foreign", () => {
    expect(isForeignAgentIdentity(identity({}), "line")).toBe(true);
    expect(isForeignAgentIdentity(identity({ instanceId: "line" }), "line")).toBe(false);
    expect(isForeignAgentIdentity(identity({ instanceId: "" }), "line")).toBe(false);
    expect(isForeignAgentIdentity(identity({ ownerType: "contact" }), "line")).toBe(false);
  });
});
