import { describe, expect, test } from "bun:test";

import {
  authorizeRuntimeControlRequest,
  boundSandboxId,
  generateRuntimeLeaseToken,
  getRuntimeControlToken,
  hashRuntimeToken,
  leaseUsability,
  ManagedRuntimeError,
} from "./managed-runtime";

describe("managed runtime control auth", () => {
  test("requires a sufficiently long runtime control token", () => {
    expect(getRuntimeControlToken({ RAVI_RUNTIME_CONTROL_TOKEN: "short" } as unknown as NodeJS.ProcessEnv)).toBeNull();
    expect(
      getRuntimeControlToken({
        RAVI_RUNTIME_CONTROL_TOKEN: "runtime-control-token-with-enough-length",
      } as unknown as NodeJS.ProcessEnv),
    ).toBe("runtime-control-token-with-enough-length");
  });

  test("authorizes only bearer tokens that exactly match", () => {
    const token = "runtime-control-token-with-enough-length";

    expect(
      authorizeRuntimeControlRequest(
        new Request("https://console.test/api/internal/runtime/hosts/register", {
          headers: { authorization: `Bearer ${token}` },
        }),
        token,
      ),
    ).toBe(true);

    expect(
      authorizeRuntimeControlRequest(
        new Request("https://console.test/api/internal/runtime/hosts/register", {
          headers: { authorization: "Bearer wrong-token-with-enough-length" },
        }),
        token,
      ),
    ).toBe(false);
  });
});

describe("managed runtime lease tokens", () => {
  test("generates scoped opaque lease tokens and hashes them for storage", () => {
    const token = generateRuntimeLeaseToken();
    const hash = hashRuntimeToken(token);

    expect(token).toStartWith("ravi_rlt_");
    expect(hash).toStartWith("sha256:");
    expect(hash).not.toContain(token);
    expect(hashRuntimeToken(token)).toBe(hash);
  });
});

describe("managed runtime lease usability", () => {
  const now = new Date("2027-01-01T12:00:00.000Z");
  const at = (offsetMs: number) => new Date(now.getTime() + offsetMs);

  test("a lease before, at and after its expiry", () => {
    expect(leaseUsability({ status: "running", leaseExpiresAt: at(1) }, now)).toEqual({ ok: true });
    expect(leaseUsability({ status: "running", leaseExpiresAt: at(0) }, now)).toMatchObject({
      ok: false,
      httpStatus: 401,
      code: "runtime_lease_expired",
      markExpired: true,
    });
    expect(leaseUsability({ status: "running", leaseExpiresAt: at(-1) }, now)).toMatchObject({
      ok: false,
      code: "runtime_lease_expired",
    });
  });

  test("an expired lease is never usable again, stored as expired or not, late events included", () => {
    for (const leaseExpiresAt of [at(-1), at(3_600_000)]) {
      expect(leaseUsability({ status: "expired", leaseExpiresAt }, now, { allowTerminal: true })).toMatchObject({
        ok: false,
        code: "runtime_lease_expired",
        markExpired: false,
      });
    }
    // Past its expiry a finished lease refuses late events too, and keeps the status it finished with.
    expect(leaseUsability({ status: "completed", leaseExpiresAt: at(-1) }, now, { allowTerminal: true })).toMatchObject({
      ok: false,
      code: "runtime_lease_expired",
      markExpired: false,
    });
  });

  test("a revoked lease is never usable again, late events included", () => {
    for (const leaseExpiresAt of [at(-1), at(1)]) {
      for (const allowTerminal of [false, true]) {
        expect(leaseUsability({ status: "revoked", leaseExpiresAt }, now, { allowTerminal })).toMatchObject({
          ok: false,
          httpStatus: 409,
          code: "runtime_lease_revoked",
        });
      }
    }
  });

  test("a completed or failed lease takes only the idempotent late events of the same lease", () => {
    for (const status of ["completed", "failed"]) {
      expect(leaseUsability({ status, leaseExpiresAt: at(1) }, now)).toMatchObject({
        ok: false,
        httpStatus: 409,
        code: `runtime_lease_${status}`,
      });
      expect(leaseUsability({ status, leaseExpiresAt: at(1) }, now, { allowTerminal: true })).toEqual({ ok: true });
    }
  });
});

describe("managed runtime lease sandbox binding", () => {
  test("the first sandbox sticks and another one is refused", () => {
    expect(boundSandboxId(null, undefined)).toBeNull();
    expect(boundSandboxId(null, null)).toBeNull();
    expect(boundSandboxId(null, "sbx-a")).toBe("sbx-a");
    expect(boundSandboxId("sbx-a", "sbx-a")).toBe("sbx-a");
    expect(boundSandboxId("sbx-a", undefined)).toBe("sbx-a");
    expect(boundSandboxId("sbx-a", null)).toBe("sbx-a");
    expect(() => boundSandboxId("sbx-a", "sbx-b")).toThrow(ManagedRuntimeError);
    try {
      boundSandboxId("sbx-a", "sbx-b");
    } catch (error) {
      expect(error).toMatchObject({ status: 409, code: "runtime_lease_sandbox_mismatch" });
    }
  });
});
