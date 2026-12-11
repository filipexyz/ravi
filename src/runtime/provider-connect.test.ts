import { chmodSync, existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import {
  createRuntimeCredential,
  listRuntimeCredentials,
  recordRuntimeCredentialFailure,
  setRuntimeCredentialEnabled,
} from "./credential-store.js";
import { getRaviEnvKey, setRaviEnvKey, unsetRaviEnvKey } from "./ravi-env-file.js";
import { classifyRuntimeCredentialFailure } from "./credential-classifier.js";
import { previewRuntimeCredentialResolution, resolveRuntimeCredentialAttemptBinding } from "./credential-resolver.js";
import {
  ANTHROPIC_VERIFY_URL,
  ConnectClaudeError,
  connectClaude,
  planClaudeSecret,
  verifyClaudeSecret,
} from "./provider-connect.js";

const OAUTH = "sk-ant-oat01-connect-fixture-oauth-value";
const API_KEY = "sk-ant-api03-connect-fixture-api-value";

type Call = { url: string; headers: Record<string, string> };

function fakeFetch(status: number, calls: Call[] = []): typeof fetch {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), headers: { ...(init?.headers as Record<string, string>) } });
    return new Response("{}", { status });
  }) as unknown as typeof fetch;
}

function throwingFetch(error: Error): typeof fetch {
  return (async () => {
    throw error;
  }) as unknown as typeof fetch;
}

function envFileText(): string {
  const path = join(process.env.RAVI_STATE_DIR!, ".env");
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

function claudeCredentials() {
  return listRuntimeCredentials({ runtimeProvider: "claude", includeDisabled: true, limit: 500 }).items;
}

describe("planClaudeSecret", () => {
  it("maps sk-ant-oat to the subscription token and sk-ant-api to the API key", () => {
    expect(planClaudeSecret(OAUTH)).toMatchObject({
      kind: "oauth",
      authMethod: "claude-oauth",
      targetEnv: "CLAUDE_CODE_OAUTH_TOKEN",
    });
    expect(planClaudeSecret(API_KEY)).toMatchObject({
      kind: "api-key",
      authMethod: "api-key",
      targetEnv: "ANTHROPIC_API_KEY",
    });
  });

  it("derives one stable slot per secret and different slots for different secrets", () => {
    const a = planClaudeSecret(OAUTH);
    expect(a.slot).toMatch(/^RAVI_CLAUDE_[0-9A-F]{12}$/);
    expect(planClaudeSecret(`  ${OAUTH}\n`).slot).toBe(a.slot);
    expect(planClaudeSecret(API_KEY).slot).not.toBe(a.slot);
    expect(a.slot).not.toContain(OAUTH.slice(10));
  });

  it("refuses anything that is not sk-ant-oat or sk-ant-api, without echoing it", () => {
    for (const value of ["sk-ant-other-xyz123", "sk-proj-openai-value", "ghp_github_value", "plain words"]) {
      try {
        planClaudeSecret(value);
        throw new Error(`expected refusal for ${value}`);
      } catch (error) {
        expect(error).toBeInstanceOf(ConnectClaudeError);
        expect((error as ConnectClaudeError).code).toBe("SECRET_NOT_CLAUDE");
        expect((error as Error).message).not.toContain(value);
      }
    }
    expect(() => planClaudeSecret("   ")).toThrow(ConnectClaudeError);
  });
});

describe("verifyClaudeSecret", () => {
  it("sends the OAuth token as a bearer with the OAuth beta header", async () => {
    const calls: Call[] = [];
    const result = await verifyClaudeSecret(OAUTH, "oauth", { fetch: fakeFetch(200, calls) });
    expect(result).toEqual({ status: "accepted", httpStatus: 200 });
    expect(calls[0].url).toBe(ANTHROPIC_VERIFY_URL);
    expect(calls[0].headers.authorization).toBe(`Bearer ${OAUTH}`);
    expect(calls[0].headers["anthropic-beta"]).toBe("oauth-2025-04-20");
    expect(calls[0].headers["x-api-key"]).toBeUndefined();
  });

  it("sends the API key as x-api-key", async () => {
    const calls: Call[] = [];
    await verifyClaudeSecret(API_KEY, "api-key", { fetch: fakeFetch(200, calls) });
    expect(calls[0].headers["x-api-key"]).toBe(API_KEY);
    expect(calls[0].headers.authorization).toBeUndefined();
  });

  it("reads 401 and 403 as rejected and anything else as unreachable", async () => {
    expect(await verifyClaudeSecret(API_KEY, "api-key", { fetch: fakeFetch(401) })).toEqual({
      status: "rejected",
      httpStatus: 401,
    });
    expect(await verifyClaudeSecret(API_KEY, "api-key", { fetch: fakeFetch(403) })).toEqual({
      status: "rejected",
      httpStatus: 403,
    });
    expect((await verifyClaudeSecret(API_KEY, "api-key", { fetch: fakeFetch(529) })).status).toBe("unreachable");
  });

  it("never lets a network error message (which may carry headers) out", async () => {
    const result = await verifyClaudeSecret(API_KEY, "api-key", {
      fetch: throwingFetch(new TypeError(`connect failed x-api-key: ${API_KEY}`)),
    });
    expect(result.status).toBe("unreachable");
    expect(JSON.stringify(result)).not.toContain(API_KEY);
  });
});

describe("connectClaude", () => {
  let saved: Record<string, string | undefined>;

  beforeEach(async () => {
    saved = {
      CLAUDE_CODE_OAUTH_TOKEN: process.env.CLAUDE_CODE_OAUTH_TOKEN,
      ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
    };
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    delete process.env.ANTHROPIC_API_KEY;
    await createIsolatedRaviState("ravi-connect-claude-");
  });

  afterEach(async () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    for (const key of Object.keys(process.env)) if (/^RAVI_CLAUDE_[0-9A-F]{12}$/.test(key)) delete process.env[key];
    await cleanupIsolatedRaviState(process.env.RAVI_STATE_DIR);
  });

  it("writes nothing when Anthropic rejects the code", async () => {
    const result = await connectClaude({ secret: OAUTH }, { fetch: fakeFetch(401) });
    expect(result.outcome).toBe("rejected");
    expect(result.credential).toBeNull();
    expect(envFileText()).not.toContain(planClaudeSecret(OAUTH).slot);
    expect(claudeCredentials()).toHaveLength(0);
    expect(JSON.stringify(result)).not.toContain(OAUTH);
  });

  it("stores the code in its own 0600 slot and binds a pool credential to it", async () => {
    const plan = planClaudeSecret(OAUTH);
    const result = await connectClaude({ secret: OAUTH }, { fetch: fakeFetch(200) });
    expect(result.outcome).toBe("connected");
    expect(result.verification).toEqual({ status: "accepted", httpStatus: 200 });
    expect(envFileText()).toContain(`${plan.slot}=${OAUTH}`);
    expect(statSync(join(process.env.RAVI_STATE_DIR!, ".env")).mode & 0o777).toBe(0o600);
    const [credential] = claudeCredentials();
    expect(credential.authMethod).toBe("claude-oauth");
    expect(credential.upstreamProvider).toBe("anthropic");
    expect(credential.bindings).toHaveLength(1);
    expect(credential.bindings[0]).toMatchObject({
      secretRef: `env:${plan.slot}`,
      targetName: "CLAUDE_CODE_OAUTH_TOKEN",
      remoteForward: false,
    });
    expect(JSON.stringify(result)).not.toContain(OAUTH);
    expect(result.message).not.toContain(OAUTH);
  });

  it("never returns the stored code through the env reader (the slot is a secret key)", async () => {
    const plan = planClaudeSecret(OAUTH);
    await connectClaude({ secret: OAUTH }, { fetch: fakeFetch(200) });
    const entry = getRaviEnvKey(plan.slot, { RAVI_STATE_DIR: process.env.RAVI_STATE_DIR } as NodeJS.ProcessEnv);
    expect(entry.present).toBe(true);
    expect(entry.redacted).toBe(true);
    expect(JSON.stringify(entry)).not.toContain(OAUTH);
  });

  it("binds an API key to ANTHROPIC_API_KEY", async () => {
    await connectClaude({ secret: API_KEY }, { fetch: fakeFetch(200) });
    const [credential] = claudeCredentials();
    expect(credential.authMethod).toBe("api-key");
    expect(credential.bindings[0].targetName).toBe("ANTHROPIC_API_KEY");
  });

  it("is idempotent: the same code twice keeps one credential", async () => {
    await connectClaude({ secret: OAUTH }, { fetch: fakeFetch(200) });
    const second = await connectClaude({ secret: OAUTH }, { fetch: fakeFetch(200) });
    expect(second.outcome).toBe("already_connected");
    expect(claudeCredentials()).toHaveLength(1);
  });

  it("reconnecting the code of a disabled credential says it is disabled and how to enable it", async () => {
    await connectClaude({ secret: OAUTH }, { fetch: fakeFetch(200) });
    const [credential] = claudeCredentials();
    setRuntimeCredentialEnabled(credential.id, false);
    const again = await connectClaude({ secret: OAUTH }, { fetch: fakeFetch(200) });
    expect(again.outcome).toBe("already_connected");
    expect(again.usable).toBe(false);
    expect(again.message).toContain("desativada");
    expect(again.message).toContain(`ravi runtime credentials enable ${credential.id}`);
    expect(again.message).not.toContain("vale a partir da próxima conversa");
  });

  it("joins a subscription at the default priority and an API key behind it", async () => {
    await connectClaude({ secret: OAUTH }, { fetch: fakeFetch(200) });
    const api = await connectClaude({ secret: API_KEY }, { fetch: fakeFetch(200) });
    const byAuth = Object.fromEntries(claudeCredentials().map((c) => [c.authMethod, c.priority]));
    expect(byAuth["claude-oauth"]).toBe(0);
    expect(byAuth["api-key"]).toBeLessThan(0);
    expect(api.message).toContain("cobrada por uso");
    const preview = previewRuntimeCredentialResolution({
      runtimeProvider: "claude",
      env: { RAVI_STATE_DIR: process.env.RAVI_STATE_DIR },
    });
    expect(preview.selected?.authMethod).toBe("claude-oauth");
  });

  it("tells where the code lives and how to undo, including the restart, without the code", async () => {
    const plan = planClaudeSecret(OAUTH);
    const result = await connectClaude({ secret: OAUTH }, { fetch: fakeFetch(200) });
    expect(result.usable).toBe(true);
    expect(result.message).toContain(plan.slot);
    expect(result.message).toContain(`ravi runtime env unset ${plan.slot}`);
    expect(result.message).toContain("ravi daemon restart");
    expect(result.message).not.toContain(OAUTH);
  });

  it("rewrites a lost .env line when the credential already exists", async () => {
    const plan = planClaudeSecret(OAUTH);
    await connectClaude({ secret: OAUTH }, { fetch: fakeFetch(200) });
    rmSync(join(process.env.RAVI_STATE_DIR!, ".env"));
    const again = await connectClaude({ secret: OAUTH }, { fetch: fakeFetch(200) });
    expect(again.outcome).toBe("already_connected");
    expect(envFileText()).toContain(`${plan.slot}=${OAUTH}`);
  });

  it("an unreadable env file resolves like an absent slot (missing_secret), not a crash", async () => {
    await connectClaude({ secret: OAUTH }, { fetch: fakeFetch(200) });
    const envPath = join(process.env.RAVI_STATE_DIR!, ".env");
    chmodSync(envPath, 0o644);
    const preview = previewRuntimeCredentialResolution({
      runtimeProvider: "claude",
      env: { RAVI_STATE_DIR: process.env.RAVI_STATE_DIR },
    });
    chmodSync(envPath, 0o600);
    expect(preview.selected).toBeNull();
    expect(preview.rejected.map((item) => item.reason).join(" ")).toContain("missing_secret");
  });

  it("keeps two different codes as two credentials (the pool can rotate)", async () => {
    await connectClaude({ secret: OAUTH }, { fetch: fakeFetch(200) });
    await connectClaude({ secret: `${OAUTH}-second` }, { fetch: fakeFetch(200) });
    expect(claudeCredentials()).toHaveLength(2);
  });

  it("saves and says so when Anthropic cannot be reached, without claiming it was verified", async () => {
    const result = await connectClaude({ secret: API_KEY }, { fetch: throwingFetch(new TypeError("offline")) });
    expect(result.outcome).toBe("connected");
    expect(result.verification.status).toBe("unreachable");
    expect(result.message).toContain("Não consegui verificar");
    expect(claudeCredentials()).toHaveLength(1);
  });

  it("skips the network entirely with verify:false", async () => {
    const calls: Call[] = [];
    const result = await connectClaude({ secret: API_KEY, verify: false }, { fetch: fakeFetch(200, calls) });
    expect(calls).toHaveLength(0);
    expect(result.verification).toEqual({ status: "skipped" });
  });

  it("a daemon that booted before the code existed resolves it from the managed file (no restart)", async () => {
    const plan = planClaudeSecret(OAUTH);
    await connectClaude({ secret: OAUTH }, { fetch: fakeFetch(200) });
    // The daemon's environment was read at boot: it has the state dir but not the new slot.
    const daemonEnv: NodeJS.ProcessEnv = { RAVI_STATE_DIR: process.env.RAVI_STATE_DIR, HOME: process.env.HOME };
    expect(daemonEnv[plan.slot]).toBeUndefined();

    const preview = previewRuntimeCredentialResolution({ runtimeProvider: "claude", env: daemonEnv });
    expect(preview.selected?.bindings[0].secretRef).toBe(`env:${plan.slot}`);

    const resolution = await resolveRuntimeCredentialAttemptBinding({
      runtimeProvider: "claude",
      upstreamProvider: "anthropic",
      runId: "connect-test",
      env: daemonEnv,
    });
    expect(resolution.attemptBinding?.resolvedEnv.CLAUDE_CODE_OAUTH_TOKEN).toBe(OAUTH);
  });

  it("a value already in the resolving process wins over the managed file (the file only fills a missing slot)", async () => {
    const plan = planClaudeSecret(OAUTH);
    await connectClaude({ secret: OAUTH }, { fetch: fakeFetch(200) });
    const processValue = "sk-ant-oat01-value-the-daemon-booted-with";
    const daemonEnv: NodeJS.ProcessEnv = { RAVI_STATE_DIR: process.env.RAVI_STATE_DIR, [plan.slot]: processValue };
    const resolution = await resolveRuntimeCredentialAttemptBinding({
      runtimeProvider: "claude",
      upstreamProvider: "anthropic",
      runId: "connect-precedence",
      env: daemonEnv,
    });
    expect(resolution.attemptBinding?.resolvedEnv.CLAUDE_CODE_OAUTH_TOKEN).toBe(processValue);
  });

  it("does not read arbitrary names from the managed file: only connect slots fall back", async () => {
    // A hand-made credential bound to the classic name, whose value is only in the file.
    setRaviEnvKey("CLAUDE_CODE_OAUTH_TOKEN", OAUTH, {
      RAVI_STATE_DIR: process.env.RAVI_STATE_DIR,
    } as NodeJS.ProcessEnv);
    createRuntimeCredential({
      label: "classic",
      runtimeProvider: "claude",
      upstreamProvider: "anthropic",
      authMethod: "claude-oauth",
      sourceKind: "env",
      bindings: [
        {
          sourceKind: "env",
          targetKind: "env",
          targetName: "CLAUDE_CODE_OAUTH_TOKEN",
          secretRef: "env:CLAUDE_CODE_OAUTH_TOKEN",
          sourceHint: "CLAUDE_CODE_OAUTH_TOKEN",
          sensitive: true,
          remoteForward: false,
        },
      ],
    });
    const preview = previewRuntimeCredentialResolution({
      runtimeProvider: "claude",
      env: { RAVI_STATE_DIR: process.env.RAVI_STATE_DIR },
    });
    expect(preview.selected).toBeNull();
    expect(preview.rejected.map((item) => item.reason).join(" ")).toContain("missing_secret");
  });
});

/**
 * What the next session's Claude process authenticates with, by the rule the
 * session start applies (`runtime-request-builder`): a pool binding wins; a pool
 * that is configured but yields nothing refuses the start; an unconfigured pool
 * leaves the process environment the daemon booted with.
 */
async function nextSessionClaudeAuth(daemonEnv: NodeJS.ProcessEnv, runId: string): Promise<string> {
  const resolution = await resolveRuntimeCredentialAttemptBinding({
    runtimeProvider: "claude",
    upstreamProvider: "anthropic",
    runId,
    env: daemonEnv,
  });
  if (resolution.attemptBinding) {
    const env = resolution.attemptBinding.resolvedEnv;
    return env.CLAUDE_CODE_OAUTH_TOKEN ?? env.ANTHROPIC_API_KEY ?? "binding-without-claude-auth";
  }
  if (resolution.managedPoolConfigured) return "unavailable";
  return daemonEnv.CLAUDE_CODE_OAUTH_TOKEN ?? daemonEnv.ANTHROPIC_API_KEY ?? "none";
}

describe("connectClaude next to a subscription Ravi already uses", () => {
  const INHERITED = "sk-ant-oat01-subscription-the-daemon-booted-with";
  let saved: Record<string, string | undefined>;
  let daemonEnv: NodeJS.ProcessEnv;

  beforeEach(async () => {
    saved = {
      CLAUDE_CODE_OAUTH_TOKEN: process.env.CLAUDE_CODE_OAUTH_TOKEN,
      ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
    };
    delete process.env.ANTHROPIC_API_KEY;
    await createIsolatedRaviState("ravi-connect-inherited-");
    // The operator's Ravi runs on a subscription from ~/.ravi/.env, with an empty pool.
    setRaviEnvKey("CLAUDE_CODE_OAUTH_TOKEN", INHERITED, process.env);
    process.env.CLAUDE_CODE_OAUTH_TOKEN = INHERITED;
    daemonEnv = {
      RAVI_STATE_DIR: process.env.RAVI_STATE_DIR,
      HOME: process.env.HOME,
      CLAUDE_CODE_OAUTH_TOKEN: INHERITED,
    };
  });

  afterEach(async () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    for (const key of Object.keys(process.env)) if (/^RAVI_CLAUDE_[0-9A-F]{12}$/.test(key)) delete process.env[key];
    await cleanupIsolatedRaviState(process.env.RAVI_STATE_DIR);
  });

  it("B1: an API key into a pool with no subscription and none inherited says it serves every conversation", async () => {
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    unsetRaviEnvKey("CLAUDE_CODE_OAUTH_TOKEN", process.env);
    const result = await connectClaude({ secret: API_KEY }, { fetch: fakeFetch(200) });
    expect(result.adoptedInherited).toBeNull();
    expect(claudeCredentials()).toHaveLength(1);
    expect(result.message).toContain("Não há assinatura no pool do Claude");
    expect(result.message).not.toContain("fica atrás das assinaturas");
  });

  it("B1: the first API key is a fallback; the inherited subscription stays first until it is exhausted", async () => {
    expect(await nextSessionClaudeAuth(daemonEnv, "b1-before")).toBe(INHERITED);

    const result = await connectClaude({ secret: API_KEY }, { fetch: fakeFetch(200) });
    expect(result.outcome).toBe("connected");
    expect(result.adoptedInherited?.label).toBe("claude-assinatura-herdada");
    expect(result.message).toContain("na frente da chave");
    expect(await nextSessionClaudeAuth(daemonEnv, "b1-after-connect")).toBe(INHERITED);

    const subscription = claudeCredentials().find((c) => c.authMethod === "claude-oauth");
    expect(subscription).toBeDefined();
    const signal = classifyRuntimeCredentialFailure({
      runtimeProvider: "claude",
      providerCode: "rate_limit",
      message: "You've hit your weekly limit · resets 10am (America/Sao_Paulo)",
    });
    // The limit frees in one hour, so the pre-selection refresh keeps it out of the pool.
    recordRuntimeCredentialFailure(subscription!.id, { ...signal, resetAt: Date.now() + 3_600_000 });
    expect(await nextSessionClaudeAuth(daemonEnv, "b1-exhausted")).toBe(API_KEY);

    // The inherited subscription is referenced, never copied: no new file line, nothing in the output.
    expect(envFileText().split(INHERITED)).toHaveLength(2);
    expect(JSON.stringify(result)).not.toContain(INHERITED);
    expect(JSON.stringify(subscription)).not.toContain(INHERITED);
  });
  for (const [kind, secret] of [
    ["api-key", API_KEY],
    ["oauth", OAUTH],
  ] as const) {
    it(`B2 (${kind}): connect, undo as printed, and the next session still resolves a credential`, async () => {
      const result = await connectClaude({ secret }, { fetch: fakeFetch(200) });
      const id = result.credential!.id as string;
      expect(result.message).toContain(`ravi runtime credentials disable ${id}`);
      expect(result.message).toContain(`ravi runtime env unset ${result.slot}`);
      // The printed undo: disable the credential and unset the slot.
      setRuntimeCredentialEnabled(id, false);
      unsetRaviEnvKey(result.slot, process.env);
      expect(result.message).toContain("o Ravi volta à assinatura que já usava");
      expect(await nextSessionClaudeAuth(daemonEnv, `b2-${kind}`)).toBe(INHERITED);
    });
  }

  it("B2: the connected subscription leads and the inherited one is its reserve", async () => {
    const result = await connectClaude({ secret: OAUTH }, { fetch: fakeFetch(200) });
    expect(result.adoptedInherited?.label).toBe("claude-assinatura-herdada");
    expect(result.message).toContain("atrás desta, como reserva");
    expect(await nextSessionClaudeAuth(daemonEnv, "b2-leads")).toBe(OAUTH);
    expect(JSON.stringify(result)).not.toContain(INHERITED);
  });

  it("B2: reconnecting the inherited code itself adopts nothing and warns that the undo empties the pool", async () => {
    const result = await connectClaude({ secret: INHERITED }, { fetch: fakeFetch(200) });
    expect(result.adoptedInherited).toBeNull();
    expect(claudeCredentials()).toHaveLength(1);
    expect(result.message).toContain("primeira credencial do pool do Claude");
  });

  it("B2: with nothing inherited, the output says the undo leaves Claude without a credential (and it does)", async () => {
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    unsetRaviEnvKey("CLAUDE_CODE_OAUTH_TOKEN", process.env);
    delete daemonEnv.CLAUDE_CODE_OAUTH_TOKEN;
    const result = await connectClaude({ secret: OAUTH }, { fetch: fakeFetch(200) });
    expect(result.adoptedInherited).toBeNull();
    expect(result.message).toContain("ficam sem credencial até outra ser conectada");
    setRuntimeCredentialEnabled(result.credential!.id as string, false);
    unsetRaviEnvKey(result.slot, process.env);
    expect(await nextSessionClaudeAuth(daemonEnv, "b2-nothing-inherited")).toBe("unavailable");
  });
});
