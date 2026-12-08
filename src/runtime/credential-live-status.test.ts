import { beforeEach, describe, expect, it } from "bun:test";
import {
  clearRuntimeCredentialLiveStatusCache,
  maskEmail,
  readRuntimeCredentialLiveStatus,
  readRuntimeCredentialLiveStatuses,
} from "./credential-live-status.js";
import { runtimeCredentialLiveStatusReturnSchema } from "../cli/commands/operational-return-schemas.js";
import type { RuntimeCredentialRecord } from "./credential-types.js";

// Fixture secrets are assembled at run time so no literal token shape lives in the repo.
const OAUTH = ["sk", "ant", "oat01", "fixture0000000000"].join("-");
const API_KEY = ["sk", "ant", "api03", "fixture0000000000"].join("-");

function credential(overrides: Partial<RuntimeCredentialRecord>): RuntimeCredentialRecord {
  return {
    id: "rcred_fixture",
    label: "fixture",
    runtimeProvider: "claude",
    modelAllowlist: [],
    modelDenylist: [],
    agentAllowlist: [],
    taskProfileAllowlist: [],
    priority: 50,
    enabled: true,
    status: "healthy",
    fingerprint: "sha256:fixture",
    sensitiveEnvKeys: [],
    remoteForwardEnvKeys: [],
    createdAt: 0,
    updatedAt: 0,
    bindings: [],
    ...overrides,
  } as RuntimeCredentialRecord;
}

const claudeEnvCredential = credential({
  id: "rcred_claude",
  runtimeProvider: "claude",
  authMethod: "claude-oauth",
  sourceKind: "env",
  bindings: [
    {
      sourceKind: "env",
      targetKind: "env",
      targetName: "CLAUDE_CODE_OAUTH_TOKEN",
      secretRef: "env:FIXTURE_CLAUDE_TOKEN",
      sensitive: true,
      remoteForward: false,
      id: "rcbind_fixture",
      credentialId: "rcred_claude",
      createdAt: 0,
      updatedAt: 0,
    },
  ],
});

const codexProfileCredential = credential({
  id: "rcred_codex",
  runtimeProvider: "codex",
  authMethod: "codex-profile",
  sourceKind: "provider-profile",
  authProfileRef: "/fixture/codex-home",
});

const NOW = 1_800_000_000_000;

beforeEach(() => clearRuntimeCredentialLiveStatusCache());

describe("codex live status", () => {
  it("maps the account and the exhausted weekly window from the app-server", async () => {
    const seen: { env?: Record<string, string> } = {};
    const status = await readRuntimeCredentialLiveStatus(codexProfileCredential, {
      now: () => NOW,
      env: { PATH: "/usr/bin", HOME: "/home/fixture", OPENAI_API_KEY: "must-not-leak" },
      readCodexAccount: async ({ env }) => {
        seen.env = env;
        return {
          account: { account: { type: "chatgpt", email: "person@example.com", planType: "pro" } },
          rateLimits: {
            ordinaryUsageAllowed: false,
            rateLimits: {
              limitId: "codex",
              primary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: 1_800_100_000 },
              secondary: null,
              credits: { hasCredits: false, unlimited: false, balance: "0" },
              planType: "pro",
              rateLimitReachedType: "rate_limit_reached",
            },
          },
        };
      },
    });
    expect(status.error).toBeNull();
    expect(status.account).toEqual({ type: "chatgpt", email: "pe***@example.com" });
    expect(status.plan).toBe("pro");
    expect(status.windows).toEqual([
      { name: "codex", usedPercent: 100, windowMinutes: 10080, resetAt: 1_800_100_000_000 },
    ]);
    expect(status.usageAllowed).toBe(false);
    expect(status.limitReached).toBe("rate_limit_reached");
    // Only the profile home, PATH and HOME reach the child: no other secret from the daemon env.
    expect(seen.env).toEqual({ CODEX_HOME: "/fixture/codex-home", PATH: "/usr/bin", HOME: "/home/fixture" });
    expect(runtimeCredentialLiveStatusReturnSchema.safeParse(status).success).toBe(true);
  });

  it("reports an API-key Codex credential as unsupported, not as healthy or empty", async () => {
    const status = await readRuntimeCredentialLiveStatus(
      credential({ id: "rcred_codex_key", runtimeProvider: "codex", sourceKind: "env" }),
      {
        now: () => NOW,
        readCodexAccount: async () => {
          throw new Error("must not be called");
        },
      },
    );
    expect(status.error?.code).toBe("unsupported");
    expect(status.windows).toEqual([]);
  });

  it("turns an app-server answer with no account data into a provider error", async () => {
    const status = await readRuntimeCredentialLiveStatus(codexProfileCredential, {
      now: () => NOW,
      readCodexAccount: async () => ({}),
    });
    expect(status.error?.code).toBe("provider_error");
  });
});

describe("claude live status", () => {
  it("reads the subscription usage windows", async () => {
    let seenToken = "";
    const status = await readRuntimeCredentialLiveStatus(claudeEnvCredential, {
      now: () => NOW,
      env: { FIXTURE_CLAUDE_TOKEN: OAUTH },
      fetchClaudeUsage: async ({ token }) => {
        seenToken = token;
        return {
          status: 200,
          retryAfterSeconds: null,
          body: {
            five_hour: { utilization: 42, resets_at: "2027-01-15T10:00:00Z" },
            seven_day: { utilization: 100, resets_at: "2027-01-20T13:00:00Z" },
            extra_usage: null,
          },
        };
      },
    });
    expect(seenToken).toBe(OAUTH);
    expect(status.error).toBeNull();
    expect(status.windows).toEqual([
      { name: "five_hour", usedPercent: 42, windowMinutes: 300, resetAt: Date.parse("2027-01-15T10:00:00Z") },
      { name: "seven_day", usedPercent: 100, windowMinutes: 10080, resetAt: Date.parse("2027-01-20T13:00:00Z") },
    ]);
    expect(status.usageAllowed).toBe(false);
    expect(JSON.stringify(status)).not.toContain(OAUTH);
    expect(runtimeCredentialLiveStatusReturnSchema.safeParse(status).success).toBe(true);
  });

  it("keeps a provider rate limit as a retryable error and caches it until retry-after", async () => {
    let calls = 0;
    let clock = NOW;
    const deps = {
      now: () => clock,
      env: { FIXTURE_CLAUDE_TOKEN: OAUTH },
      fetchClaudeUsage: async () => {
        calls += 1;
        return { status: 429, retryAfterSeconds: 3600, body: { error: { type: "rate_limit_error" } } };
      },
    };
    const first = await readRuntimeCredentialLiveStatus(claudeEnvCredential, deps);
    expect(first.error).toEqual({
      code: "provider_rate_limited",
      message: "the provider is limiting usage queries for this account; try again later",
      retryable: true,
      retryAfterMs: 3_600_000,
    });
    expect(first.windows).toEqual([]);
    expect(first.usageAllowed).toBeNull();
    clock += 30 * 60_000; // past the normal 60 s cache, still inside retry-after
    await readRuntimeCredentialLiveStatus(claudeEnvCredential, deps);
    expect(calls).toBe(1);
    clock += 31 * 60_000;
    await readRuntimeCredentialLiveStatus(claudeEnvCredential, deps);
    expect(calls).toBe(2);
  });

  it("does not query the provider for an API key or a missing secret", async () => {
    const fetchClaudeUsage = async () => {
      throw new Error("must not be called");
    };
    const apiKey = await readRuntimeCredentialLiveStatus(claudeEnvCredential, {
      now: () => NOW,
      env: { FIXTURE_CLAUDE_TOKEN: API_KEY },
      fetchClaudeUsage,
    });
    expect(apiKey.error?.code).toBe("unsupported");
    clearRuntimeCredentialLiveStatusCache();
    const missing = await readRuntimeCredentialLiveStatus(claudeEnvCredential, {
      now: () => NOW,
      env: {},
      fetchClaudeUsage,
    });
    expect(missing.error?.code).toBe("secret_unavailable");
  });

  it("reports an inference-only token as unsupported, not as a rejected token", async () => {
    const status = await readRuntimeCredentialLiveStatus(claudeEnvCredential, {
      now: () => NOW,
      env: { FIXTURE_CLAUDE_TOKEN: OAUTH },
      fetchClaudeUsage: async () => ({
        status: 403,
        retryAfterSeconds: null,
        body: {
          type: "error",
          error: {
            type: "permission_error",
            details: { required_scopes: ["user:profile"], error_code: "oauth_scope_insufficient" },
          },
        },
      }),
    });
    expect(status.error?.code).toBe("unsupported");
    expect(status.error?.retryable).toBe(false);
  });

  it("maps a rejected token to provider_auth_rejected", async () => {
    const status = await readRuntimeCredentialLiveStatus(claudeEnvCredential, {
      now: () => NOW,
      env: { FIXTURE_CLAUDE_TOKEN: OAUTH },
      fetchClaudeUsage: async () => ({ status: 401, retryAfterSeconds: null, body: null }),
    });
    expect(status.error?.code).toBe("provider_auth_rejected");
    expect(status.error?.retryable).toBe(false);
  });
});

describe("live status shell", () => {
  it("reports a provider that hangs as a timeout instead of waiting forever", async () => {
    const status = await readRuntimeCredentialLiveStatus(claudeEnvCredential, {
      now: () => NOW,
      timeoutMs: 20,
      env: { FIXTURE_CLAUDE_TOKEN: OAUTH },
      fetchClaudeUsage: () => new Promise(() => {}),
    });
    expect(status.error?.code).toBe("timeout");
    expect(status.error?.retryable).toBe(true);
  });

  it("redacts a token that shows up in a thrown error", async () => {
    const status = await readRuntimeCredentialLiveStatus(claudeEnvCredential, {
      now: () => NOW,
      env: { FIXTURE_CLAUDE_TOKEN: OAUTH },
      fetchClaudeUsage: async () => {
        throw new Error(`request failed for ${OAUTH}`);
      },
    });
    expect(status.error?.code).toBe("provider_error");
    expect(status.error?.message).not.toContain(OAUTH);
  });

  it("serves a second read from the 60 s cache", async () => {
    let calls = 0;
    let clock = NOW;
    const deps = {
      now: () => clock,
      env: { FIXTURE_CLAUDE_TOKEN: OAUTH },
      fetchClaudeUsage: async () => {
        calls += 1;
        return { status: 200, retryAfterSeconds: null, body: { five_hour: { utilization: 1, resets_at: null } } };
      },
    };
    await readRuntimeCredentialLiveStatus(claudeEnvCredential, deps);
    clock += 30_000;
    await readRuntimeCredentialLiveStatus(claudeEnvCredential, deps);
    expect(calls).toBe(1);
    clock += 31_000;
    await readRuntimeCredentialLiveStatus(claudeEnvCredential, deps);
    expect(calls).toBe(2);
  });

  it("marks providers without a reader as unsupported and keeps every credential in the answer", async () => {
    const statuses = await readRuntimeCredentialLiveStatuses(
      [
        credential({ id: "rcred_grok", runtimeProvider: "grok" }),
        credential({ id: "rcred_pi", runtimeProvider: "pi" }),
      ],
      { now: () => NOW },
    );
    expect(statuses.map((item) => [item.credentialId, item.error?.code])).toEqual([
      ["rcred_grok", "unsupported"],
      ["rcred_pi", "unsupported"],
    ]);
  });

  it("masks e-mail addresses", () => {
    expect(maskEmail("person@example.com")).toBe("pe***@example.com");
    expect(maskEmail("a@example.com")).toBe("a***@example.com");
    expect(maskEmail("no-at-sign")).toBe("***");
    expect(maskEmail(null)).toBeNull();
  });
});
