import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  AUTHORITY_EXPIRY_WARNING_SECONDS,
  AUTHORITY_STATUS_STALE_MS,
  type AuthorityStatusRecord,
  authorityStatusPath,
  describeAuthorityStatus,
  readAuthorityStatus,
} from "./authority-status.js";

const NOW = Date.parse("2026-11-28T17:00:00Z");
const NOW_S = Math.floor(NOW / 1000);

function record(overrides: Partial<AuthorityStatusRecord> = {}): AuthorityStatusRecord {
  return {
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
    ...overrides,
  };
}

describe("describeAuthorityStatus", () => {
  test("a valid document more than 20 minutes from expiring is current", () => {
    expect(describeAuthorityStatus(record(), NOW)).toMatchObject({ state: "current", expiresInSeconds: 3000 });
  });

  test("20 minutes or less from expiring is expiring", () => {
    const soon = record({ document: { ...record().document!, expiresAt: NOW_S + AUTHORITY_EXPIRY_WARNING_SECONDS } });
    expect(describeAuthorityStatus(soon, NOW).state).toBe("expiring");
  });

  test("a document that expired since the file was written is no document", () => {
    const expired = record({ document: { ...record().document!, expiresAt: NOW_S } });
    expect(describeAuthorityStatus(expired, NOW)).toMatchObject({ state: "no_document", expiresInSeconds: null });
    expect(describeAuthorityStatus(record({ document: null }), NOW).state).toBe("no_document");
  });

  test("a status file written ahead of this clock is not trusted to be current", () => {
    expect(describeAuthorityStatus(record({ writtenAt: NOW + 60_000 }), NOW).state).toBe("current");
    expect(describeAuthorityStatus(record({ writtenAt: NOW + 5 * 60_000 + 1 }), NOW).state).toBe("not_reading");
  });

  test("no login, and a reader that stopped writing", () => {
    expect(describeAuthorityStatus(record({ installationId: null, document: null }), NOW).state).toBe("no_login");
    const old = record({ writtenAt: NOW - AUTHORITY_STATUS_STALE_MS - 1 });
    expect(describeAuthorityStatus(old, NOW).state).toBe("not_reading");
    expect(describeAuthorityStatus(null, NOW).state).toBe("not_reading");
  });
});

describe("readAuthorityStatus", () => {
  let stateDir: string;
  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), "ravi-authority-status-"));
  });
  afterEach(() => {
    rmSync(stateDir, { recursive: true, force: true });
  });

  test("reads the file the reader wrote; a file that is not a status reads as not reading", () => {
    const env = { RAVI_STATE_DIR: stateDir };
    expect(readAuthorityStatus(env, NOW).state).toBe("not_reading");

    const path = authorityStatusPath(env);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(record()));
    expect(readAuthorityStatus(env, NOW)).toMatchObject({ state: "current", record: { document: { version: 12 } } });

    writeFileSync(path, "not json");
    expect(readAuthorityStatus(env, NOW)).toMatchObject({ state: "not_reading", record: null });
    writeFileSync(path, JSON.stringify({ ...record(), v: 2 }));
    expect(readAuthorityStatus(env, NOW).record).toBeNull();
  });
});
