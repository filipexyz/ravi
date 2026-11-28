import { describe, expect, test } from "bun:test";

import type { AuthorityStatusView } from "../../cloud-auth/authority-status.js";
import { authorityStatusLines } from "./authority.js";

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
