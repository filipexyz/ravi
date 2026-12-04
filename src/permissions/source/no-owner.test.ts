import { describe, expect, it } from "bun:test";
import { createLocalPermissionSource } from "./local.js";
import {
  DEFAULT_NO_OWNER_GRACE_DAYS,
  NO_OWNER_CLOSE_DM_SETTING,
  NO_OWNER_GRACE_DAYS_SETTING,
  NO_OWNER_SINCE_SETTING,
  decideNoOwnerDm,
  noOwnerCloseEnabled,
  noOwnerNotice,
  observeNoOwner,
  readOwnerPresence,
} from "./no-owner.js";

const DAY = 24 * 60 * 60 * 1000;
type OwnerRow = { id: string; status?: string | null };

/** A local permission source whose owner contacts are whatever the test says (or fail to read). */
function sourceOf(contacts: () => OwnerRow[]) {
  return {
    source: createLocalPermissionSource({
      turnAuthority: () => ({ today: [], ceiling: [] }),
      ownerContacts: contacts,
    }),
  };
}

const NOW = Date.UTC(2026, 11, 3, 12, 0, 0);

function memory(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  return {
    store,
    getSetting: (key: string) => store.get(key) ?? null,
    setSetting: (key: string, value: string) => {
      store.set(key, value);
    },
  };
}

describe("readOwnerPresence", () => {
  it("counts a pending owner: an owner who was not approved yet is never 'no owner'", () => {
    const presence = readOwnerPresence({ ...sourceOf(() => [{ id: "c1", status: "pending" }]) });
    expect(presence).toEqual({ kind: "owner", ownerContactIds: ["c1"], blockedOwnerCount: 0 });
  });

  it("does not count a blocked owner", () => {
    expect(readOwnerPresence({ ...sourceOf(() => [{ id: "c1", status: "blocked" }]) })).toEqual({
      kind: "no_owner",
      blockedOwnerCount: 1,
    });
  });

  it("no tagged contact is no owner", () => {
    expect(readOwnerPresence({ ...sourceOf(() => []) })).toEqual({ kind: "no_owner", blockedOwnerCount: 0 });
  });

  it("an unreadable owner set is unknown, never 'no owner' and never 'owner'", () => {
    const presence = readOwnerPresence({
      ...sourceOf(() => {
        throw new Error("db locked");
      }),
    });
    expect(presence.kind).toBe("unreadable");
  });
});

describe("observeNoOwner", () => {
  it("starts the clock the first time there is no owner and keeps the start on later readings", () => {
    const mem = memory();
    const first = observeNoOwner({ ...mem, ...sourceOf(() => []), now: () => NOW });
    expect(first.kind).toBe("no_owner");
    expect(mem.store.get(NO_OWNER_SINCE_SETTING)).toBe(String(NOW));

    const later = observeNoOwner({ ...mem, ...sourceOf(() => []), now: () => NOW + 3 * DAY });
    expect(later.kind === "no_owner" && later.since).toBe(NOW);
    expect(later.kind === "no_owner" && later.daysLeft).toBe(DEFAULT_NO_OWNER_GRACE_DAYS - 3);
    expect(later.kind === "no_owner" && later.graceExpired).toBe(false);
  });

  it("the grace period ends exactly at the configured number of days", () => {
    const mem = memory({ [NO_OWNER_SINCE_SETTING]: String(NOW), [NO_OWNER_GRACE_DAYS_SETTING]: "7" });
    const before = observeNoOwner({ ...mem, ...sourceOf(() => []), now: () => NOW + 7 * DAY - 1 });
    const at = observeNoOwner({ ...mem, ...sourceOf(() => []), now: () => NOW + 7 * DAY });
    expect(before.kind === "no_owner" && before.graceExpired).toBe(false);
    expect(at.kind === "no_owner" && at.graceExpired).toBe(true);
    expect(at.kind === "no_owner" && at.daysLeft).toBe(0);
  });

  it("a bad grace value is the default: a typo can neither close the door at once nor postpone it for good", () => {
    for (const bad of ["0", "-3", "abc", "", "1.5", "9999"]) {
      const mem = memory({ [NO_OWNER_SINCE_SETTING]: String(NOW), [NO_OWNER_GRACE_DAYS_SETTING]: bad });
      const state = observeNoOwner({ ...mem, ...sourceOf(() => []), now: () => NOW });
      expect(state.kind === "no_owner" && state.graceDays).toBe(DEFAULT_NO_OWNER_GRACE_DAYS);
    }
  });

  it("clears the clock when an owner appears, so a later loss starts a fresh grace period", () => {
    const mem = memory({ [NO_OWNER_SINCE_SETTING]: String(NOW - 20 * DAY) });
    const withOwner = observeNoOwner({
      ...mem,
      ...sourceOf(() => [{ id: "c1", status: "allowed" }]),
      now: () => NOW,
    });
    expect(withOwner.kind).toBe("owner");
    expect(mem.store.get(NO_OWNER_SINCE_SETTING)).toBe("");

    const lost = observeNoOwner({ ...mem, ...sourceOf(() => []), now: () => NOW + DAY });
    expect(lost.kind === "no_owner" && lost.graceExpired).toBe(false);
    expect(lost.kind === "no_owner" && lost.since).toBe(NOW + DAY);
  });

  it("an unreadable owner set neither starts nor clears the clock", () => {
    const mem = memory({ [NO_OWNER_SINCE_SETTING]: String(NOW - DAY) });
    const state = observeNoOwner({
      ...mem,
      ...sourceOf(() => {
        throw new Error("db locked");
      }),
      now: () => NOW,
    });
    expect(state.kind).toBe("unknown");
    expect(mem.store.get(NO_OWNER_SINCE_SETTING)).toBe(String(NOW - DAY));
  });

  it("a clock in the future (a wrong host time) is ignored and restarted, never read as a short grace period", () => {
    const mem = memory({ [NO_OWNER_SINCE_SETTING]: String(NOW + 400 * DAY) });
    const state = observeNoOwner({ ...mem, ...sourceOf(() => []), now: () => NOW });
    expect(state.kind === "no_owner" && state.since).toBe(NOW);
  });

  it("a failed write does not throw: the reading still answers, with the longer grace period", () => {
    const state = observeNoOwner({
      ...sourceOf(() => []),
      getSetting: () => null,
      setSetting: () => {
        throw new Error("read-only db");
      },
      now: () => NOW,
    });
    expect(state.kind).toBe("no_owner");
    expect(state.kind === "no_owner" && state.graceExpired).toBe(false);
  });
});

describe("noOwnerNotice", () => {
  it("says what is wrong, how long it can wait and what to do", () => {
    const state = observeNoOwner({ ...memory(), ...sourceOf(() => []), now: () => NOW });
    if (state.kind !== "no_owner") throw new Error("expected no_owner");
    const text = noOwnerNotice(state);
    expect(text).toContain("no owner");
    expect(text).toContain("ravi owner claim");
    expect(text).toContain("14 day(s) left");
  });

  it("after the grace period it says it ended", () => {
    const mem = memory({ [NO_OWNER_SINCE_SETTING]: String(NOW - 20 * DAY) });
    const state = observeNoOwner({ ...mem, ...sourceOf(() => []), now: () => NOW });
    if (state.kind !== "no_owner") throw new Error("expected no_owner");
    expect(noOwnerNotice(state)).toContain("grace period ended");
  });
});

describe("the owner question goes through the permission source", () => {
  it("a source with no owner contacts wired says unknown, never 'no owner'", () => {
    const bare = createLocalPermissionSource({ turnAuthority: () => ({ today: [], ceiling: [] }) });
    expect(readOwnerPresence({ source: bare }).kind).toBe("unreadable");
  });

  it("with only blocked owners the notice says there is no USABLE owner and how to unblock, not that DMs land in the operator session", () => {
    const mem = memory();
    const state = observeNoOwner({ ...mem, ...sourceOf(() => [{ id: "c1", status: "blocked" }]), now: () => NOW });
    if (state.kind !== "no_owner") throw new Error("expected no_owner");
    expect(state.blockedOwnerCount).toBe(1);
    const text = noOwnerNotice(state);
    expect(text).toContain("no usable owner");
    expect(text).toContain("blocked");
    expect(text).not.toContain("lands in the operator's own agent session");
  });

  it("counts a pending owner next to blocked ones as an owner", () => {
    const presence = readOwnerPresence({
      ...sourceOf(() => [
        { id: "c1", status: "blocked" },
        { id: "c2", status: "pending" },
      ]),
    });
    expect(presence).toEqual({ kind: "owner", ownerContactIds: ["c2"], blockedOwnerCount: 1 });
  });
});

describe("closing the DM of an installation with no owner", () => {
  it("only the exact value `on` switches it on; anything else, an unreadable switch included, is off", () => {
    for (const value of ["on", " on "]) expect(noOwnerCloseEnabled(() => value)).toBe(true);
    for (const value of ["", "off", "ON", "true", "1", "yes", null])
      expect(noOwnerCloseEnabled(() => value)).toBe(false);
    expect(
      noOwnerCloseEnabled(() => {
        throw new Error("db locked");
      }),
    ).toBe(false);
  });

  it("with the switch off nothing is read and no clock is touched", () => {
    let writes = 0;
    const decision = decideNoOwnerDm({
      ...sourceOf(() => []),
      getSetting: () => null,
      setSetting: () => {
        writes += 1;
      },
      now: () => NOW + 400 * DAY,
    });
    expect(decision).toEqual({ closed: false, why: "switch_off" });
    expect(writes).toBe(0);
  });

  it("with the switch on it stays open during the grace period and closes exactly when it ends", () => {
    const mem = memory({ [NO_OWNER_CLOSE_DM_SETTING]: "on", [NO_OWNER_SINCE_SETTING]: String(NOW) });
    const open = decideNoOwnerDm({ ...mem, ...sourceOf(() => []), now: () => NOW + 14 * DAY - 1 });
    const closed = decideNoOwnerDm({ ...mem, ...sourceOf(() => []), now: () => NOW + 14 * DAY });
    expect(open).toEqual({ closed: false, why: "in_grace" });
    expect(closed).toMatchObject({ closed: true });
  });

  it("an owner of any non-blocked status, or an unreadable owner set, never closes it", () => {
    const mem = memory({ [NO_OWNER_CLOSE_DM_SETTING]: "on", [NO_OWNER_SINCE_SETTING]: String(NOW - 30 * DAY) });
    expect(decideNoOwnerDm({ ...mem, ...sourceOf(() => [{ id: "c1", status: "pending" }]), now: () => NOW })).toEqual({
      closed: false,
      why: "has_owner",
    });
    expect(
      decideNoOwnerDm({
        ...mem,
        ...sourceOf(() => {
          throw new Error("db locked");
        }),
        now: () => NOW,
      }),
    ).toEqual({ closed: false, why: "unknown" });
  });

  it("a blocked-only owner set is no usable owner: it closes after the grace period like no owner at all", () => {
    const mem = memory({ [NO_OWNER_CLOSE_DM_SETTING]: "on", [NO_OWNER_SINCE_SETTING]: String(NOW - 30 * DAY) });
    expect(
      decideNoOwnerDm({ ...mem, ...sourceOf(() => [{ id: "c1", status: "blocked" }]), now: () => NOW }),
    ).toMatchObject({ closed: true });
  });
});

describe("the message path writes nothing (the DM guard asks decideNoOwnerDm for every DM)", () => {
  it("never starts the clock: with no recorded clock the grace period counts as just started, so nothing closes", () => {
    const writes: string[] = [];
    const decision = decideNoOwnerDm({
      ...sourceOf(() => []),
      closeEnabled: () => true,
      getSetting: () => null,
      setSetting: (key) => {
        writes.push(key);
      },
      now: () => NOW,
    });
    expect(decision).toEqual({ closed: false, why: "in_grace" });
    expect(writes).toEqual([]);
  });

  it("never clears the clock either, and a closed decision does not write", () => {
    const writes: string[] = [];
    const base = {
      closeEnabled: () => true,
      setSetting: (key: string) => {
        writes.push(key);
      },
      now: () => NOW,
    };
    expect(
      decideNoOwnerDm({
        ...base,
        ...sourceOf(() => [{ id: "c1", status: "allowed" }]),
        getSetting: (key) => (key === NO_OWNER_SINCE_SETTING ? String(NOW - DAY) : null),
      }),
    ).toEqual({ closed: false, why: "has_owner" });
    expect(
      decideNoOwnerDm({
        ...base,
        ...sourceOf(() => []),
        getSetting: (key) => (key === NO_OWNER_SINCE_SETTING ? String(NOW - 30 * DAY) : null),
      }).closed,
    ).toBe(true);
    expect(writes).toEqual([]);
  });

  it("uses the reading the caller already made instead of asking the source again", () => {
    let asked = 0;
    const source = {
      source: createLocalPermissionSource({
        turnAuthority: () => ({ today: [], ceiling: [] }),
        ownerContacts: () => {
          asked += 1;
          return [];
        },
      }),
    };
    const decision = decideNoOwnerDm({
      ...source,
      presence: { kind: "no_owner", blockedOwnerCount: 0 },
      closeEnabled: () => true,
      getSetting: (key) => (key === NO_OWNER_SINCE_SETTING ? String(NOW - 30 * DAY) : null),
      now: () => NOW,
    });
    expect(decision.closed).toBe(true);
    expect(asked).toBe(0);
  });
});
