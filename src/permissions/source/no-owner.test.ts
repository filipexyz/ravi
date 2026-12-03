import { describe, expect, it } from "bun:test";
import {
  DEFAULT_NO_OWNER_GRACE_DAYS,
  NO_OWNER_GRACE_DAYS_SETTING,
  NO_OWNER_SINCE_SETTING,
  noOwnerNotice,
  observeNoOwner,
  readOwnerPresence,
} from "./no-owner.js";

const DAY = 24 * 60 * 60 * 1000;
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
    const presence = readOwnerPresence({ ownerContacts: () => [{ id: "c1", status: "pending" }] });
    expect(presence).toEqual({ kind: "owner", ownerContactIds: ["c1"] });
  });

  it("does not count a blocked owner", () => {
    expect(readOwnerPresence({ ownerContacts: () => [{ id: "c1", status: "blocked" }] })).toEqual({ kind: "no_owner" });
  });

  it("no tagged contact is no owner", () => {
    expect(readOwnerPresence({ ownerContacts: () => [] })).toEqual({ kind: "no_owner" });
  });

  it("an unreadable owner set is unknown, never 'no owner' and never 'owner'", () => {
    const presence = readOwnerPresence({
      ownerContacts: () => {
        throw new Error("db locked");
      },
    });
    expect(presence.kind).toBe("unreadable");
  });
});

describe("observeNoOwner", () => {
  it("starts the clock the first time there is no owner and keeps the start on later readings", () => {
    const mem = memory();
    const first = observeNoOwner({ ...mem, ownerContacts: () => [], now: () => NOW });
    expect(first.kind).toBe("no_owner");
    expect(mem.store.get(NO_OWNER_SINCE_SETTING)).toBe(String(NOW));

    const later = observeNoOwner({ ...mem, ownerContacts: () => [], now: () => NOW + 3 * DAY });
    expect(later.kind === "no_owner" && later.since).toBe(NOW);
    expect(later.kind === "no_owner" && later.daysLeft).toBe(DEFAULT_NO_OWNER_GRACE_DAYS - 3);
    expect(later.kind === "no_owner" && later.graceExpired).toBe(false);
  });

  it("the grace period ends exactly at the configured number of days", () => {
    const mem = memory({ [NO_OWNER_SINCE_SETTING]: String(NOW), [NO_OWNER_GRACE_DAYS_SETTING]: "7" });
    const before = observeNoOwner({ ...mem, ownerContacts: () => [], now: () => NOW + 7 * DAY - 1 });
    const at = observeNoOwner({ ...mem, ownerContacts: () => [], now: () => NOW + 7 * DAY });
    expect(before.kind === "no_owner" && before.graceExpired).toBe(false);
    expect(at.kind === "no_owner" && at.graceExpired).toBe(true);
    expect(at.kind === "no_owner" && at.daysLeft).toBe(0);
  });

  it("a bad grace value is the default: a typo can neither close the door at once nor postpone it for good", () => {
    for (const bad of ["0", "-3", "abc", "", "1.5", "9999"]) {
      const mem = memory({ [NO_OWNER_SINCE_SETTING]: String(NOW), [NO_OWNER_GRACE_DAYS_SETTING]: bad });
      const state = observeNoOwner({ ...mem, ownerContacts: () => [], now: () => NOW });
      expect(state.kind === "no_owner" && state.graceDays).toBe(DEFAULT_NO_OWNER_GRACE_DAYS);
    }
  });

  it("clears the clock when an owner appears, so a later loss starts a fresh grace period", () => {
    const mem = memory({ [NO_OWNER_SINCE_SETTING]: String(NOW - 20 * DAY) });
    const withOwner = observeNoOwner({
      ...mem,
      ownerContacts: () => [{ id: "c1", status: "allowed" }],
      now: () => NOW,
    });
    expect(withOwner.kind).toBe("owner");
    expect(mem.store.get(NO_OWNER_SINCE_SETTING)).toBe("");

    const lost = observeNoOwner({ ...mem, ownerContacts: () => [], now: () => NOW + DAY });
    expect(lost.kind === "no_owner" && lost.graceExpired).toBe(false);
    expect(lost.kind === "no_owner" && lost.since).toBe(NOW + DAY);
  });

  it("an unreadable owner set neither starts nor clears the clock", () => {
    const mem = memory({ [NO_OWNER_SINCE_SETTING]: String(NOW - DAY) });
    const state = observeNoOwner({
      ...mem,
      ownerContacts: () => {
        throw new Error("db locked");
      },
      now: () => NOW,
    });
    expect(state.kind).toBe("unknown");
    expect(mem.store.get(NO_OWNER_SINCE_SETTING)).toBe(String(NOW - DAY));
  });

  it("a clock in the future (a wrong host time) is ignored and restarted, never read as a short grace period", () => {
    const mem = memory({ [NO_OWNER_SINCE_SETTING]: String(NOW + 400 * DAY) });
    const state = observeNoOwner({ ...mem, ownerContacts: () => [], now: () => NOW });
    expect(state.kind === "no_owner" && state.since).toBe(NOW);
  });

  it("a failed write does not throw: the reading still answers, with the longer grace period", () => {
    const state = observeNoOwner({
      ownerContacts: () => [],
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
    const state = observeNoOwner({ ...memory(), ownerContacts: () => [], now: () => NOW });
    if (state.kind !== "no_owner") throw new Error("expected no_owner");
    const text = noOwnerNotice(state);
    expect(text).toContain("no owner");
    expect(text).toContain("ravi owner claim");
    expect(text).toContain("14 day(s) left");
  });

  it("after the grace period it says it ended", () => {
    const mem = memory({ [NO_OWNER_SINCE_SETTING]: String(NOW - 20 * DAY) });
    const state = observeNoOwner({ ...mem, ownerContacts: () => [], now: () => NOW });
    if (state.kind !== "no_owner") throw new Error("expected no_owner");
    expect(noOwnerNotice(state)).toContain("grace period ended");
  });
});
