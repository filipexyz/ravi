import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clearRuntimeCredentialLiveStatusCache,
  maskEmail,
  parseRetryAfterSeconds,
  readCodexAccountFromAppServer,
  redact,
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

  it("turns an app-server answer with no account data into an unknown shape, never an empty healthy read", async () => {
    const status = await readRuntimeCredentialLiveStatus(codexProfileCredential, {
      now: () => NOW,
      readCodexAccount: async () => ({}),
    });
    expect(status.error?.code).toBe("unknown_shape");
    expect(status.usageAllowed).toBeNull();
  });

  it("reports a refused usage read as a provider error and keeps the account it did read", async () => {
    const status = await readRuntimeCredentialLiveStatus(codexProfileCredential, {
      now: () => NOW,
      readCodexAccount: async () => ({
        account: { account: { type: "chatgpt", email: "person@example.com", planType: "pro" } },
        rateLimits: undefined,
        rateLimitsError: { code: -32603, message: "usage backend unavailable" },
      }),
    });
    expect(status.error?.code).toBe("provider_error");
    expect(status.error?.message).toContain("code -32603");
    expect(status.error?.retryable).toBe(true);
    expect(status.account?.email).toBe("pe***@example.com");
    expect(status.windows).toEqual([]);
    expect(status.usageAllowed).toBeNull();
    expect(runtimeCredentialLiveStatusReturnSchema.safeParse(status).success).toBe(true);
  });

  it("reports an account read without the rate-limit snapshot as an unknown shape", async () => {
    const status = await readRuntimeCredentialLiveStatus(codexProfileCredential, {
      now: () => NOW,
      readCodexAccount: async () => ({
        account: { account: { type: "chatgpt", email: "person@example.com", planType: "pro" } },
        rateLimits: { renamedLimits: {} },
      }),
    });
    expect(status.error?.code).toBe("unknown_shape");
    expect(status.account?.type).toBe("chatgpt");
  });

  it("reports a rate-limit snapshot without windows or credits as an unknown shape", async () => {
    const status = await readRuntimeCredentialLiveStatus(codexProfileCredential, {
      now: () => NOW,
      readCodexAccount: async () => ({ rateLimits: { ordinaryUsageAllowed: true, rateLimits: { limitId: "codex" } } }),
    });
    expect(status.error?.code).toBe("unknown_shape");
    expect(status.usageAllowed).toBeNull();
  });

  it("leaves usage permission unknown when the backend does not say, and reads every bucket", async () => {
    const status = await readRuntimeCredentialLiveStatus(codexProfileCredential, {
      now: () => NOW,
      readCodexAccount: async () => ({
        rateLimits: {
          rateLimits: {
            limitId: "codex",
            primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: 1_800_000_100 },
            spendControlReached: true,
          },
          rateLimitsByLimitId: {
            codex: { limitId: "codex", primary: { usedPercent: 10, windowDurationMins: 300, resetsAt: 1_800_000_100 } },
            codex_other: {
              limitId: "codex_other",
              primary: { usedPercent: 70, windowDurationMins: 10080, resetsAt: 1_800_500_000 },
            },
          },
        },
      }),
    });
    expect(status.error).toBeNull();
    expect(status.usageAllowed).toBeNull();
    expect(status.limitReached).toBe("spend_control_reached");
    expect(status.windows.map((window) => [window.name, window.usedPercent])).toEqual([
      ["codex", 10],
      ["codex_other", 70],
    ]);
  });
});

describe("codex app-server child", () => {
  const dirs: string[] = [];
  afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });

  /** A fake `codex` on PATH that records its pid and a grandchild's pid in CODEX_HOME, then runs `body`. */
  function fakeCodex(body: string) {
    const root = mkdtempSync(join(tmpdir(), "live-status-codex-"));
    dirs.push(root);
    const bin = join(root, "bin");
    const home = join(root, "home");
    mkdirSync(bin);
    mkdirSync(home);
    writeFileSync(
      join(bin, "codex"),
      `#!/bin/sh\necho $$ > "$CODEX_HOME/pid"\nsleep 300 &\necho $! > "$CODEX_HOME/grandchild"\n${body}\n`,
    );
    chmodSync(join(bin, "codex"), 0o755);
    const cred = credential({
      id: `rcred_codex_${dirs.length}`,
      runtimeProvider: "codex",
      sourceKind: "provider-profile",
      authProfileRef: home,
    });
    const env = { PATH: `${bin}:/bin:/usr/bin`, HOME: root };
    const pids = () =>
      ["pid", "grandchild"]
        .map((name) => join(home, name))
        .filter((path) => existsSync(path))
        .map((path) => Number(readFileSync(path, "utf8").trim()));
    return { cred, env, pids };
  }

  function alive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      // no-cause: ESRCH is the answer this probe asks for.
      return false;
    }
  }

  async function waitGone(pids: number[], ms: number): Promise<number[]> {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      if (!pids.some(alive)) return [];
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return pids.filter(alive);
  }

  it("kills the app-server and its process group when the probe times out", async () => {
    const fake = fakeCodex("exec sleep 300");
    const status = await readRuntimeCredentialLiveStatus(fake.cred, { env: fake.env, timeoutMs: 1_000 });
    expect(status.error?.code).toBe("timeout");
    const pids = fake.pids();
    expect(pids).toHaveLength(2);
    expect(await waitGone(pids, 3_000)).toEqual([]);
  });

  it("escalates to SIGKILL when the app-server ignores SIGTERM", async () => {
    const fake = fakeCodex("trap '' TERM\nexec sleep 300");
    const status = await readRuntimeCredentialLiveStatus(fake.cred, {
      env: fake.env,
      timeoutMs: 1_000,
      readCodexAccount: (input) => readCodexAccountFromAppServer({ ...input, killGraceMs: 200 }),
    });
    expect(status.error?.code).toBe("timeout");
    const pids = fake.pids();
    expect(pids).toHaveLength(2);
    expect(await waitGone(pids, 3_000)).toEqual([]);
  });

  it("reports an app-server that exits at once as a provider error, without waiting for the timeout", async () => {
    const fake = fakeCodex("exit 3");
    const started = Date.now();
    const status = await readRuntimeCredentialLiveStatus(fake.cred, { env: fake.env, timeoutMs: 10_000 });
    expect(status.error?.code).toBe("provider_error");
    expect(status.error?.message).toContain("exited before answering");
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(await waitGone(fake.pids(), 3_000)).toEqual([]);
  });

  it("reports a refused initialize as a provider error with its code", async () => {
    const fake = fakeCodex(
      ['read l; echo \'{"id":1,"error":{"code":-32001,"message":"not signed in"}}\'', "exec sleep 300"].join("\n"),
    );
    const status = await readRuntimeCredentialLiveStatus(fake.cred, { env: fake.env, timeoutMs: 10_000 });
    expect(status.error?.code).toBe("provider_error");
    expect(status.error?.message).toContain("code -32001");
    expect(await waitGone(fake.pids(), 3_000)).toEqual([]);
  });

  it("reports a refused account read, with no usage snapshot, as a provider error with its code", async () => {
    const fake = fakeCodex(
      [
        'read l; echo \'{"id":1,"result":{}}\'',
        'read l; read l; echo \'{"id":2,"error":{"code":-32002,"message":"account unavailable"}}\'',
        'read l; echo \'{"id":3,"result":{}}\'',
        "exec sleep 300",
      ].join("\n"),
    );
    const status = await readRuntimeCredentialLiveStatus(fake.cred, { env: fake.env, timeoutMs: 10_000 });
    expect(status.error?.code).toBe("provider_error");
    expect(status.error?.message).toContain("account read (code -32002)");
    expect(await waitGone(fake.pids(), 3_000)).toEqual([]);
  });

  it("passes a JSON-RPC error through as a provider error and stops the child after answering", async () => {
    const fake = fakeCodex(
      [
        'read l; echo \'{"id":1,"result":{}}\'',
        'read l; read l; echo \'{"id":2,"result":{"account":{"type":"chatgpt","email":"person@example.com","planType":"pro"}}}\'',
        'read l; echo \'{"id":3,"error":{"code":-32600,"message":"usage unavailable"}}\'',
        "exec sleep 300",
      ].join("\n"),
    );
    const status = await readRuntimeCredentialLiveStatus(fake.cred, { env: fake.env, timeoutMs: 10_000 });
    expect(status.error?.code).toBe("provider_error");
    expect(status.error?.message).toContain("code -32600");
    expect(status.account).toEqual({ type: "chatgpt", email: "pe***@example.com" });
    expect(await waitGone(fake.pids(), 3_000)).toEqual([]);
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

  it("ignores answer keys outside the known windows", async () => {
    const status = await readRuntimeCredentialLiveStatus(claudeEnvCredential, {
      now: () => NOW,
      env: { FIXTURE_CLAUDE_TOKEN: OAUTH },
      fetchClaudeUsage: async () => ({
        status: 200,
        retryAfterSeconds: null,
        body: {
          five_hour: { utilization: 5, resets_at: null },
          extra_usage: { utilization: 100, resets_at: null, is_enabled: false },
        },
      }),
    });
    expect(status.windows.map((window) => window.name)).toEqual(["five_hour"]);
    expect(status.usageAllowed).toBe(true);
  });

  for (const [label, body] of [
    ["an empty object", {}],
    ["renamed fields", { five_hour: { used: 40, resets: "2027-01-15T10:00:00Z" } }],
    ["a non-numeric utilization", { five_hour: { utilization: "40", resets_at: null } }],
    ["a body that is not an object", "ok"],
  ] as const) {
    it(`reports a 200 with ${label} as an unknown shape, never as no usage`, async () => {
      const status = await readRuntimeCredentialLiveStatus(claudeEnvCredential, {
        now: () => NOW,
        env: { FIXTURE_CLAUDE_TOKEN: OAUTH },
        fetchClaudeUsage: async () => ({ status: 200, retryAfterSeconds: null, body }),
      });
      expect(status.error?.code).toBe("unknown_shape");
      expect(status.windows).toEqual([]);
      expect(status.usageAllowed).toBeNull();
    });
  }

  it("treats a window without utilization as unknown, not as free", async () => {
    const read = (body: unknown) =>
      readRuntimeCredentialLiveStatus(claudeEnvCredential, {
        now: () => NOW,
        env: { FIXTURE_CLAUDE_TOKEN: OAUTH },
        fetchClaudeUsage: async () => ({ status: 200, retryAfterSeconds: null, body }),
      });
    const unknown = await read({ five_hour: { utilization: 20, resets_at: null }, seven_day: { resets_at: null } });
    expect(unknown.error).toBeNull();
    expect(unknown.usageAllowed).toBeNull();
    clearRuntimeCredentialLiveStatusCache();
    const blocked = await read({ five_hour: { utilization: 100, resets_at: null }, seven_day: { resets_at: null } });
    expect(blocked.usageAllowed).toBe(false);
  });

  it("reads the token from the binding the Claude runtime uses", async () => {
    let seenToken = "";
    const status = await readRuntimeCredentialLiveStatus(
      credential({
        ...claudeEnvCredential,
        id: "rcred_two_bindings",
        bindings: [
          { ...claudeEnvCredential.bindings[0], targetName: "ANTHROPIC_BASE_URL", secretRef: "env:FIXTURE_OTHER" },
          claudeEnvCredential.bindings[0],
        ],
      }),
      {
        now: () => NOW,
        env: { FIXTURE_OTHER: "not-a-token", FIXTURE_CLAUDE_TOKEN: OAUTH },
        fetchClaudeUsage: async ({ token }) => {
          seenToken = token;
          return { status: 200, retryAfterSeconds: null, body: { five_hour: { utilization: 1, resets_at: null } } };
        },
      },
    );
    expect(status.error).toBeNull();
    expect(seenToken).toBe(OAUTH);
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

  it("caches an inference-only answer from the provider instead of asking again", async () => {
    let calls = 0;
    const deps = {
      now: () => NOW,
      env: { FIXTURE_CLAUDE_TOKEN: OAUTH },
      fetchClaudeUsage: async () => {
        calls += 1;
        return {
          status: 403,
          retryAfterSeconds: null,
          body: { error: { details: { error_code: "oauth_scope_insufficient" } } },
        };
      },
    };
    expect((await readRuntimeCredentialLiveStatus(claudeEnvCredential, deps)).error?.code).toBe("unsupported");
    expect((await readRuntimeCredentialLiveStatus(claudeEnvCredential, deps)).error?.code).toBe("unsupported");
    expect(calls).toBe(1);
  });

  it("keeps retry-after unknown when the provider does not send it", async () => {
    expect(parseRetryAfterSeconds(null)).toBeNull();
    expect(parseRetryAfterSeconds("")).toBeNull();
    expect(parseRetryAfterSeconds("Wed, 21 Oct 2026 07:28:00 GMT")).toBeNull();
    expect(parseRetryAfterSeconds(" 120 ")).toBe(120);
    expect(parseRetryAfterSeconds("0")).toBe(0);
    const status = await readRuntimeCredentialLiveStatus(claudeEnvCredential, {
      now: () => NOW,
      env: { FIXTURE_CLAUDE_TOKEN: OAUTH },
      fetchClaudeUsage: async () => ({ status: 429, retryAfterSeconds: null, body: null }),
    });
    expect(status.error?.code).toBe("provider_rate_limited");
    expect(status.error?.retryAfterMs).toBeNull();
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

  it("does not probe a disabled credential", async () => {
    const status = await readRuntimeCredentialLiveStatus(credential({ ...claudeEnvCredential, enabled: false }), {
      now: () => NOW,
      env: { FIXTURE_CLAUDE_TOKEN: OAUTH },
      fetchClaudeUsage: async () => {
        throw new Error("must not be called");
      },
    });
    expect(status.error?.code).toBe("disabled");
  });

  it("reads again when the secret source changes and never caches a missing secret", async () => {
    let calls = 0;
    const deps = {
      now: () => NOW,
      env: { FIXTURE_CLAUDE_TOKEN: OAUTH, FIXTURE_NEW_TOKEN: OAUTH },
      fetchClaudeUsage: async () => {
        calls += 1;
        return { status: 200, retryAfterSeconds: null, body: { five_hour: { utilization: 1, resets_at: null } } };
      },
    };
    await readRuntimeCredentialLiveStatus(claudeEnvCredential, deps);
    const rebound = credential({
      ...claudeEnvCredential,
      bindings: [{ ...claudeEnvCredential.bindings[0], secretRef: "env:FIXTURE_NEW_TOKEN" }],
    });
    await readRuntimeCredentialLiveStatus(rebound, deps);
    expect(calls).toBe(2);
    // Once the variable is set, the next read goes to the provider instead of a cached failure.
    const fresh = credential({
      ...claudeEnvCredential,
      id: "rcred_fresh",
      bindings: [{ ...claudeEnvCredential.bindings[0], secretRef: "env:FIXTURE_LATE_TOKEN" }],
    });
    expect((await readRuntimeCredentialLiveStatus(fresh, { ...deps, env: {} })).error?.code).toBe("secret_unavailable");
    await readRuntimeCredentialLiveStatus(fresh, { ...deps, env: { FIXTURE_LATE_TOKEN: OAUTH } });
    expect(calls).toBe(3);
  });

  it("answers credentials past the command deadline as timeouts without calling the provider", async () => {
    let calls = 0;
    const statuses = await readRuntimeCredentialLiveStatuses(
      [1, 2, 3, 4, 5].map((n) => credential({ ...claudeEnvCredential, id: `rcred_deadline_${n}` })),
      {
        now: () => NOW,
        deadlineAt: NOW,
        env: { FIXTURE_CLAUDE_TOKEN: OAUTH },
        fetchClaudeUsage: async () => {
          calls += 1;
          return { status: 200, retryAfterSeconds: null, body: { five_hour: { utilization: 1, resets_at: null } } };
        },
      },
    );
    expect(calls).toBe(0);
    expect(statuses.map((item) => item.error?.code)).toEqual(["timeout", "timeout", "timeout", "timeout", "timeout"]);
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

  it("redacts bearer values, JWTs and long opaque tokens, not only provider keys", () => {
    const jwt = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiJmaXh0dXJlIn0", "c2lnbmF0dXJlZml4dHVyZQ"].join(".");
    const opaque = "A".repeat(20) + "b1".repeat(15);
    const text = redact(`Authorization: Bearer abc.def-123 token=${jwt} raw ${opaque} key ${OAUTH} ok`);
    expect(text).not.toContain("abc.def-123");
    expect(text).not.toContain(jwt);
    expect(text).not.toContain(opaque);
    expect(text).not.toContain(OAUTH);
    expect(text).toContain("ok");
    expect(redact("the Codex app-server exited before answering (exit 3)")).toBe(
      "the Codex app-server exited before answering (exit 3)",
    );
  });

  it("masks e-mail addresses", () => {
    expect(maskEmail("person@example.com")).toBe("pe***@example.com");
    expect(maskEmail("a@example.com")).toBe("a***@example.com");
    expect(maskEmail("no-at-sign")).toBe("***");
    expect(maskEmail(null)).toBeNull();
  });
});
