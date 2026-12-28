import { describe, expect, it } from "bun:test";
import { PERSON_FAILURE_SENTENCES } from "./person-failure-sentence.js";
import {
  classifyRejectedCredentialReason,
  describeRuntimeCredentialOutage,
  formatDuration,
  formatRuntimeCredentialOutageMessage,
  formatRuntimeCredentialWaitNotice,
  isRuntimeCredentialUnavailableError,
  RuntimeCredentialUnavailableError,
} from "./credential-unavailable.js";

const NOW = Date.UTC(2026, 11, 1, 14, 16, 44);
const MIN = 60_000;

it("keeps agent restrictions and quota independent of model restrictions and disabled entries", () => {
  for (const reason of ["agent_not_allowed", "status:exhausted", "model_not_allowed", "disabled"]) {
    const rejected = [{ credentialId: "fixture", label: "private-label", reason }];
    const failure = new RuntimeCredentialUnavailableError({
      message: "unavailable",
      selection: { runtimeProvider: "claude", agentId: "reviewer" },
      rejected,
      outage: describeRuntimeCredentialOutage(rejected, () => null, NOW),
      now: NOW,
    });
    expect(failure.agentRestricted).toBe(reason === "agent_not_allowed");
    expect(failure.quotaExhausted).toBe(reason === "status:exhausted");
    expect(JSON.stringify(failure)).not.toContain("private-label");
  }
});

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
    expect(outage.since).toBe(NOW - 5 * MIN);
    expect(outage.nextRecheckAt).toBeUndefined();
  });

  it("says not allowed when nothing usable was rejected for another reason", () => {
    const outage = describeRuntimeCredentialOutage(
      [{ credentialId: "a", label: "a", reason: "model_not_allowed" }],
      () => null,
      NOW,
    );
    expect(outage).toEqual({ kind: "not_allowed" });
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

// Portuguese, the reason and when a credential frees up, never a label
// (decision dec_51454dff79b149eda3ea514ba4483c12).
describe("formatRuntimeCredentialOutageMessage", () => {
  it("tells chat the kind and when it comes back, without any label", () => {
    const text = formatRuntimeCredentialOutageMessage(
      { kind: "usage_limit", since: NOW - 36 * MIN, nextRecheckAt: NOW + (71 * 60 + 43) * MIN },
      NOW,
    );
    expect(text).toBe("Atingi o limite de uso do serviço de IA. O limite deve ser renovado em cerca de 3 dias.");
    expect(
      formatRuntimeCredentialOutageMessage({ kind: "cooldown", since: NOW - MIN, nextRecheckAt: NOW + 7 * MIN }, NOW),
    ).toBe("O serviço de IA está limitando os pedidos agora. Tente de novo em cerca de 7 minutos.");
  });

  it.each([
    ["needs_reauth", PERSON_FAILURE_SENTENCES.accessBlocked],
    ["invalid", PERSON_FAILURE_SENTENCES.accessBlocked],
    ["disabled", PERSON_FAILURE_SENTENCES.accessBlocked],
    ["not_allowed", PERSON_FAILURE_SENTENCES.modelUnavailable],
    ["unavailable", PERSON_FAILURE_SENTENCES.accessUnavailable],
    ["usage_limit", PERSON_FAILURE_SENTENCES.usageLimit],
  ] as const)("omits the timing it does not know (%s)", (kind, sentence) => {
    expect(formatRuntimeCredentialOutageMessage({ kind }, NOW)).toBe(sentence);
  });

  it("estimates a known cooldown without asking for a duplicate or promising a retry", () => {
    expect(
      formatRuntimeCredentialWaitNotice(4 * 60 * MIN, { kind: "cooldown", nextRecheckAt: NOW + 7 * MIN }, NOW),
    ).toBe("⚠️ Sua mensagem está na fila por até 4 horas. O limite deve ser liberado em cerca de 7 minutos.");
  });

  it("only estimates a quota episode from the provider clock", () => {
    const outage = { kind: "usage_limit" as const, nextRecheckAt: NOW + 60 * MIN, providerResetAt: undefined };
    const unheld = new RuntimeCredentialUnavailableError({
      message: "unavailable",
      selection: { runtimeProvider: "claude" },
      outage,
      now: NOW,
    });
    expect(unheld.publicMessage).toBe(PERSON_FAILURE_SENTENCES.usageLimit);
    expect(formatRuntimeCredentialOutageMessage({ ...outage, providerResetAt: NOW + 7 * MIN }, NOW)).toContain(
      "7 minutos",
    );
    expect(formatRuntimeCredentialWaitNotice(4 * 60 * MIN, outage, NOW)).toBe(
      formatRuntimeCredentialWaitNotice(4 * 60 * MIN, { kind: "usage_limit" }, NOW),
    );
    expect(
      formatRuntimeCredentialWaitNotice(4 * 60 * MIN, { ...outage, providerResetAt: NOW + 7 * MIN }, NOW),
    ).toContain("7 minutos");
  });

  it("tells the person how long the held message waits", () => {
    expect(formatRuntimeCredentialWaitNotice(4 * 60 * MIN, { kind: "usage_limit" })).toBe(
      "⚠️ Sua mensagem está na fila por até 4 horas. Atingi o limite de uso do serviço de IA.",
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
      outage: { kind: "unavailable" },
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
