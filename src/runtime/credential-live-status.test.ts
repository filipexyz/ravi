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

  const readCodexSnapshot = (snapshot: Record<string, unknown>) => {
    clearRuntimeCredentialLiveStatusCache();
    return readRuntimeCredentialLiveStatus(codexProfileCredential, {
      now: () => NOW,
      readCodexAccount: async () => snapshot,
    });
  };
  const validWindow = { usedPercent: 42, windowDurationMins: 300, resetsAt: 1_800_000_100 };
  const withRate = (rate: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
    account: { account: { type: "chatgpt", email: "person@example.com", planType: "pro" } },
    rateLimits: { ordinaryUsageAllowed: true, rateLimits: { limitId: "codex", ...rate }, ...extra },
  });

  it("reports a refused account read as a provider error even when the rate limits came back", async () => {
    const status = await readCodexSnapshot({
      account: undefined,
      accountError: { code: -32101, message: "account backend unavailable" },
      rateLimits: { ordinaryUsageAllowed: true, rateLimits: { limitId: "codex", primary: validWindow } },
    });
    expect(status.error?.code).toBe("provider_error");
    expect(status.error?.message).toContain("code -32101");
    expect(status.error?.retryable).toBe(true);
    expect(status.windows).toEqual([]);
    expect(status.usageAllowed).toBeNull();
    expect(runtimeCredentialLiveStatusReturnSchema.safeParse(status).success).toBe(true);
  });

  for (const [label, snapshot] of [
    ["an empty credits object and no window", withRate({ credits: {} })],
    ["credits without the unlimited flag", withRate({ credits: { hasCredits: true, balance: "5" } })],
    ["credits flags that are strings", withRate({ credits: { hasCredits: "true", unlimited: "false" } })],
    ["credits that are not an object", withRate({ primary: validWindow, credits: "lots" })],
    ["a credit balance that is a number", withRate({ credits: { hasCredits: true, unlimited: false, balance: 5 } })],
    [
      "a renamed usage field and a backend that says allowed",
      withRate({ primary: { used: 10, windowDurationMins: 300 } }),
    ],
    ["a used percentage that is a string", withRate({ primary: { ...validWindow, usedPercent: "42" } })],
    ["a negative used percentage", withRate({ primary: { ...validWindow, usedPercent: -5 } })],
    ["a used percentage above 100", withRate({ primary: { ...validWindow, usedPercent: 140 } })],
    ["a NaN used percentage", withRate({ primary: { ...validWindow, usedPercent: Number.NaN } })],
    ["an infinite used percentage", withRate({ primary: { ...validWindow, usedPercent: Number.POSITIVE_INFINITY } })],
    ["a window length of zero", withRate({ primary: { ...validWindow, windowDurationMins: 0 } })],
    ["a window length that is a string", withRate({ primary: { ...validWindow, windowDurationMins: "300" } })],
    ["a reset time that is negative", withRate({ primary: { ...validWindow, resetsAt: -1 } })],
    ["a reset time that is an ISO string", withRate({ primary: { ...validWindow, resetsAt: "2027-01-01T00:00:00Z" } })],
    ["a primary window that is a number", withRate({ primary: 42 })],
    [
      "a primary window that is a string next to a valid secondary",
      withRate({ primary: "42%", secondary: validWindow }),
    ],
    ["a valid primary and a broken secondary", withRate({ primary: validWindow, secondary: { usedPercent: "x" } })],
    ["a usage permission that is a string", withRate({ primary: validWindow }, { ordinaryUsageAllowed: "yes" })],
    ["a limit-reached type that is not a string", withRate({ primary: validWindow, rateLimitReachedType: 1 })],
    ["a spend-control flag that is not a boolean", withRate({ primary: validWindow, spendControlReached: "yes" })],
    ["buckets that are not an object", withRate({ primary: validWindow }, { rateLimitsByLimitId: "codex" })],
    ["a bucket that is not an object", withRate({ primary: validWindow }, { rateLimitsByLimitId: { other: 7 } })],
    [
      "a bucket with a broken window",
      withRate({ primary: validWindow }, { rateLimitsByLimitId: { other: { primary: { usedPercent: 101 } } } }),
    ],
    ["an empty rate-limit snapshot", withRate({})],
    ["a rate-limit snapshot that is an array", { rateLimits: { rateLimits: [validWindow] } }],
  ] as const) {
    it(`reports usage with ${label} as an unknown shape, never as a read`, async () => {
      const status = await readCodexSnapshot(snapshot as Record<string, unknown>);
      expect(status.error?.code).toBe("unknown_shape");
      expect(status.error?.retryable).toBe(false);
      expect(status.windows).toEqual([]);
      expect(status.usageAllowed).toBeNull();
      expect(status.credits).toBeNull();
      expect(runtimeCredentialLiveStatusReturnSchema.safeParse(status).success).toBe(true);
    });
  }

  for (const [label, snapshot] of [
    [
      "a bucket that repeats the main id with a window above 100",
      withRate(
        { primary: { usedPercent: 10 } },
        { rateLimitsByLimitId: { codex: { limitId: "codex", primary: { usedPercent: 101 } } } },
      ),
    ],
    [
      "another bucket with empty credits",
      withRate(
        { primary: { usedPercent: 10 } },
        { rateLimitsByLimitId: { other: { limitId: "other", primary: { usedPercent: 5 }, credits: {} } } },
      ),
    ],
    [
      "a deduplicated bucket with a broken flag",
      withRate(
        { primary: { usedPercent: 10 } },
        { rateLimitsByLimitId: { codex: { limitId: "codex", spendControlReached: "yes" } } },
      ),
    ],
    ["a reset time past what a Date can hold", withRate({ primary: { usedPercent: 20, resetsAt: 1e20 } })],
    ["a limit id with a line break", withRate({ limitId: "codex\nusage blocked", primary: { usedPercent: 20 } })],
    ["a plan with spaces", withRate({ planType: "pro plan", primary: { usedPercent: 20 } })],
    ["a credit balance with text", withRate({ credits: { hasCredits: true, unlimited: false, balance: "5\nmore" } })],
    [
      "an account e-mail with a line break",
      { ...withRate({ primary: { usedPercent: 20 } }), account: { account: { type: "chatgpt", email: "a@b.c\nx" } } },
    ],
    [
      "an account type that is not an identifier",
      { ...withRate({ primary: { usedPercent: 20 } }), account: { account: { type: { nested: true } } } },
    ],
    ["an account answer that is a string", { ...withRate({ primary: { usedPercent: 20 } }), account: "chatgpt" }],
    [
      "a per-limit bucket that is null",
      withRate({ primary: { usedPercent: 10 } }, { rateLimitsByLimitId: { other: null } }),
    ],
    [
      "a bucket key that is not an identifier and no limit id",
      withRate(
        { primary: { usedPercent: 10 } },
        { rateLimitsByLimitId: { "fixture@example.test": { primary: { usedPercent: 5 } } } },
      ),
    ],
    [
      "an account e-mail with a control character",
      {
        ...withRate({ primary: { usedPercent: 20 } }),
        account: { account: { type: "chatgpt", email: "\u0000a@b.c", planType: "pro" } },
      },
    ],
    [
      "an account plan outside the protocol while the main plan is valid",
      {
        ...withRate({ planType: "pro", primary: { usedPercent: 20 } }),
        account: { account: { type: "chatgpt", planType: "pro plan" } },
      },
    ],
    ["an undeclared key in a window", withRate({ primary: { usedPercent: 20, extra: 1 } })],
    ["an undeclared key in a snapshot", withRate({ primary: { usedPercent: 20 }, surprise: 1 })],
    [
      "an undeclared key in a per-limit bucket",
      withRate(
        { primary: { usedPercent: 20 } },
        { rateLimitsByLimitId: { other: { primary: { usedPercent: 5 }, surprise: 1 } } },
      ),
    ],
    [
      "an undeclared key in the account answer",
      { ...withRate({ primary: { usedPercent: 20 } }), account: { account: null, surprise: 1 } },
    ],
    [
      "an undeclared key in the account",
      { ...withRate({ primary: { usedPercent: 20 } }), account: { account: { type: "apiKey", surprise: 1 } } },
    ],
    [
      "an account type outside the protocol",
      { ...withRate({ primary: { usedPercent: 20 } }), account: { account: { type: "other" } } },
    ],
    ["an undeclared key at the top", withRate({ primary: { usedPercent: 20 } }, { surprise: true })],
  ] as const) {
    it(`reports usage with ${label} as an unknown shape, before any bucket is chosen`, async () => {
      const status = await readCodexSnapshot(snapshot as Record<string, unknown>);
      expect(status.error?.code).toBe("unknown_shape");
      expect(status.windows).toEqual([]);
      expect(status.usageAllowed).toBeNull();
      expect(status.credits).toBeNull();
      expect(runtimeCredentialLiveStatusReturnSchema.safeParse(status).success).toBe(true);
    });
  }

  it("keeps provider keys, ids and RPC text out of every diagnostic", async () => {
    const SENTINEL = "acct-sentinel-7f3a";
    const cases: Record<string, unknown>[] = [
      {
        account: undefined,
        accountError: { code: -32101, message: `account ${SENTINEL}@example.com is suspended` },
        rateLimits: { rateLimits: { limitId: "codex", primary: validWindow } },
      },
      { rateLimitsError: { code: -32603, message: `no limits for ${SENTINEL}` } },
      withRate({ primary: validWindow }, { rateLimitsByLimitId: { [SENTINEL]: { primary: { usedPercent: "x" } } } }),
      withRate({ primary: validWindow }, { rateLimitsByLimitId: { [SENTINEL]: 7 } }),
    ];
    for (const snapshot of cases) {
      const status = await readCodexSnapshot(snapshot);
      expect(status.error).not.toBeNull();
      expect(JSON.stringify(status)).not.toContain(SENTINEL);
    }
    clearRuntimeCredentialLiveStatusCache();
    const claude = await readRuntimeCredentialLiveStatus(claudeEnvCredential, {
      now: () => NOW,
      env: { FIXTURE_CLAUDE_TOKEN: OAUTH },
      fetchClaudeUsage: async () => ({
        status: 200,
        retryAfterSeconds: null,
        body: { five_hour: { utilization: 10, resets_at: null }, seven_day_acct_sentinel_7f3a: { utilization: "x" } },
      }),
    });
    expect(claude.error?.code).toBe("unknown_shape");
    expect(JSON.stringify(claude)).not.toContain("sentinel");
  });

  it("reads an account without a usage limit from its credit flags", async () => {
    const status = await readCodexSnapshot(withRate({ credits: { hasCredits: true, unlimited: true, balance: null } }));
    expect(status.error).toBeNull();
    expect(status.windows).toEqual([]);
    expect(status.credits).toEqual({ hasCredits: true, unlimited: true, balance: null });
    expect(status.usageAllowed).toBe(true);
    expect(runtimeCredentialLiveStatusReturnSchema.safeParse(status).success).toBe(true);
  });

  it("keeps 0 and 100 as real readings and a missing window length or reset as unknown", async () => {
    const status = await readCodexSnapshot(
      withRate({
        primary: { usedPercent: 0 },
        secondary: { usedPercent: 100, windowDurationMins: null, resetsAt: null },
      }),
    );
    expect(status.error).toBeNull();
    expect(status.windows).toEqual([
      { name: "codex", usedPercent: 0, windowMinutes: null, resetAt: null },
      { name: "codex:secondary", usedPercent: 100, windowMinutes: null, resetAt: null },
    ]);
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

  for (const [label, accountLine, code, fragment] of [
    [
      "an error object with a code",
      `{"id":2,"error":{"code":-32101,"message":"acct-sentinel-7f3a"}}`,
      "provider_error",
      "code -32101",
    ],
    ["an error that is a string", `{"id":2,"error":"acct-sentinel-7f3a"}`, "provider_error", "malformed"],
    ["an error that is null", `{"id":2,"error":null}`, "provider_error", "malformed"],
    [
      "an error beside a result",
      `{"id":2,"error":{"code":-1},"result":{"account":{"type":"chatgpt","email":"person@example.com","planType":"pro"}}}`,
      "provider_error",
      "malformed",
    ],
    ["no result and no error", `{"id":2}`, "provider_error", "malformed"],
    ["an error code that is not an integer", `{"id":2,"error":{"code":"x"}}`, "provider_error", "malformed"],
    [
      "an unknown envelope key",
      `{"id":2,"result":{"account":{"type":"chatgpt","email":"person@example.com","planType":"pro"}},"extra":1}`,
      "provider_error",
      "malformed",
    ],
    [
      "a response to an id it never sent",
      `{"id":9,"result":{"account":{"type":"chatgpt","email":"person@example.com","planType":"pro"}}}`,
      "provider_error",
      "did not send",
    ],
  ] as const) {
    it(`fails the read when the account answer is ${label}, never reads it as no error`, async () => {
      const fake = fakeCodex(
        [
          'read l; echo \'{"id":1,"result":{}}\'',
          `read l; read l; echo '${accountLine}'`,
          `read l; echo '{"id":3,"result":{"ordinaryUsageAllowed":true,"rateLimits":{"limitId":"codex","primary":{"usedPercent":10}}}}'`,
          "exec sleep 300",
        ].join("\n"),
      );
      const status = await readRuntimeCredentialLiveStatus(fake.cred, { env: fake.env, timeoutMs: 10_000 });
      expect(status.error?.code).toBe(code);
      expect(status.error?.message).toContain(fragment);
      expect(status.usageAllowed).toBeNull();
      expect(status.windows).toEqual([]);
      expect(JSON.stringify(status)).not.toContain("sentinel");
      expect(runtimeCredentialLiveStatusReturnSchema.safeParse(status).success).toBe(true);
      expect(await waitGone(fake.pids(), 3_000)).toEqual([]);
    });
  }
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

  const readClaudeBody = (body: unknown) => {
    clearRuntimeCredentialLiveStatusCache();
    return readRuntimeCredentialLiveStatus(claudeEnvCredential, {
      now: () => NOW,
      env: { FIXTURE_CLAUDE_TOKEN: OAUTH },
      fetchClaudeUsage: async () => ({ status: 200, retryAfterSeconds: null, body }),
    });
  };

  for (const [label, body] of [
    [
      "a known window without utilization next to a valid one",
      { five_hour: { utilization: 20, resets_at: null }, seven_day: { resets_at: null } },
    ],
    [
      "an exhausted window next to one without utilization",
      { five_hour: { utilization: 100, resets_at: null }, seven_day: { resets_at: null } },
    ],
    ["a negative utilization", { five_hour: { utilization: -1, resets_at: null } }],
    ["a utilization above 100", { five_hour: { utilization: 100.5, resets_at: null } }],
    ["a NaN utilization", { five_hour: { utilization: Number.NaN, resets_at: null } }],
    ["an infinite utilization", { five_hour: { utilization: Number.POSITIVE_INFINITY, resets_at: null } }],
    ["a boolean utilization", { five_hour: { utilization: true, resets_at: null } }],
    ["a reset that is a number", { five_hour: { utilization: 10, resets_at: 1_800_000_000 } }],
    ["a reset that is not a date", { five_hour: { utilization: 10, resets_at: "tomorrow" } }],
    ["a known window that is not an object", { five_hour: "42%" }],
    [
      "a seven_day_* window in an unknown shape",
      { five_hour: { utilization: 10, resets_at: null }, seven_day_opus: [] },
    ],
    ["only an inherited name (toString)", { toString: { utilization: 10, resets_at: null } }],
    ["only windows the account has not started", { five_hour: { utilization: null, resets_at: null } }],
    ["an array body", [{ utilization: 10 }]],
    ["a null body", null],
  ] as const) {
    it(`reports a 200 with ${label} as an unknown shape, never as allowed`, async () => {
      const status = await readClaudeBody(body);
      expect(status.error?.code).toBe("unknown_shape");
      expect(status.error?.retryable).toBe(false);
      expect(status.windows).toEqual([]);
      expect(status.usageAllowed).toBeNull();
      expect(status.limitReached).toBeNull();
      expect(runtimeCredentialLiveStatusReturnSchema.safeParse(status).success).toBe(true);
    });
  }

  for (const [label, reset] of [
    ["a free-form date the JavaScript parser accepts", "March 1, 2027 00:00:00 GMT"],
    ["a day that does not exist", "2027-02-30T00:00:00Z"],
    ["hour 24", "2027-01-15T24:00:00Z"],
    ["no offset", "2027-01-15T10:00:00"],
    ["a date only", "2027-01-15"],
    ["minute 60", "2027-01-15T10:60:00Z"],
  ] as const) {
    it(`reports a reset time with ${label} as an unknown shape`, async () => {
      const status = await readClaudeBody({ five_hour: { utilization: 20, resets_at: reset } });
      expect(status.error?.code).toBe("unknown_shape");
      expect(status.usageAllowed).toBeNull();
    });
  }

  it("reports a window key outside the allowlist as an unknown shape, never ignored or shown", async () => {
    for (const key of [
      "seven_day_Opus\nusage blocked",
      `seven_day_${"x".repeat(41)}`,
      "seven_day_new_model",
      "toString",
    ]) {
      const status = await readClaudeBody({
        five_hour: { utilization: 12, resets_at: null },
        [key]: { utilization: 99, resets_at: null },
      });
      expect(status.error?.code).toBe("unknown_shape");
      expect(status.windows).toEqual([]);
      expect(status.usageAllowed).toBeNull();
      expect(JSON.stringify(status)).not.toContain(key.slice(10, 20) || key);
    }
  });

  it("reports a window with no utilization but a reset time as an unknown shape", async () => {
    const status = await readClaudeBody({
      five_hour: { utilization: 20, resets_at: null },
      seven_day: { utilization: null, resets_at: "2027-01-20T13:00:00Z" },
    });
    expect(status.error?.code).toBe("unknown_shape");
    expect(status.usageAllowed).toBeNull();
  });

  it("keeps years 0 to 99 as written in a reset time", async () => {
    const status = await readClaudeBody({ five_hour: { utilization: 20, resets_at: "0099-01-01T12:00:00Z" } });
    expect(status.error).toBeNull();
    expect(new Date(status.windows[0]?.resetAt ?? Number.NaN).getUTCFullYear()).toBe(99);
  });

  it("accepts ISO instants with Z, an offset and fractional seconds", async () => {
    const status = await readClaudeBody({
      five_hour: { utilization: 20, resets_at: "2027-01-15T10:00:00.123+03:00" },
      seven_day: { utilization: 30, resets_at: "2028-02-29T23:59:59Z" },
    });
    expect(status.error).toBeNull();
    expect(status.windows.map((window) => window.resetAt)).toEqual([
      Date.parse("2027-01-15T10:00:00.123+03:00"),
      Date.parse("2028-02-29T23:59:59Z"),
    ]);
  });

  it("skips a window the account has not started and keeps the bounds 0 and 100 as real readings", async () => {
    const fresh = await readClaudeBody({
      five_hour: { utilization: 0, resets_at: null },
      seven_day: { utilization: null, resets_at: null },
      seven_day_opus: null,
    });
    expect(fresh.error).toBeNull();
    expect(fresh.windows.map((window) => [window.name, window.usedPercent])).toEqual([["five_hour", 0]]);
    expect(fresh.usageAllowed).toBe(true);
    const exhausted = await readClaudeBody({
      five_hour: { utilization: 3, resets_at: null },
      seven_day_sonnet: { utilization: 100, resets_at: "2027-01-20T13:00:00Z" },
    });
    expect(exhausted.error).toBeNull();
    expect(exhausted.usageAllowed).toBe(false);
    expect(exhausted.limitReached).toBe("rate_limit_reached");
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

  it("keeps a Retry-After too large to hold in milliseconds unknown, and the answer valid", async () => {
    expect(parseRetryAfterSeconds("9".repeat(400))).toBeNull();
    expect(parseRetryAfterSeconds(String(Number.MAX_SAFE_INTEGER))).toBeNull();
    expect(parseRetryAfterSeconds("3600")).toBe(3600);
    const status = await readRuntimeCredentialLiveStatus(claudeEnvCredential, {
      now: () => NOW,
      env: { FIXTURE_CLAUDE_TOKEN: OAUTH },
      fetchClaudeUsage: async () => ({
        status: 429,
        retryAfterSeconds: parseRetryAfterSeconds("9".repeat(400)),
        body: null,
      }),
    });
    expect(status.error?.retryAfterMs).toBeNull();
    expect(runtimeCredentialLiveStatusReturnSchema.safeParse(JSON.parse(JSON.stringify(status))).success).toBe(true);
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
