import { describe, expect, test } from "bun:test";

import type { AuthorityStatusView } from "../../cloud-auth/authority-status.js";
import type { ParityReport } from "../../cloud-auth/authority-parity.js";
import { authorityStatusLines, parityLines } from "./authority.js";

const NOW = Date.parse("2026-11-28T17:00:00Z");
const NOW_S = Math.floor(NOW / 1000);

const current: AuthorityStatusView = {
  state: "current",
  expiresInSeconds: 3000,
  record: {
    v: 1,
    writtenAt: NOW - 10_000,
    installationId: "11111111-1111-4111-8111-111111111111",
    document: {
      version: 12,
      epoch: 1,
      issuedAt: NOW_S - 600,
      expiresAt: NOW_S + 3000,
      kid: "key-1",
      organizationId: "22222222-2222-4222-8222-222222222222",
      people: 3,
      agents: 0,
      surfaces: 0,
    },
    held: { version: 12, epoch: 1, expiresAt: NOW_S + 3000 },
    lastAttemptAt: NOW - 10_000,
    lastSuccessAt: NOW - 10_000,
    consecutiveFailures: 0,
    lastError: null,
  },
};

describe("ravi authority status", () => {
  test("a current document: version, expiry, counts and the last reads", () => {
    expect(authorityStatusLines(current, NOW)).toEqual([
      "Authority document: current",
      "  installation: 11111111-1111-4111-8111-111111111111",
      "  version 12 (epoch 1), key key-1; expires in 50 min (2026-11-28T17:50:00.000Z)",
      "  people 3, agents 0, surfaces 0",
      "  last read: 10 s ago; last good read: 10 s ago; failures in a row: 0",
    ]);
  });

  test("no document: the last error says why", () => {
    const failing: AuthorityStatusView = {
      state: "no_document",
      expiresInSeconds: null,
      record: {
        ...current.record!,
        document: null,
        held: null,
        lastSuccessAt: null,
        consecutiveFailures: 4,
        lastError: { code: "SERVER_UNAVAILABLE", reason: "authority_not_configured", message: "no key" },
      },
    };
    expect(authorityStatusLines(failing, NOW)).toEqual([
      "Authority document: no valid document",
      "  installation: 11111111-1111-4111-8111-111111111111",
      "  last read: 10 s ago; last good read: never; failures in a row: 4",
      "  last error: SERVER_UNAVAILABLE (authority_not_configured): no key",
    ]);
  });

  test("not reading: nothing more to show", () => {
    expect(authorityStatusLines({ state: "not_reading", expiresInSeconds: null, record: null }, NOW)).toEqual([
      "Authority document: not being read (the daemon is not running, or predates the reader)",
    ]);
  });
});

describe("ravi authority parity", () => {
  test("the summary first, then each pair with its gains and losses, then the jobs that stop", () => {
    const report: ParityReport = {
      generatedAt: NOW,
      days: 30,
      document: { installationId: "inst", version: 7, epoch: 1, people: 2 },
      documentError: null,
      rows: [
        {
          contactId: "c-1",
          contactName: "Ana",
          agentId: "main",
          chatId: "chat-1",
          lastSeenAt: NOW - 1000,
          linked: true,
          consoleUserId: "u-1",
          actions: ["ravi.exec"],
          mode: "vinculado",
          today: ["execute:group:cron", "use:tool:*"],
          next: ["use:tool:*"],
          gains: [],
          losses: ["execute:group:cron"],
        },
        {
          contactId: "c-2",
          contactName: null,
          agentId: "main",
          chatId: "chat-2",
          lastSeenAt: NOW - 2000,
          linked: false,
          consoleUserId: null,
          actions: [],
          mode: "vinculado",
          today: ["use:tool:*"],
          next: [],
          gains: [],
          losses: ["use:tool:*"],
        },
      ],
      sessionsWithoutChat: 1,
      jobs: [
        {
          kind: "cron",
          id: "j1",
          name: "daily",
          enabled: true,
          owner: "contact:c-2",
          runsAfterCut: false,
          reason: "owner_not_linked",
        },
        {
          kind: "cron",
          id: "j2",
          name: "ok",
          enabled: true,
          owner: "operator",
          runsAfterCut: true,
          reason: "operator",
        },
      ],
      summary: {
        rows: 2,
        people: 2,
        linkedPeople: 1,
        unlinkedPeople: ["c-2"],
        rowsWithGains: 0,
        rowsWithLosses: 2,
        jobsStopping: 1,
      },
    };
    expect(parityLines(report)).toEqual([
      "Authority parity, last 30 days: document version 7 (epoch 1), 2 people linked in it",
      "  2 people on 2 agent and chat pairs; 1 linked",
      "  pairs that would gain power: 0; pairs that would lose power: 2",
      "  jobs that stop running after the cut: 1",
      "  sessions with no chat, not compared: 1",
      "Ana (c-1), agent main, chat chat-1: linked: ravi.exec",
      "  loses 1: execute:group:cron",
      "c-2, agent main, chat chat-2: not linked",
      "  loses 1: use:tool:*",
      "Jobs that stop running after the cut:",
      "  cron daily (j1): owner not linked, contact:c-2",
    ]);
  });
});
