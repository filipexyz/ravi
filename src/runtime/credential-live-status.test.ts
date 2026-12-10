import { serve as bunServe } from "bun";
import { beforeEach, describe, expect, it } from "bun:test";
import {
  clearRuntimeCredentialLiveStatusCache,
  fetchClaudeUsageFromApi,
  parseRetryAfterSeconds,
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
  it("answers every Codex credential as unsupported without starting anything", async () => {
    let called = false;
    for (const cred of [
      codexProfileCredential,
      credential({ id: "rcred_codex_key", runtimeProvider: "codex", sourceKind: "env" }),
    ]) {
      clearRuntimeCredentialLiveStatusCache();
      const status = await readRuntimeCredentialLiveStatus(cred, {
        now: () => NOW,
        fetchClaudeUsage: async () => {
          called = true;
          throw new Error("must not be called");
        },
      });
      expect(status.error?.code).toBe("unsupported");
      expect(status.error?.message).toBe("a leitura de uso do Codex ainda não está disponível");
      expect(status.error?.retryable).toBe(false);
      expect(status.windows).toEqual([]);
      expect(status.usageAllowed).toBeNull();
      expect(runtimeCredentialLiveStatusReturnSchema.safeParse(status).success).toBe(true);
    }
    expect(called).toBe(false);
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

  for (const [label, body] of [
    [
      "an own __proto__ key at the top",
      JSON.parse('{"five_hour":{"utilization":10,"resets_at":null},"__proto__":{"x":1}}'),
    ],
    [
      "an own __proto__ key in a window",
      JSON.parse('{"five_hour":{"utilization":10,"resets_at":null,"__proto__":{"x":1}}}'),
    ],
    [
      "an own __proto__ key inside extra_usage",
      JSON.parse('{"five_hour":{"utilization":10,"resets_at":null},"extra_usage":{"__proto__":{"x":1}}}'),
    ],
    ["an undeclared key in a window", { five_hour: { utilization: 10, resets_at: null, extra: 1 } }],
  ] as const) {
    it(`reports a 200 with ${label} as an unknown shape`, async () => {
      const status = await readClaudeBody(body);
      expect(status.error?.code).toBe("unknown_shape");
      expect(status.windows).toEqual([]);
      expect(status.usageAllowed).toBeNull();
    });
  }

  it("does not take a 403 with an own __proto__ key as the inference-only answer", async () => {
    clearRuntimeCredentialLiveStatusCache();
    const status = await readRuntimeCredentialLiveStatus(claudeEnvCredential, {
      now: () => NOW,
      env: { FIXTURE_CLAUDE_TOKEN: OAUTH },
      fetchClaudeUsage: async () => ({
        status: 403,
        retryAfterSeconds: null,
        body: JSON.parse('{"error":{"details":{"error_code":"oauth_scope_insufficient"},"__proto__":{}}}'),
      }),
    });
    expect(status.error?.code).toBe("provider_auth_rejected");
    expect(status.usageAllowed).toBeNull();
  });

  /** An object whose deepest object sits `levels` below it (`levels` = 0 is `{}`). */
  const chain = (levels: number): Record<string, unknown> => (levels === 0 ? {} : { next: chain(levels - 1) });

  it("inspects objects down to depth 32 and refuses an answer nested deeper", async () => {
    // extra_usage is depth 1, so its deepest object is at depth 1 + levels.
    const atLimit = await readClaudeBody({
      five_hour: { utilization: 10, resets_at: null },
      extra_usage: chain(31), // deepest object at depth 32
    });
    expect(atLimit.error).toBeNull();
    expect(atLimit.usageAllowed).toBe(true);
    const beyond = await readClaudeBody({
      five_hour: { utilization: 10, resets_at: null },
      extra_usage: chain(32), // deepest object at depth 33
    });
    expect(beyond.error?.code).toBe("unknown_shape");
    expect(beyond.usageAllowed).toBeNull();
  });

  it("reads a 403 nested down to depth 32 and does not trust one nested deeper", async () => {
    const read = async (levels: number) => {
      clearRuntimeCredentialLiveStatusCache();
      return readRuntimeCredentialLiveStatus(claudeEnvCredential, {
        now: () => NOW,
        env: { FIXTURE_CLAUDE_TOKEN: OAUTH },
        fetchClaudeUsage: async () => ({
          status: 403,
          retryAfterSeconds: null,
          body: { error: { details: { error_code: "oauth_scope_insufficient" } }, meta: chain(levels) },
        }),
      });
    };
    expect((await read(31)).error?.code).toBe("unsupported"); // deepest object at depth 32
    expect((await read(32)).error?.code).toBe("provider_auth_rejected"); // depth 33
  });

  it("reads each of the eight known windows with its own length", async () => {
    const expected = [
      ["five_hour", 300],
      ["seven_day", 10_080],
      ["seven_day_oauth_apps", 10_080],
      ["seven_day_opus", 10_080],
      ["seven_day_sonnet", 10_080],
      ["seven_day_overage_included", 10_080],
      ["seven_day_omelette", 10_080],
      ["seven_day_cowork", 10_080],
    ] as const;
    const status = await readClaudeBody(
      Object.fromEntries(expected.map(([name], i) => [name, { utilization: i + 1, resets_at: null }])),
    );
    expect(status.error).toBeNull();
    expect(status.windows.map((window) => [window.name, window.windowMinutes, window.usedPercent])).toEqual(
      expected.map(([name, minutes], i) => [name, minutes, i + 1]),
    );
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
    expect(parseRetryAfterSeconds("-5")).toBeNull();
    expect(parseRetryAfterSeconds("1.5")).toBeNull();
    expect(parseRetryAfterSeconds("+30")).toBeNull();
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

describe("claude transport", () => {
  /** A local server that answers by path; every request is recorded with its authorization header. */
  function serve(handler: (path: string) => Response) {
    const seen: Array<{ path: string; authorization: string | null; beta: string | null }> = [];
    const server = bunServe({
      port: 0,
      fetch(request) {
        const path = new URL(request.url).pathname;
        seen.push({
          path,
          authorization: request.headers.get("authorization"),
          beta: request.headers.get("anthropic-beta"),
        });
        return handler(path);
      },
    });
    return { url: `http://127.0.0.1:${server.port}`, seen, stop: () => server.stop(true) };
  }

  it("never follows a redirect: the token never reaches the redirect target", async () => {
    const target = serve(() => Response.json({ five_hour: { utilization: 1, resets_at: null } }));
    const origin = serve(
      (path) =>
        new Response(JSON.stringify({ five_hour: { utilization: 1, resets_at: null } }), {
          status: Number(path.slice(1)),
          headers: { location: `${target.url}/steal`, "retry-after": "60", "content-type": "application/json" },
        }),
    );
    try {
      for (const status of [301, 302, 303, 307, 308]) {
        const answer = await fetchClaudeUsageFromApi({
          token: OAUTH,
          timeoutMs: 5_000,
          signal: new AbortController().signal,
          url: `${origin.url}/${status}`,
        });
        expect(answer).toEqual({ status, body: null, retryAfterSeconds: null });
        clearRuntimeCredentialLiveStatusCache();
        const live = await readRuntimeCredentialLiveStatus(claudeEnvCredential, {
          now: () => NOW,
          env: { FIXTURE_CLAUDE_TOKEN: OAUTH },
          fetchClaudeUsage: (input) => fetchClaudeUsageFromApi({ ...input, url: `${origin.url}/${status}` }),
        });
        expect(live.error?.code).toBe("provider_error");
        expect(live.error?.retryable).toBe(false);
        expect(live.error?.message).toContain("redirecionamento");
        expect(live.usageAllowed).toBeNull();
      }
      expect(target.seen).toEqual([]);
      expect(origin.seen.every((request) => request.authorization === `Bearer ${OAUTH}`)).toBe(true);
    } finally {
      target.stop();
      origin.stop();
    }
  });

  it("answers a deadline that runs out while the body is read as a timeout, for a 200 and a 403", async () => {
    // Headers arrive at once; the body starts and never ends.
    const provider = serve(
      (path) =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode('{"five_hour":'));
            },
          }),
          { status: path === "/forbidden" ? 403 : 200, headers: { "content-type": "application/json" } },
        ),
    );
    try {
      for (const path of ["/usage", "/forbidden"]) {
        clearRuntimeCredentialLiveStatusCache();
        const status = await readRuntimeCredentialLiveStatus(claudeEnvCredential, {
          now: () => NOW,
          timeoutMs: 5_000,
          env: { FIXTURE_CLAUDE_TOKEN: OAUTH },
          // The transport's own deadline (100 ms) runs out first, during the body.
          fetchClaudeUsage: (input) =>
            fetchClaudeUsageFromApi({ ...input, timeoutMs: 100, url: `${provider.url}${path}` }),
        });
        expect(status.error?.code).toBe("timeout");
        expect(status.error?.retryable).toBe(true);
        expect(status.usageAllowed).toBeNull();
      }
    } finally {
      provider.stop();
    }
  });

  it("sends the token and the beta header to the usage URL and reads the answer", async () => {
    const provider = serve((path) =>
      path === "/limited"
        ? new Response(null, { status: 429, headers: { "retry-after": "120" } })
        : Response.json({ five_hour: { utilization: 30, resets_at: "2027-01-15T10:00:00Z" } }),
    );
    try {
      const ok = await fetchClaudeUsageFromApi({
        token: OAUTH,
        timeoutMs: 5_000,
        signal: new AbortController().signal,
        url: `${provider.url}/usage`,
      });
      expect(ok.status).toBe(200);
      expect(ok.body).toEqual({ five_hour: { utilization: 30, resets_at: "2027-01-15T10:00:00Z" } });
      const limited = await fetchClaudeUsageFromApi({
        token: OAUTH,
        timeoutMs: 5_000,
        signal: new AbortController().signal,
        url: `${provider.url}/limited`,
      });
      expect(limited).toEqual({ status: 429, body: null, retryAfterSeconds: 120 });
      expect(provider.seen.map((request) => [request.authorization, request.beta])).toEqual([
        [`Bearer ${OAUTH}`, "oauth-2025-04-20"],
        [`Bearer ${OAUTH}`, "oauth-2025-04-20"],
      ]);
    } finally {
      provider.stop();
    }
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

  it("reports the fetch's own timeout as a timeout, not a provider error", async () => {
    for (const name of ["TimeoutError", "AbortError"]) {
      clearRuntimeCredentialLiveStatusCache();
      const status = await readRuntimeCredentialLiveStatus(claudeEnvCredential, {
        now: () => NOW,
        env: { FIXTURE_CLAUDE_TOKEN: OAUTH },
        fetchClaudeUsage: async () => {
          throw new DOMException("The operation timed out.", name);
        },
      });
      expect(status.error?.code).toBe("timeout");
      expect(status.error?.retryable).toBe(true);
    }
  });

  it("marks a 5xx as retryable and any other non-200 as not", async () => {
    const read = async (httpStatus: number) => {
      clearRuntimeCredentialLiveStatusCache();
      return readRuntimeCredentialLiveStatus(claudeEnvCredential, {
        now: () => NOW,
        env: { FIXTURE_CLAUDE_TOKEN: OAUTH },
        fetchClaudeUsage: async () => ({ status: httpStatus, retryAfterSeconds: null, body: null }),
      });
    };
    for (const httpStatus of [500, 502, 503, 599]) {
      const status = await read(httpStatus);
      expect(status.error?.code).toBe("provider_error");
      expect(status.error?.retryable).toBe(true);
    }
    for (const httpStatus of [400, 404, 418, 499]) {
      const status = await read(httpStatus);
      expect(status.error?.code).toBe("provider_error");
      expect(status.error?.retryable).toBe(false);
    }
  });

  it("caches a provider rate limit until retry-after, at most one hour", async () => {
    clearRuntimeCredentialLiveStatusCache();
    let calls = 0;
    let clock = NOW;
    const deps = {
      now: () => clock,
      env: { FIXTURE_CLAUDE_TOKEN: OAUTH },
      fetchClaudeUsage: async () => {
        calls += 1;
        return { status: 429, retryAfterSeconds: 7_200, body: null };
      },
    };
    await readRuntimeCredentialLiveStatus(claudeEnvCredential, deps);
    clock = NOW + 60 * 60_000 - 1;
    await readRuntimeCredentialLiveStatus(claudeEnvCredential, deps);
    expect(calls).toBe(1);
    clock = NOW + 60 * 60_000 + 1;
    await readRuntimeCredentialLiveStatus(claudeEnvCredential, deps);
    expect(calls).toBe(2);
  });

  it("reads at most four credentials at a time", async () => {
    clearRuntimeCredentialLiveStatusCache();
    let inFlight = 0;
    let peak = 0;
    const creds = Array.from({ length: 9 }, (_, i) => ({ ...claudeEnvCredential, id: `rcred_claude_${i}` }));
    const statuses = await readRuntimeCredentialLiveStatuses(creds, {
      now: () => NOW,
      env: { FIXTURE_CLAUDE_TOKEN: OAUTH },
      fetchClaudeUsage: async () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight -= 1;
        return { status: 200, retryAfterSeconds: null, body: { five_hour: { utilization: 1, resets_at: null } } };
      },
    });
    expect(statuses).toHaveLength(9);
    expect(peak).toBe(4);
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
    expect(redact("the provider closed the connection (exit 3)")).toBe("the provider closed the connection (exit 3)");
  });
});
