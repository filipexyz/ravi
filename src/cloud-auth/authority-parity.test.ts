import { describe, expect, test } from "bun:test";

import type { ContextCapability } from "../router/router-db.js";
import type { AuthorityDocument } from "./authority-document.js";
import { type ParityDeps, buildParityReport } from "./authority-parity.js";

const NOW = Date.parse("2026-11-28T17:00:00Z");
const DAY = 24 * 60 * 60 * 1000;

function cap(spec: string): ContextCapability {
  const [permission, objectType, objectId] = spec.split(":");
  return { permission: permission!, objectType: objectType!, objectId: objectId!, source: "test" };
}
const caps = (...specs: string[]) => specs.map(cap);

function document(people: Array<{ contactId: string; actions: string[] }>): AuthorityDocument {
  return {
    jws: "x",
    kid: "k",
    installationId: "inst",
    organizationId: "org",
    version: 7,
    epoch: 1,
    issuedAt: 0,
    expiresAt: 0,
    contentHash: "h",
    content: {
      typ: "ravi.authority",
      v: 1,
      installationId: "inst",
      organizationId: "org",
      people: people.map((person) => ({
        contactId: person.contactId,
        consoleUserId: `user-${person.contactId}`,
        platformIdentities: {},
        actions: person.actions,
      })),
      agents: [],
      surfaces: [],
    },
  };
}

function deps(overrides: Partial<ParityDeps> = {}): { value: ParityDeps; since: number[] } {
  const since: number[] = [];
  const value: ParityDeps = {
    now: () => NOW,
    listActiveContactSessions: (sinceMs) => {
      since.push(sinceMs);
      return [];
    },
    sessionChatId: (sessionKey) => `chat-of-${sessionKey}`,
    contactTurnAuthority: () => ({ today: [], ceiling: [] }),
    document: () => ({ document: null, error: "No ravi login session on this machine." }),
    contactName: () => null,
    listCronJobs: () => [],
    listTriggers: () => [],
    ...overrides,
  };
  return { value, since };
}

describe("buildParityReport", () => {
  test("looks back the given number of days", () => {
    const { value, since } = deps();
    buildParityReport(value, 30);
    expect(since).toEqual([NOW - 30 * DAY]);
  });

  test("an unlinked person keeps nothing after the cut: everything today is a loss", () => {
    const { value } = deps({
      listActiveContactSessions: () => [{ contactId: "c-1", sessionKey: "s-1", agentId: "a", lastSeenAt: NOW - DAY }],
      contactTurnAuthority: () => ({ today: caps("use:tool:*", "execute:group:sessions"), ceiling: [] }),
      document: () => ({ document: document([]), error: null }),
    });
    const report = buildParityReport(value, 30);
    expect(report.rows).toMatchObject([
      { contactId: "c-1", linked: false, next: [], gains: [], losses: ["execute:group:sessions", "use:tool:*"] },
    ]);
    expect(report.summary).toMatchObject({ people: 1, linkedPeople: 0, unlinkedPeople: ["c-1"], rowsWithLosses: 1 });
  });

  test("a linked person gets their actions cut by the agent's ceiling", () => {
    const { value } = deps({
      listActiveContactSessions: () => [{ contactId: "c-1", sessionKey: "s-1", agentId: "a", lastSeenAt: NOW - DAY }],
      contactTurnAuthority: () => ({
        today: caps("use:tool:*", "execute:group:sessions", "execute:group:cron"),
        ceiling: caps("use:tool:*", "execute:group:sessions", "execute:group:cron"),
      }),
      document: () => ({ document: document([{ contactId: "c-1", actions: ["ravi.exec"] }]), error: null }),
    });
    const [row] = buildParityReport(value, 30).rows;
    expect(row).toMatchObject({ linked: true, actions: ["ravi.exec"], gains: [], losses: ["execute:group:cron"] });
    expect(row!.next).toEqual(["execute:group:sessions", "use:tool:*"]);
  });

  test("power the person does not have today is reported as a gain", () => {
    const { value } = deps({
      listActiveContactSessions: () => [{ contactId: "c-1", sessionKey: "s-1", agentId: "a", lastSeenAt: NOW - DAY }],
      // Today: only what their chat grants allow, under a full-access agent.
      contactTurnAuthority: () => ({ today: caps("use:tool:*"), ceiling: caps("admin:system:*") }),
      document: () => ({
        document: document([{ contactId: "c-1", actions: ["ravi.exec", "ravi.admin"] }]),
        error: null,
      }),
    });
    const report = buildParityReport(value, 30);
    expect(report.rows[0]!.gains).toContain("admin:system:*");
    expect(report.summary.rowsWithGains).toBe(1);
  });

  test("a deny today counts: what today withholds and the cut would give is a gain", () => {
    const { value } = deps({
      listActiveContactSessions: () => [{ contactId: "c-1", sessionKey: "s-1", agentId: "a", lastSeenAt: NOW - DAY }],
      contactTurnAuthority: () => ({
        today: caps("admin:system:*", "deny_admin:system:*", "deny_execute:executable:*"),
        ceiling: caps("admin:system:*"),
      }),
      document: () => ({ document: document([{ contactId: "c-1", actions: ["ravi.admin"] }]), error: null }),
    });
    const [row] = buildParityReport(value, 30).rows;
    expect(row!.gains).toEqual(["admin:system:*", "execute:executable:*"]);
    // The admin the agent carries is withheld from this person today: not theirs, so not a loss either.
    expect(row!.today).toEqual([]);
    expect(row!.losses).toEqual([]);
  });

  test("one row per person, agent and chat, with the latest activity; sessions without a chat are counted", () => {
    const { value } = deps({
      listActiveContactSessions: () => [
        { contactId: "c-1", sessionKey: "s-1", agentId: "a", lastSeenAt: NOW - 3 * DAY },
        { contactId: "c-1", sessionKey: "s-2", agentId: "a", lastSeenAt: NOW - DAY },
        { contactId: "c-2", sessionKey: "s-3", agentId: "a", lastSeenAt: NOW - DAY },
      ],
      sessionChatId: (sessionKey) => (sessionKey === "s-3" ? null : "chat-1"),
    });
    const report = buildParityReport(value, 30);
    expect(report.rows.map((row) => [row.contactId, row.chatId, row.lastSeenAt])).toEqual([
      ["c-1", "chat-1", NOW - DAY],
    ]);
    expect(report.sessionsWithoutChat).toBe(1);
  });

  test("jobs keep running only under a linked owner or the operator", () => {
    const { value } = deps({
      document: () => ({ document: document([{ contactId: "c-linked", actions: ["ravi.exec"] }]), error: null }),
      listCronJobs: () => [
        { id: "j1", name: "linked", enabled: true, ownerPrincipal: "contact:c-linked" },
        { id: "j2", name: "unlinked", enabled: true, ownerPrincipal: "contact:c-other" },
        { id: "j3", name: "ownerless", enabled: true },
        { id: "j4", name: "operator", enabled: true, ownerPrincipal: "operator" },
        { id: "j5", name: "disabled", enabled: false },
      ],
      listTriggers: () => [{ id: "t1", name: "agent-owned", enabled: true, ownerPrincipal: "agent:x" }],
    });
    const report = buildParityReport(value, 30);
    expect(report.jobs.map((job) => [job.id, job.reason, job.runsAfterCut])).toEqual([
      ["j1", "linked_owner", true],
      ["j2", "owner_not_linked", false],
      ["j3", "no_owner", false],
      ["j4", "operator", true],
      ["j5", "no_owner", false],
      ["t1", "owner_not_a_person", false],
    ]);
    expect(report.summary.jobsStopping).toBe(3);
  });

  test("with no document nobody counts as linked, and the report says so", () => {
    const { value } = deps({
      listActiveContactSessions: () => [{ contactId: "c-1", sessionKey: "s-1", agentId: "a", lastSeenAt: NOW - DAY }],
    });
    const report = buildParityReport(value, 30);
    expect(report.document).toBeNull();
    expect(report.documentError).toBe("No ravi login session on this machine.");
    expect(report.rows[0]!.linked).toBe(false);
  });
});
