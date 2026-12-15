import { closeRouterDb } from "../router/router-db.js";
import {
  activeQuotaWindow,
  acknowledgeQuotaParent,
  beginQuotaEpisode,
  claimQuotaSwitch,
  finishQuotaEpisode,
  heldQuotaNotice,
  markQuotaHeld,
  quotaEpisode,
} from "./credential-episode.js";
import { decideProviderCapacityRetry } from "./provider-capacity-retry.js";
import { resolveRuntimeCredentialAttemptBinding } from "./credential-resolver.js";
import { recordRuntimeCredentialSuccess } from "./credential-store.js";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { readClaudeRateLimitRejection } from "./claude-provider.js";
import { classifyRuntimeCredentialFailure } from "./credential-classifier.js";
import { INELIGIBLE_STATUSES, selectRuntimeCredential } from "./credential-pool.js";
import { refreshRuntimeCredentialPool } from "./credential-refresh.js";
import { normalizeProviderResetEpochMs, parseProviderResetTextEpochMs } from "./credential-reset-time.js";
import {
  createRuntimeCredential,
  getRuntimeCredential,
  getRuntimeCredentialHealth,
  recordRuntimeCredentialFailure,
  recordRuntimeCredentialLimitPressure,
  resetRuntimeCredentialHealth,
} from "./credential-store.js";
import type { RuntimeCredentialInput, RuntimeCredentialStatus } from "./credential-types.js";

// 27/11/2026 11:25:46 in America/Sao_Paulo (UTC-03, no DST) = 14:25:46Z.
const INCIDENT_AT = Date.parse("2026-11-27T14:25:46.904Z");
const SAO_PAULO_14H = Date.parse("2026-11-27T17:00:00.000Z");
const SAO_PAULO_NOV30_6H = Date.parse("2026-11-30T09:00:00.000Z");
const WEEKLY_NOTICE =
  "Claude provider error (rate_limit): You've hit your weekly limit · resets 2pm (America/Sao_Paulo)";
const HOUR = 60 * 60_000;

// The Codex usage limit as it reached the ravi-salas channel on 14/12/2026 17:02:53Z.
const CODEX_USAGE_LIMIT =
  "You’ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at Dec 20th, 2026 10:16 AM.";
const CODEX_INCIDENT_AT = Date.parse("2026-12-14T17:02:53.000Z");

describe("provider reset time parsing", () => {
  it("reads Codex 'try again at Dec 20th, 2026 10:16 AM' in the host zone, year included", () => {
    expect(parseProviderResetTextEpochMs(CODEX_USAGE_LIMIT, CODEX_INCIDENT_AT, "America/Sao_Paulo")).toBe(
      Date.parse("2026-12-20T13:16:00.000Z"),
    );
    expect(parseProviderResetTextEpochMs(CODEX_USAGE_LIMIT, CODEX_INCIDENT_AT, "UTC")).toBe(
      Date.parse("2026-12-20T10:16:00.000Z"),
    );
    // An explicit year is not rolled forward, and a past dated year is refused rather than guessed.
    expect(
      parseProviderResetTextEpochMs("try again at Dec 1st, 2026 10:16 AM", CODEX_INCIDENT_AT, "UTC"),
    ).toBeUndefined();
    expect(parseProviderResetTextEpochMs("try again later", CODEX_INCIDENT_AT, "UTC")).toBeUndefined();
  });

  it("reads 'resets 2pm (America/Sao_Paulo)' at 11:25 as 14:00 the same day, not +24 h", () => {
    expect(parseProviderResetTextEpochMs(WEEKLY_NOTICE, INCIDENT_AT, "UTC")).toBe(SAO_PAULO_14H);
  });

  it("reads 'resets Nov 30 at 6am (America/Sao_Paulo)' as 30/11 06:00 -03", () => {
    const message = "You've hit your weekly limit · resets Nov 30 at 6am (America/Sao_Paulo)";
    expect(parseProviderResetTextEpochMs(message, INCIDENT_AT, "UTC")).toBe(SAO_PAULO_NOV30_6H);
  });

  it("rolls a reset hour that already passed to the next day", () => {
    const message = "You've hit your session limit · resets 10am (America/Sao_Paulo)";
    expect(parseProviderResetTextEpochMs(message, INCIDENT_AT, "UTC")).toBe(Date.parse("2026-11-28T13:00:00.000Z"));
  });

  it("keeps a reset hour that passed a moment ago instead of jumping a day", () => {
    const justAfter = SAO_PAULO_14H + 2 * 60_000;
    expect(parseProviderResetTextEpochMs(WEEKLY_NOTICE, justAfter, "UTC")).toBe(SAO_PAULO_14H);
  });

  it("uses the host zone when the notice names none, and minutes when given", () => {
    const message = "Usage limit reached · resets 2:30pm";
    expect(parseProviderResetTextEpochMs(message, INCIDENT_AT, "America/Sao_Paulo")).toBe(SAO_PAULO_14H + 30 * 60_000);
    expect(parseProviderResetTextEpochMs(message, INCIDENT_AT, "UTC")).toBe(Date.parse("2026-11-27T14:30:00.000Z"));
  });

  it("refuses text without a clock time, an unknown zone or an absurd horizon", () => {
    expect(parseProviderResetTextEpochMs("limit resets 3 days from now", INCIDENT_AT, "UTC")).toBeUndefined();
    expect(parseProviderResetTextEpochMs("resets 2pm (Mars/Olympus_Mons)", INCIDENT_AT, "UTC")).toBeUndefined();
    expect(parseProviderResetTextEpochMs("resets 13pm (UTC)", INCIDENT_AT, "UTC")).toBeUndefined();
    expect(parseProviderResetTextEpochMs("You've hit your weekly limit", INCIDENT_AT, "UTC")).toBeUndefined();
    expect(parseProviderResetTextEpochMs(undefined, INCIDENT_AT, "UTC")).toBeUndefined();
  });

  it("normalizes resetsAt given in epoch seconds and in epoch milliseconds", () => {
    expect(normalizeProviderResetEpochMs(SAO_PAULO_14H / 1000)).toBe(SAO_PAULO_14H);
    expect(normalizeProviderResetEpochMs(SAO_PAULO_14H)).toBe(SAO_PAULO_14H);
    expect(normalizeProviderResetEpochMs(String(SAO_PAULO_14H / 1000))).toBe(SAO_PAULO_14H);
    expect(normalizeProviderResetEpochMs(3600)).toBeUndefined();
    expect(normalizeProviderResetEpochMs(Number.NaN)).toBeUndefined();
    expect(normalizeProviderResetEpochMs(undefined)).toBeUndefined();
  });
});

describe("Claude rate_limit_event", () => {
  it("carries a rejected limit with its reset in ms, from seconds or ms", () => {
    expect(
      readClaudeRateLimitRejection({ status: "rejected", resetsAt: SAO_PAULO_14H / 1000, rateLimitType: "seven_day" }),
    ).toEqual({ resetAt: SAO_PAULO_14H, limitType: "seven_day" });
    expect(readClaudeRateLimitRejection({ status: "rejected", resetsAt: SAO_PAULO_14H })).toEqual({
      resetAt: SAO_PAULO_14H,
    });
  });

  it("ignores allowed and warning events", () => {
    expect(readClaudeRateLimitRejection({ status: "allowed", resetsAt: SAO_PAULO_14H / 1000 })).toBeNull();
    expect(readClaudeRateLimitRejection({ status: "allowed_warning", resetsAt: SAO_PAULO_14H / 1000 })).toBeNull();
    expect(readClaudeRateLimitRejection(undefined)).toBeNull();
  });
});

describe("classifier reset evidence", () => {
  const classify = (input: Partial<Parameters<typeof classifyRuntimeCredentialFailure>[0]>) =>
    classifyRuntimeCredentialFailure({
      runtimeProvider: "claude",
      upstreamProvider: "anthropic",
      providerCode: "rate_limit",
      message: WEEKLY_NOTICE,
      now: INCIDENT_AT,
      source: "sdk-error",
      ...input,
    });

  it("requires provider evidence for a Claude window and keeps unrelated failures out", () => {
    const message = "You've hit your 5-hour limit · resets 8:30pm (America/Sao_Paulo)";
    expect(classify({ message }).kind).toBe("quota_exhausted");
    expect(classify({ message: "rate limited", limitType: "five_hour", resetAt: SAO_PAULO_14H }).kind).toBe(
      "quota_exhausted",
    );
    for (const limitType of ["seven_day", "seven_day_opus", "seven_day_sonnet"]) {
      expect(classify({ message: "rate limited", limitType })).toMatchObject({
        kind: "quota_exhausted",
        scope: "account",
        retryableByCredential: true,
      });
      expect(classify({ message: "shared capacity", limitType }).scope).toBe("provider");
    }
    expect(classify({ message: "rate limited", limitType: "seven_day_new_model" }).kind).toBe("rate_limited");
    expect(
      classify({
        runtimeProvider: "codex",
        providerCode: "insufficient_quota",
        httpStatus: 429,
        message: "shared capacity",
      }),
    ).toMatchObject({ kind: "rate_limited", scope: "provider", retryableByCredential: false });
    expect(classify({ message: "example: " + message }).kind).toBe("rate_limited");
    expect(classify({ message, runtimeProvider: "other" }).kind).toBe("rate_limited");
    expect(classify({ message, providerCode: "authentication_error" }).kind).toBe("auth_invalid");
    expect(classify({ message: "shared capacity", limitType: "five_hour" }).scope).toBe("provider");
  });

  it("takes the reset from the notice text when no event arrived", () => {
    const signal = classify({});
    expect(signal.kind).toBe("quota_exhausted");
    // Host zone does not matter: the notice names its zone.
    expect(signal.resetAt).toBe(SAO_PAULO_14H);
  });

  it("prefers the structured event reset over the notice text, in seconds or ms", () => {
    const eventReset = SAO_PAULO_NOV30_6H;
    expect(classify({ resetAt: eventReset / 1000, limitType: "seven_day_opus" })).toMatchObject({
      resetAt: eventReset,
      limitDimensions: [{ name: "seven_day_opus", remaining: 0, resetAt: eventReset }],
    });
    expect(classify({ resetAt: eventReset }).resetAt).toBe(eventReset);
  });

  it("does not read a reset from the text of a failure that is not a limit", () => {
    const signal = classifyRuntimeCredentialFailure({
      runtimeProvider: "claude",
      httpStatus: 400,
      message: "invalid request: the job resets 2pm (America/Sao_Paulo)",
      now: INCIDENT_AT,
      resetAt: SAO_PAULO_14H,
    });
    expect(signal.kind).toBe("invalid_request");
    expect(signal.resetAt).toBeUndefined();
  });
});

function claudeCredential(id: string): RuntimeCredentialInput {
  return {
    id,
    label: id,
    runtimeProvider: "claude",
    upstreamProvider: "anthropic",
    authMethod: "oauth",
    priority: 10,
    bindings: [
      {
        sourceKind: "env",
        targetKind: "env",
        targetName: "CLAUDE_CODE_OAUTH_TOKEN",
        secretRef: "env:RAVI_TEST_CLAUDE_TOKEN",
        sourceHint: "RAVI_TEST_CLAUDE_TOKEN",
        sensitive: true,
        remoteForward: false,
      },
    ],
  };
}

describe("exhausted Claude credential recovers at the real reset", () => {
  let stateDir: string | null = null;

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-claude-credential-reset-");
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  const observed = Date.parse("2026-12-14T21:22:00Z");
  const reset = Date.parse("2026-12-14T23:30:00Z");
  const owner = { sessionKey: "child", agentId: "example", runtimeProvider: "claude" as const, model: "opus" };
  const exhausted = (id: string) => {
    const signal = classifyRuntimeCredentialFailure({
      runtimeProvider: "claude",
      providerCode: "rate_limit",
      credentialId: id,
      now: observed,
      message: "Claude provider error (rate_limit): You've hit your 5-hour limit · resets 8:30pm (America/Sao_Paulo)",
    });
    expect(signal).toMatchObject({ kind: "quota_exhausted", scope: "account", resetAt: reset });
    expect(decideProviderCapacityRetry({ signal, now: observed }).action).toBe("not_capacity");
    recordRuntimeCredentialFailure(id, signal, observed);
  };

  it("selects a healthy authorized peer only, keeps the outage through a restart and expires at the provider reset", async () => {
    createRuntimeCredential(claudeCredential("primary"));
    for (const [label, policy] of Object.entries({
      owner: { agentAllowlist: ["other"] },
      model: { modelDenylist: ["opus"] },
      profile: { taskProfileAllowlist: ["different"] },
      upstream: { upstreamProvider: "other" },
      disabled: { enabled: false },
      unknown: { status: "unknown" as const },
      provider: { runtimeProvider: "other" },
    }))
      createRuntimeCredential({ ...claudeCredential(label), priority: 100, ...policy });
    exhausted("primary");
    recordRuntimeCredentialSuccess("primary", observed + 1);
    recordRuntimeCredentialFailure(
      "primary",
      classifyRuntimeCredentialFailure({
        runtimeProvider: "claude",
        httpStatus: 429,
        message: "shared capacity",
      }),
      observed + 2,
    );
    expect(activeQuotaWindow("primary", observed + 3)?.provider_reset).toBe(reset);
    const begin = beginQuotaEpisode(owner, "primary", "physical-1", observed)!;
    const selection = {
      ...owner,
      recoveringQuota: true,
      upstreamProvider: "anthropic",
      now: observed + 5,
      refreshPool: false,
      env: { RAVI_TEST_CLAUDE_TOKEN: "fixture" },
    };
    expect((await resolveRuntimeCredentialAttemptBinding(selection)).selected).toBeNull();
    createRuntimeCredential(claudeCredential("peer"));
    expect((await resolveRuntimeCredentialAttemptBinding(selection)).selected?.id).toBe("peer");
    expect(claimQuotaSwitch(begin.episode, "primary", observed)).toBe(false);
    const claims = await Promise.all(
      Array.from({ length: 8 }, async () => claimQuotaSwitch(begin.episode, "peer", observed + 10)),
    );
    expect(claims.filter(Boolean)).toHaveLength(1);
    closeRouterDb();
    expect(quotaEpisode(owner, observed + 20)?.episode).toBe(begin.episode);
    expect(claimQuotaSwitch(begin.episode, "peer", observed + 20)).toBe(false);
    expect(quotaEpisode({ ...owner, agentId: "other" }, observed)).toBeNull();
    expect(quotaEpisode({ ...owner, model: "other" }, observed)).toBeNull();
    exhausted("peer");
    expect((await resolveRuntimeCredentialAttemptBinding(selection)).selected).toBeNull();
    const next = beginQuotaEpisode(owner, "peer", "physical-2", observed + 30)!;
    expect(next.episode).toBe(begin.episode);
    markQuotaHeld(next.episode, reset);
    expect(heldQuotaNotice(owner.sessionKey, "physical-1", observed + 31)).toBeUndefined();
    expect(heldQuotaNotice(owner.sessionKey, "physical-2", observed + 31)?.text).toContain("23:30 UTC");
    acknowledgeQuotaParent(next.episode);
    closeRouterDb();
    expect(heldQuotaNotice(owner.sessionKey, "physical-2", observed + 32)?.notified).toBe(true);
    expect(activeQuotaWindow("peer", reset - 1)).toBeTruthy();
    expect(activeQuotaWindow("peer", reset)).toBeNull();
    await refreshRuntimeCredentialPool({ ...owner, upstreamProvider: "anthropic", reason: "preselect", now: reset });
    expect((await resolveRuntimeCredentialAttemptBinding({ ...selection, now: reset })).selected).toBeTruthy();
    finishQuotaEpisode(next.episode);
    expect(quotaEpisode(owner, reset)).toBeNull();
  });

  it("keeps shared pressure on the capacity path and never presents the recheck as a reset", () => {
    createRuntimeCredential(claudeCredential("primary"));
    const shared = classifyRuntimeCredentialFailure({
      runtimeProvider: "claude",
      httpStatus: 429,
      message: "shared capacity",
    });
    expect(decideProviderCapacityRetry({ signal: shared, now: observed }).action).toBe("retry");
    recordRuntimeCredentialFailure("primary", shared, observed);
    expect(beginQuotaEpisode(owner, "primary", "t", observed)).toBeNull();
    const noTime = classifyRuntimeCredentialFailure({ runtimeProvider: "claude", providerCode: "quota_exhausted" });
    recordRuntimeCredentialFailure("primary", noTime, observed);
    const first = beginQuotaEpisode(owner, "primary", "t", observed)!;
    markQuotaHeld(first.episode, undefined);
    expect(heldQuotaNotice(owner.sessionKey, "t", observed)?.text).toContain("Sem horário confirmado");
    expect(heldQuotaNotice(owner.sessionKey, "t", observed + 4 * HOUR)).toBeUndefined();
    finishQuotaEpisode(first.episode);
    const second = beginQuotaEpisode(owner, "primary", "new", observed + 100)!;
    expect(second.episode).not.toBe(first.episode);
    finishQuotaEpisode(first.episode);
    expect(claimQuotaSwitch(second.episode, "peer", observed + 100)).toBe(true);
  });

  it("isolates model and agent episodes, even on the same session", () => {
    createRuntimeCredential(claudeCredential("primary"));
    exhausted("primary");
    const first = beginQuotaEpisode(owner, "primary", "first", observed)!;
    expect(claimQuotaSwitch(first.episode, "peer", observed)).toBe(true);
    markQuotaHeld(first.episode, reset);
    acknowledgeQuotaParent(first.episode);
    for (const change of [{ model: "other" }, { agentId: "other" }]) {
      const peer = beginQuotaEpisode({ ...owner, ...change }, "primary", "peer", observed + 1)!;
      expect(peer.episode).not.toBe(first.episode);
      expect(quotaEpisode(owner, observed + 2)?.episode).toBe(first.episode);
    }
    expect(claimQuotaSwitch(first.episode, "peer", observed + 2)).toBe(false);
    expect(heldQuotaNotice(owner.sessionKey, "first", observed + 2)?.notified).toBe(true);
    expect(quotaEpisode(owner, observed + 4 * HOUR)).toBeNull();
  });

  it("keeps the shared retry at provider scope and a synthetic minute out of account recovery", async () => {
    createRuntimeCredential(claudeCredential("primary"));
    const shared = classifyRuntimeCredentialFailure({
      runtimeProvider: "claude",
      httpStatus: 429,
      message: "shared capacity",
      headers: { "retry-after": "5" },
    });
    const result = recordRuntimeCredentialFailure("primary", shared, observed);
    expect(result.providerHealth?.cooldownUntil).toBe(observed + 5000);
    expect(result.credential.status).toBe("healthy");
    expect(result.health.cooldownUntil).toBeUndefined();
    const short = classifyRuntimeCredentialFailure({
      runtimeProvider: "claude",
      httpStatus: 429,
      message: "account throttled",
    });
    expect(short).toMatchObject({ kind: "rate_limited", scope: "account" });
    recordRuntimeCredentialFailure("primary", short, observed);
    expect(activeQuotaWindow("primary", observed + 1)).toBeNull();
    const overlap = recordRuntimeCredentialFailure("primary", shared, observed + 1);
    expect(overlap.providerHealth?.cooldownUntil).toBe(observed + 5001);
    expect(overlap.credential.status).toBe("cooldown");
    expect(overlap.credential.resetAt).toBe(observed + 60_000);
    expect(overlap.health.cooldownUntil).toBe(observed + 60_000);
    const request = { runtimeProvider: "claude" as const, upstreamProvider: "anthropic" };
    expect(selectRuntimeCredential({ ...request, now: observed + 59_999 }).credential).toBeNull();
    await refreshRuntimeCredentialPool({ ...request, now: observed + 60_000 });
    expect(selectRuntimeCredential({ ...request, now: observed + 60_000 }).credential?.id).toBe("primary");
    recordRuntimeCredentialFailure("primary", { ...short, resetAt: reset }, observed + 60_001);
    expect(activeQuotaWindow("primary", observed + 60_002)?.provider_reset).toBe(reset);
  });

  it("keeps estimates below account evidence, respects explicit reset and bounds a malformed provider clock", () => {
    createRuntimeCredential(claudeCredential("primary"));
    exhausted("primary");
    const estimate = classifyRuntimeCredentialFailure({ runtimeProvider: "claude", providerCode: "rate_limit" });
    recordRuntimeCredentialLimitPressure("primary", estimate, observed + 1);
    expect(activeQuotaWindow("primary", observed + 2)?.provider_reset).toBe(reset);
    resetRuntimeCredentialHealth("primary");
    recordRuntimeCredentialSuccess("primary", observed + 3);
    expect(getRuntimeCredentialHealth("primary")?.lastSuccessAt).toBe(observed + 3);
    const invalid = classifyRuntimeCredentialFailure({ runtimeProvider: "claude", providerCode: "quota_exhausted" });
    recordRuntimeCredentialFailure("primary", { ...invalid, resetAt: Number.MAX_SAFE_INTEGER }, observed);
    expect(activeQuotaWindow("primary", observed)?.provider_reset).toBeNull();
    expect(activeQuotaWindow("primary", observed + HOUR)).toBeNull();
  });

  it("stays out of the pool until 14:00 and comes back by itself at 14:00", async () => {
    createRuntimeCredential(claudeCredential("rcred_claude"));
    const signal = classifyRuntimeCredentialFailure({
      runtimeProvider: "claude",
      upstreamProvider: "anthropic",
      credentialId: "rcred_claude",
      providerCode: "rate_limit",
      message: WEEKLY_NOTICE,
      now: INCIDENT_AT,
      source: "sdk-error",
    });
    recordRuntimeCredentialFailure("rcred_claude", signal, INCIDENT_AT);

    expect(getRuntimeCredential("rcred_claude")?.status).toBe("exhausted");
    expect(getRuntimeCredentialHealth("rcred_claude")?.cooldownUntil).toBe(SAO_PAULO_14H);

    const request = { runtimeProvider: "claude" as const, upstreamProvider: "anthropic" };
    await refreshRuntimeCredentialPool({ ...request, now: SAO_PAULO_14H - 1 });
    expect(getRuntimeCredential("rcred_claude")?.status).toBe("exhausted");
    expect(selectRuntimeCredential({ ...request, now: SAO_PAULO_14H - 1 }).credential).toBeNull();

    await refreshRuntimeCredentialPool({ ...request, now: SAO_PAULO_14H });
    expect(getRuntimeCredential("rcred_claude")?.status).toBe("healthy");
    expect(selectRuntimeCredential({ ...request, now: SAO_PAULO_14H }).credential?.id).toBe("rcred_claude");
  });

  it("re-checks an exhausted quota with no reset evidence after 1 h, not 24 h", () => {
    createRuntimeCredential(claudeCredential("rcred_claude"));
    const signal = classifyRuntimeCredentialFailure({
      runtimeProvider: "claude",
      upstreamProvider: "anthropic",
      credentialId: "rcred_claude",
      providerCode: "rate_limit",
      message: "You've hit your weekly limit",
      now: INCIDENT_AT,
    });
    expect(signal.resetAt).toBeUndefined();
    recordRuntimeCredentialFailure("rcred_claude", signal, INCIDENT_AT);
    expect(getRuntimeCredentialHealth("rcred_claude")?.cooldownUntil).toBe(INCIDENT_AT + HOUR);
  });

  it("keeps billing blocks for a day", () => {
    createRuntimeCredential(claudeCredential("rcred_claude"));
    const signal = classifyRuntimeCredentialFailure({
      runtimeProvider: "claude",
      credentialId: "rcred_claude",
      providerCode: "billing_error",
      now: INCIDENT_AT,
    });
    recordRuntimeCredentialFailure("rcred_claude", signal, INCIDENT_AT);
    expect(getRuntimeCredentialHealth("rcred_claude")?.cooldownUntil).toBe(INCIDENT_AT + 24 * HOUR);
  });
});

describe("the exported INELIGIBLE_STATUSES is the set the selector refuses", () => {
  const ALL_STATUSES: RuntimeCredentialStatus[] = [
    "healthy",
    "cooldown",
    "exhausted",
    "invalid",
    "needs_reauth",
    "disabled",
    "unknown",
  ];
  let stateDir: string | null = null;

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-credential-ineligible-");
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it.each(ALL_STATUSES)("a %s credential is picked exactly when the set does not hold it", (status) => {
    createRuntimeCredential({ ...claudeCredential(`rcred_${status}`), status });
    const result = selectRuntimeCredential({
      runtimeProvider: "claude",
      upstreamProvider: "anthropic",
      now: INCIDENT_AT,
    });
    expect(result.credential?.id ?? null).toBe(INELIGIBLE_STATUSES.has(status) ? null : `rcred_${status}`);
    if (INELIGIBLE_STATUSES.has(status)) {
      expect(result.rejected.map((entry) => entry.reason)).toEqual([`status:${status}`]);
    }
  });
});
