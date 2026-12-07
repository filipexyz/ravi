import { describe, expect, it } from "bun:test";
import type { PlatformIdentity } from "../../contacts.js";
import {
  carryOwnerSlackIdentity,
  OWNER_SAME_WORKSPACE_LINK_REASON,
  type OwnerIdentityCarryDeps,
} from "./owner-identity-carry.js";

const TEAM = "T0OWNERWS";
const OTHER_TEAM = "T0OTHERWS";
const OWNER = "c_owner";
const USER = "U0OWNER01";

function identity(overrides: Partial<PlatformIdentity>): PlatformIdentity {
  return {
    id: "pi_1",
    ownerType: "contact",
    ownerId: OWNER,
    channel: "slack",
    instanceId: "first-slack",
    platformUserId: USER,
    normalizedPlatformUserId: USER,
    platformDisplayName: null,
    avatarUrl: null,
    profileData: null,
    isPrimary: true,
    confidence: 1,
    linkedBy: null,
    linkReason: null,
    firstSeenAt: null,
    lastSeenAt: null,
    createdAt: "",
    updatedAt: "",
    ...overrides,
  };
}

function setup(overrides: Partial<OwnerIdentityCarryDeps> = {}) {
  const links: Array<{ contactId: string; instanceId?: string; reason?: string | null }> = [];
  const deps: OwnerIdentityCarryDeps = {
    ownerPresence: () => ({ kind: "owner", ownerContactIds: [OWNER], blockedOwnerCount: 0 }),
    teamOf: (instanceId) => (instanceId === "first-slack" ? TEAM : instanceId === "other-ws" ? OTHER_TEAM : null),
    identitiesOf: () => [identity({})],
    resolveIdentity: () => null,
    contactExists: () => true,
    link: ((contactId: string, input: { instanceId?: string; reason?: string | null }) => {
      links.push({ contactId, instanceId: input.instanceId, reason: input.reason });
      return {} as never;
    }) as OwnerIdentityCarryDeps["link"],
    ...overrides,
  };
  return { deps, links };
}

const base = {
  instanceId: "new-slack",
  instanceAliases: ["new-slack", "uuid-new"],
  platformUserId: USER,
  localTeamId: TEAM,
  senderTeamId: TEAM,
};

describe("carryOwnerSlackIdentity", () => {
  it("links the owner's identity on a new instance of the same workspace", () => {
    const { deps, links } = setup();
    expect(carryOwnerSlackIdentity(base, deps)).toEqual({ linked: true, contactId: OWNER });
    expect(links).toEqual([{ contactId: OWNER, instanceId: "new-slack", reason: OWNER_SAME_WORKSPACE_LINK_REASON }]);
  });

  it("never links when the receiving workspace is unknown", () => {
    const { deps, links } = setup();
    expect(carryOwnerSlackIdentity({ ...base, localTeamId: undefined }, deps)).toEqual({
      linked: false,
      reason: "local_team_unknown",
    });
    expect(links).toEqual([]);
  });

  it("never links when Slack does not say the sender's workspace", () => {
    const { deps, links } = setup();
    expect(carryOwnerSlackIdentity({ ...base, senderTeamId: null }, deps).linked).toBe(false);
    expect(links).toEqual([]);
  });

  it("never links a sender from another workspace (Slack Connect), even with the owner's user id", () => {
    const { deps, links } = setup();
    expect(carryOwnerSlackIdentity({ ...base, senderTeamId: OTHER_TEAM }, deps)).toEqual({
      linked: false,
      reason: "sender_other_workspace",
    });
    expect(links).toEqual([]);
  });

  it("never links when the owner's identity is from an instance of another workspace", () => {
    const { deps, links } = setup({ identitiesOf: () => [identity({ instanceId: "other-ws" })] });
    expect(carryOwnerSlackIdentity(base, deps)).toEqual({ linked: false, reason: "no_owner_identity_in_workspace" });
    expect(links).toEqual([]);
  });

  it("never treats the receiving instance's own aliases or the legacy empty scope as proof", () => {
    const { deps, links } = setup({
      identitiesOf: () => [identity({ instanceId: "uuid-new" }), identity({ instanceId: "" })],
      teamOf: () => TEAM,
    });
    expect(carryOwnerSlackIdentity(base, deps)).toEqual({ linked: false, reason: "no_owner_identity_in_workspace" });
    expect(links).toEqual([]);
  });

  it("never links a non-owner: only identities of owner contacts are candidates", () => {
    const { deps, links } = setup({ identitiesOf: () => [] });
    expect(carryOwnerSlackIdentity(base, deps).linked).toBe(false);
    expect(links).toEqual([]);
  });

  it("does nothing when the owner set is unreadable or empty", () => {
    for (const presence of [
      { kind: "unreadable" as const, cause: "x" },
      { kind: "no_owner" as const, blockedOwnerCount: 0 },
    ]) {
      const { deps, links } = setup({ ownerPresence: () => presence });
      expect(carryOwnerSlackIdentity(base, deps)).toEqual({ linked: false, reason: "owner_unknown" });
      expect(links).toEqual([]);
    }
  });

  it("never links when two owner contacts claim the same user id", () => {
    const { deps, links } = setup({
      ownerPresence: () => ({ kind: "owner", ownerContactIds: [OWNER, "c_owner2"], blockedOwnerCount: 0 }),
      identitiesOf: () => [identity({}), identity({ id: "pi_2", ownerId: "c_owner2" })],
    });
    expect(carryOwnerSlackIdentity(base, deps)).toEqual({ linked: false, reason: "ambiguous_owner" });
    expect(links).toEqual([]);
  });

  it("never links when the same user id is also recorded as another (non-owner) contact in this workspace", () => {
    const { deps, links } = setup({
      identitiesOf: () => [identity({}), identity({ id: "pi_3", ownerId: "c_someone_else" })],
    });
    expect(carryOwnerSlackIdentity(base, deps)).toEqual({ linked: false, reason: "ambiguous_owner" });
    expect(links).toEqual([]);
  });

  it("never moves an identity that already belongs to someone else on this instance", () => {
    const { deps, links } = setup({
      resolveIdentity: () => identity({ instanceId: "new-slack", ownerId: "c_stranger" }),
    });
    expect(carryOwnerSlackIdentity(base, deps)).toEqual({ linked: false, reason: "identity_taken" });
    expect(links).toEqual([]);
  });

  it("reports linked without writing when the owner already owns the identity here", () => {
    const { deps, links } = setup({ resolveIdentity: () => identity({ instanceId: "new-slack" }) });
    expect(carryOwnerSlackIdentity(base, deps)).toEqual({ linked: true, contactId: OWNER });
    expect(links).toEqual([]);
  });

  it("leaves the DM held when the link fails", () => {
    const { deps } = setup({
      link: (() => {
        throw new Error("db");
      }) as OwnerIdentityCarryDeps["link"],
    });
    expect(carryOwnerSlackIdentity(base, deps)).toEqual({ linked: false, reason: "link_failed" });
  });

  it("leaves the DM held, without throwing, when a read of its proof fails", () => {
    const boom = () => {
      throw new Error("db");
    };
    for (const override of [
      { ownerPresence: boom },
      { identitiesOf: boom },
      { teamOf: boom },
      { resolveIdentity: boom },
      { contactExists: boom },
    ] as Partial<OwnerIdentityCarryDeps>[]) {
      const { deps, links } = setup(override);
      expect(carryOwnerSlackIdentity(base, deps)).toEqual({ linked: false, reason: "proof_unavailable" });
      expect(links).toEqual([]);
    }
  });

  it("never links when the event names another workspace than the receiving one", () => {
    const { deps, links } = setup();
    expect(carryOwnerSlackIdentity({ ...base, eventTeamIds: [OTHER_TEAM] }, deps)).toEqual({
      linked: false,
      reason: "sender_other_workspace",
    });
    expect(carryOwnerSlackIdentity({ ...base, eventTeamIds: [null, TEAM] }, deps)).toEqual({
      linked: true,
      contactId: OWNER,
    });
    expect(links).toHaveLength(1);
  });
});
