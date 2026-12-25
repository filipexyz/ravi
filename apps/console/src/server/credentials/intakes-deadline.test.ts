import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";

import type { CliAuthContext } from "@/server/cli/auth";

import {
  CREDENTIAL_INTAKE_CLOCK_SKEW_MS,
  CREDENTIAL_INTAKE_MAX_TTL_MS,
  createCredentialIntake,
  credentialIntakeDeadline,
} from "./intakes";

// No database, fixed clock: the ten-minute ceiling of a credential request.

const NOW = new Date("2026-12-13T12:00:00.000Z");
const at = (ms: number) => new Date(NOW.getTime() + ms);
const TEN_MINUTES = 10 * 60 * 1000;

describe("credential request deadline", () => {
  test("the published limit is ten minutes", () => {
    expect(CREDENTIAL_INTAKE_MAX_TTL_MS).toBe(TEN_MINUTES);
  });

  test("exactly ten minutes is kept as asked", () => {
    expect(credentialIntakeDeadline(at(TEN_MINUTES), NOW)?.toISOString()).toBe(at(TEN_MINUTES).toISOString());
    expect(credentialIntakeDeadline(at(1), NOW)?.toISOString()).toBe(at(1).toISOString());
  });

  test("the first millisecond past ten minutes is stored as ten minutes, never more", () => {
    expect(credentialIntakeDeadline(at(TEN_MINUTES + 1), NOW)?.toISOString()).toBe(at(TEN_MINUTES).toISOString());
    expect(credentialIntakeDeadline(at(TEN_MINUTES + 30_000), NOW)?.toISOString()).toBe(at(TEN_MINUTES).toISOString());
    expect(credentialIntakeDeadline(at(TEN_MINUTES + CREDENTIAL_INTAKE_CLOCK_SKEW_MS), NOW)?.toISOString()).toBe(
      at(TEN_MINUTES).toISOString(),
    );
  });

  test("past the clock tolerance, now, or in the past is refused", () => {
    expect(credentialIntakeDeadline(at(TEN_MINUTES + CREDENTIAL_INTAKE_CLOCK_SKEW_MS + 1), NOW)).toBeNull();
    expect(credentialIntakeDeadline(at(0), NOW)).toBeNull();
    expect(credentialIntakeDeadline(at(-1), NOW)).toBeNull();
    expect(credentialIntakeDeadline(new Date(Number.NaN), NOW)).toBeNull();
  });

  test("the create route refuses a deadline past the tolerance before touching anything", async () => {
    const auth = { user: { id: randomUUID() }, localInstallation: { id: randomUUID() }, organization: { id: randomUUID() } };
    const body = {
      requestId: randomUUID(),
      target: "connection:omie:test",
      reason: "teste",
      fields: [{ name: "app_key", label: "App Key" }],
      publicKey: `B${"A".repeat(86)}`,
      recipientConsoleUserId: auth.user.id,
      expiresAt: at(TEN_MINUTES + CREDENTIAL_INTAKE_CLOCK_SKEW_MS + 1).toISOString(),
    };
    await expect(createCredentialIntake({ auth: auth as unknown as CliAuthContext, body, now: NOW })).rejects.toMatchObject({
      code: "PAYLOAD_INVALID",
    });
  });
});
