import { describe, expect, it } from "bun:test";
import {
  classifyRejectedCredentialReason,
  describeRuntimeCredentialOutage,
  formatDuration,
  formatRuntimeCredentialOutageMessage,
  isRuntimeCredentialUnavailableError,
  RuntimeCredentialUnavailableError,
} from "./credential-unavailable.js";

const NOW = Date.UTC(2026, 11, 1, 14, 16, 44);
const MIN = 60_000;

describe("describeRuntimeCredentialOutage", () => {
  it("names the usage limit, the moment the last credential failed and the earliest reset (01/12 case)", () => {
    const health = new Map([
      ["local", { lastFailureAt: NOW - 2 * MIN, cooldownUntil: NOW + 3 * 24 * 60 * MIN }],
      ["luis", { lastFailureAt: NOW - 1 * MIN, cooldownUntil: NOW + 2 * 24 * 60 * MIN }],
    ]);
    const outage = describeRuntimeCredentialOutage(
      [
        { credentialId: "local", label: "claude-oauth-luis-local", reason: "status:exhausted" },
        { credentialId: "luis", label: "claude-oauth-luis", reason: "status:exhausted" },
      ],
      (id) => health.get(id),
      NOW,
    );
    expect(outage).toEqual({
      kind: "usage_limit",
      credentialCount: 2,
      since: NOW - 1 * MIN,
      nextRecheckAt: NOW + 2 * 24 * 60 * MIN,
    });
  });

  it("ignores credentials this request may not use when another one failed", () => {
    const outage = describeRuntimeCredentialOutage(
      [
        { credentialId: "a", label: "a", reason: "agent_not_allowed" },
        { credentialId: "b", label: "b", reason: "status:needs_reauth" },
      ],
      () => ({ lastFailureAt: NOW - 5 * MIN }),
      NOW,
    );
    expect(outage.kind).toBe("needs_reauth");
    expect(outage.credentialCount).toBe(1);
    expect(outage.since).toBe(NOW - 5 * MIN);
    expect(outage.nextRecheckAt).toBeUndefined();
  });

  it("says not allowed when nothing usable was rejected for another reason", () => {
    const outage = describeRuntimeCredentialOutage(
      [{ credentialId: "a", label: "a", reason: "model_not_allowed" }],
      () => null,
      NOW,
    );
    expect(outage).toEqual({ kind: "not_allowed", credentialCount: 1 });
  });

  it("falls back to unavailable for mixed reasons and skips reset times already passed", () => {
    const outage = describeRuntimeCredentialOutage(
      [
        { credentialId: "a", label: "a", reason: "status:exhausted" },
        { credentialId: "b", label: "b", reason: "status:invalid" },
      ],
      (id) => (id === "a" ? { cooldownUntil: NOW - MIN, lastFailureAt: NOW - 90 * MIN } : null),
      NOW,
    );
    expect(outage.kind).toBe("unavailable");
    expect(outage.nextRecheckAt).toBeUndefined();
    expect(outage.since).toBe(NOW - 90 * MIN);
  });

  it("classifies pool reasons", () => {
    expect(classifyRejectedCredentialReason("status:exhausted")).toBe("usage_limit");
    expect(classifyRejectedCredentialReason("cooldown")).toBe("cooldown");
    expect(classifyRejectedCredentialReason("status:disabled")).toBe("disabled");
    expect(classifyRejectedCredentialReason("secret_missing")).toBe("unavailable");
  });
});

describe("formatRuntimeCredentialOutageMessage", () => {
  it("tells chat the kind and both durations without any label", () => {
    const text = formatRuntimeCredentialOutageMessage(
      { kind: "usage_limit", credentialCount: 2, since: NOW - 36 * MIN, nextRecheckAt: NOW + (71 * 60 + 43) * MIN },
      NOW,
    );
    expect(text).toBe(
      "The agent could not start because every model credential it can use has reached its usage limit (for 36 min; the next one frees up in 2 d 23 h). Please contact the operator.",
    );
  });

  it("omits the timing it does not know", () => {
    expect(formatRuntimeCredentialOutageMessage({ kind: "unavailable", credentialCount: 0 }, NOW)).toBe(
      "The agent could not start because no model credential is available for it. Please contact the operator.",
    );
  });
});

describe("formatDuration", () => {
  it("rounds down to the useful unit", () => {
    expect(formatDuration(30_000)).toBe("less than 1 min");
    expect(formatDuration(59 * MIN)).toBe("59 min");
    expect(formatDuration(125 * MIN)).toBe("2 h 5 min");
    expect(formatDuration(47 * 60 * MIN)).toBe("47 h");
    expect(formatDuration(50 * 60 * MIN)).toBe("2 d 2 h");
  });
});

describe("RuntimeCredentialUnavailableError", () => {
  it("is recognized by instance and by shape", () => {
    const error = new RuntimeCredentialUnavailableError({
      message: "No managed runtime credential could be resolved for provider claude.",
      selection: { runtimeProvider: "claude" },
      outage: { kind: "unavailable", credentialCount: 0 },
      now: NOW,
    });
    expect(isRuntimeCredentialUnavailableError(error)).toBe(true);
    const copy = Object.assign(new Error(error.message), {
      name: error.name,
      publicMessage: error.publicMessage,
      selection: error.selection,
    });
    expect(isRuntimeCredentialUnavailableError(copy)).toBe(true);
    expect(isRuntimeCredentialUnavailableError(new Error(error.message))).toBe(false);
  });
});
