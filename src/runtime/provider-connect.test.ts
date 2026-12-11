import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { applyRaviEnvFile } from "../cli/env-file.js";
import { runWithContext, type ToolContext } from "../cli/context.js";
import { closeContacts, createContact } from "../contacts.js";
import { buildPm2Env, runPm2 } from "../pm2.js";
import {
  createRuntimeCredential,
  listRuntimeCredentials,
  recordRuntimeCredentialFailure,
  setRuntimeCredentialEnabled,
} from "./credential-store.js";
import { getRaviEnvKey, RaviEnvFileError, setRaviEnvKey, unsetRaviEnvKey } from "./ravi-env-file.js";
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

  it("tells where the code lives and how to disconnect, with no restart, without the code", async () => {
    const plan = planClaudeSecret(OAUTH);
    const result = await connectClaude({ secret: OAUTH }, { fetch: fakeFetch(200) });
    const id = result.credential!.id as string;
    expect(result.usable).toBe(true);
    expect(result.message).toContain(plan.slot);
    expect(result.message).toContain(`ravi runtime credentials disable ${id}`);
    expect(result.message).toContain(`ravi runtime env unset ${plan.slot}`);
    expect(result.message).toContain("sem reiniciar");
    expect(result.message).not.toContain("daemon restart");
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

const CLI_ENTRY = join(import.meta.dir, "..", "cli", "index.ts");

/** Runs one printed `ravi ...` command through the real CLI entry, on this test's isolated state. */
function runPrintedRavi(command: string): { status: number; output: string } {
  const args = command.trim().split(/\s+/);
  expect(args[0]).toBe("ravi");
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !key.startsWith("RAVI_")) env[key] = value;
  }
  env.RAVI_STATE_DIR = process.env.RAVI_STATE_DIR!;
  const result = spawnSync(process.execPath, [CLI_ENTRY, ...args.slice(1)], { env, encoding: "utf8", timeout: 60_000 });
  return { status: result.status ?? 1, output: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}

/** The commands the output prints after "Para desconectar" and "Para restaurar", in order. */
function printedCommands(message: string, section: "Para desconectar" | "Para restaurar"): string[] {
  const line = message.split("\n").find((item) => item.includes(section)) ?? "";
  const tail = line.slice(line.indexOf(section));
  const text = section === "Para desconectar" ? tail.slice(0, tail.indexOf(". Depois")) : tail;
  return [...text.matchAll(/ravi runtime [a-z]+ [a-z]+ [A-Za-z0-9_-]+/g)].map((match) => match[0]);
}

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

describe("connectClaude: what it promises (pool order, check, disconnect)", () => {
  const INHERITED = "sk-ant-oat01-subscription-outside-the-pool";
  let saved: Record<string, string | undefined>;
  let daemonEnv: NodeJS.ProcessEnv;

  beforeEach(async () => {
    saved = {
      CLAUDE_CODE_OAUTH_TOKEN: process.env.CLAUDE_CODE_OAUTH_TOKEN,
      ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
    };
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    delete process.env.ANTHROPIC_API_KEY;
    await createIsolatedRaviState("ravi-connect-contract-");
    // The daemon booted before the connect: it has the state dir, never a slot.
    daemonEnv = { RAVI_STATE_DIR: process.env.RAVI_STATE_DIR, HOME: process.env.HOME };
  });

  afterEach(async () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    for (const key of Object.keys(process.env)) if (/^RAVI_CLAUDE_[0-9A-F]{12}$/.test(key)) delete process.env[key];
    await cleanupIsolatedRaviState(process.env.RAVI_STATE_DIR);
  });

  it("says what was connected, that the pool priority decides and how to check it, and promises no fallback", async () => {
    const result = await connectClaude({ secret: API_KEY }, { fetch: fakeFetch(200) });
    const credential = result.credential!;
    expect(result.message).toContain(`${credential.label}, ${credential.id}`);
    expect(result.message).toContain("o Ravi escolhe pela prioridade do pool do Claude");
    expect(result.message).toContain("só é usada se estiver nessa lista");
    expect(result.message).toContain("ravi runtime credentials status");
    for (const promise of ["só a usa quando", "fica atrás das assinaturas", "herdada", "na frente da chave"]) {
      expect(result.message).not.toContain(promise);
    }
    expect(claudeCredentials()).toHaveLength(1);
  });

  it("B1 cut: a subscription outside the pool is not adopted; the key is the pool, as the output says", async () => {
    setRaviEnvKey("CLAUDE_CODE_OAUTH_TOKEN", INHERITED, process.env);
    process.env.CLAUDE_CODE_OAUTH_TOKEN = INHERITED;
    const env = { ...daemonEnv, CLAUDE_CODE_OAUTH_TOKEN: INHERITED };
    expect(await nextSessionClaudeAuth(env, "b1-before")).toBe(INHERITED);
    const result = await connectClaude({ secret: API_KEY }, { fetch: fakeFetch(200) });
    expect(claudeCredentials()).toHaveLength(1);
    expect(result.message).toContain("só é usada se estiver nessa lista");
    expect(await nextSessionClaudeAuth(env, "b1-after")).toBe(API_KEY);
    expect(JSON.stringify(result)).not.toContain(INHERITED);
  });

  it("B1 cut: the order is the pool priority, also against a listed subscription below the key", async () => {
    const low = createRuntimeCredential({
      label: "assinatura-baixa",
      runtimeProvider: "claude",
      upstreamProvider: "anthropic",
      authMethod: "claude-oauth",
      sourceKind: "env",
      priority: -20,
      bindings: [
        {
          sourceKind: "env",
          targetKind: "env",
          targetName: "CLAUDE_CODE_OAUTH_TOKEN",
          secretRef: "env:CLAUDE_CODE_OAUTH_TOKEN",
          sensitive: true,
          remoteForward: false,
        },
      ],
    });
    const env = { ...daemonEnv, CLAUDE_CODE_OAUTH_TOKEN: INHERITED };
    expect(await nextSessionClaudeAuth(env, "order-before")).toBe(INHERITED);
    const result = await connectClaude({ secret: API_KEY }, { fetch: fakeFetch(200) });
    expect(result.message).toContain("chave de API com -10");
    expect(result.otherUsable).toBe(1);
    expect(await nextSessionClaudeAuth(env, "order-after")).toBe(API_KEY);
    expect(low.priority).toBeLessThan(result.credential!.priority as number);
  });

  it("B2: the printed disconnect runs as printed (real CLI), takes effect at once, and the printed restore works", async () => {
    const result = await connectClaude({ secret: OAUTH }, { fetch: fakeFetch(200) });
    const id = result.credential!.id as string;
    expect(result.otherUsable).toBe(0);
    expect(result.message).toContain("não resta credencial utilizável no pool do Claude");
    expect(await nextSessionClaudeAuth(daemonEnv, "b2-connected")).toBe(OAUTH);

    const disconnect = printedCommands(result.message, "Para desconectar");
    expect(disconnect).toEqual([`ravi runtime credentials disable ${id}`, `ravi runtime env unset ${result.slot}`]);
    for (const command of disconnect) {
      const run = runPrintedRavi(command);
      expect({ command, status: run.status }).toEqual({ command, status: 0 });
      expect(run.output).not.toContain(OAUTH);
    }
    expect(envFileText()).not.toContain(result.slot);
    // No restart: the same daemon env resolves nothing, exactly as the output warned.
    expect(await nextSessionClaudeAuth(daemonEnv, "b2-disconnected")).toBe("unavailable");

    const restore = printedCommands(result.message, "Para restaurar");
    expect(restore).toEqual([`ravi runtime credentials enable ${id}`]);
    const again = await connectClaude({ secret: OAUTH }, { fetch: fakeFetch(200) });
    expect(again.outcome).toBe("already_connected");
    expect(again.usable).toBe(false);
    expect(runPrintedRavi(restore[0]!).status).toBe(0);
    expect(await nextSessionClaudeAuth(daemonEnv, "b2-restored")).toBe(OAUTH);
  }, 120_000);

  it("B2: with another usable credential, the output counts it and the disconnect leaves the session on it", async () => {
    await connectClaude({ secret: API_KEY }, { fetch: fakeFetch(200) });
    const result = await connectClaude({ secret: OAUTH }, { fetch: fakeFetch(200) });
    expect(result.otherUsable).toBe(1);
    expect(result.message).toContain("ainda tem 1 credencial(is) utilizável(is)");
    expect(result.message).not.toContain("não resta credencial");
    setRuntimeCredentialEnabled(result.credential!.id as string, false);
    unsetRaviEnvKey(result.slot, process.env);
    expect(await nextSessionClaudeAuth(daemonEnv, "b2-other")).toBe(API_KEY);
  });

  it("B2: reconnecting the only credential still warns that disconnecting leaves none", async () => {
    await connectClaude({ secret: OAUTH }, { fetch: fakeFetch(200) });
    const again = await connectClaude({ secret: OAUTH }, { fetch: fakeFetch(200) });
    expect(again.outcome).toBe("already_connected");
    expect(again.message).toContain("não resta credencial utilizável no pool do Claude");
  });

  it("N2: usable follows the selector: an exhausted credential is not usable", async () => {
    const first = await connectClaude({ secret: OAUTH }, { fetch: fakeFetch(200) });
    const signal = classifyRuntimeCredentialFailure({
      runtimeProvider: "claude",
      providerCode: "rate_limit",
      message: "You've hit your weekly limit · resets 10am (America/Sao_Paulo)",
    });
    recordRuntimeCredentialFailure(first.credential!.id as string, { ...signal, resetAt: Date.now() + 3_600_000 });
    const again = await connectClaude({ secret: OAUTH }, { fetch: fakeFetch(200) });
    expect(again.usable).toBe(false);
    expect(again.message).toContain("limite de uso esgotado");
  });

  it("N1: finds the credential of a slot beyond the first 500 of the pool", async () => {
    const first = await connectClaude({ secret: OAUTH }, { fetch: fakeFetch(200) });
    for (let index = 0; index < 501; index += 1) {
      createRuntimeCredential({
        label: `filler-${index}`,
        runtimeProvider: "claude",
        upstreamProvider: "anthropic",
        authMethod: "api-key",
        sourceKind: "env",
        priority: 50,
        enabled: false,
        bindings: [
          {
            sourceKind: "env",
            targetKind: "env",
            targetName: "ANTHROPIC_API_KEY",
            secretRef: `env:FILLER_${index}`,
            sensitive: true,
            remoteForward: false,
          },
        ],
      });
    }
    const again = await connectClaude({ secret: OAUTH }, { fetch: fakeFetch(200) });
    expect(again.outcome).toBe("already_connected");
    expect(again.credential!.id).toBe(first.credential!.id);
  }, 60_000);

  it("N3: a network error leaves only a fixed category, whatever its name says", async () => {
    const error = new Error("boom");
    error.name = `Leak ${OAUTH}`;
    const verification = await verifyClaudeSecret(OAUTH, "oauth", { fetch: throwingFetch(error) });
    expect(verification).toEqual({ status: "unreachable", reason: "falha de rede" });
  });
});

describe("B3: a connect slot never lives in a process environment", () => {
  let savedPath: string | undefined;

  beforeEach(async () => {
    savedPath = process.env.PATH;
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    await createIsolatedRaviState("ravi-connect-b3-");
  });

  afterEach(async () => {
    process.env.PATH = savedPath;
    for (const key of Object.keys(process.env)) if (/^RAVI_CLAUDE_[0-9A-F]{12}$/.test(key)) delete process.env[key];
    await cleanupIsolatedRaviState(process.env.RAVI_STATE_DIR);
  });

  function hasSecret(env: Record<string, unknown>): boolean {
    return Object.entries(env).some(([key, value]) => /^RAVI_CLAUDE_/.test(key) || String(value).includes(OAUTH));
  }

  it("connect and the env writer leave the slot out of this process", async () => {
    const result = await connectClaude({ secret: OAUTH }, { fetch: fakeFetch(200) });
    expect(process.env[result.slot]).toBeUndefined();
    expect(hasSecret(process.env)).toBe(false);
  });

  it("the CLI/daemon loader drops slots from the file and from what the process inherited", async () => {
    const plan = planClaudeSecret(OAUTH);
    await connectClaude({ secret: OAUTH }, { fetch: fakeFetch(200) });
    setRaviEnvKey("CODEX_HOME", "/synthetic/codex", process.env);
    for (const override of [false, true]) {
      const env: NodeJS.ProcessEnv = { [plan.slot]: OAUTH, RAVI_CLAUDE_ABCDEF012345: API_KEY };
      applyRaviEnvFile(env, join(process.env.RAVI_STATE_DIR!, ".env"), override);
      expect(env.CODEX_HOME).toBe("/synthetic/codex");
      expect(hasSecret(env)).toBe(false);
      expect(JSON.stringify(env)).not.toContain(API_KEY);
    }
  });

  it("a fake PM2 supervisor gets no slot in its launch env nor in what it would save, also after a disconnect", async () => {
    const plan = planClaudeSecret(OAUTH);
    const bin = join(process.env.RAVI_STATE_DIR!, "fake-bin");
    const dump = join(process.env.RAVI_STATE_DIR!, "fake-pm2-dump.json");
    mkdirSync(bin, { recursive: true });
    writeFileSync(
      join(bin, "pm2"),
      `#!/bin/sh\n"${process.execPath}" -e 'require("node:fs").writeFileSync(process.argv[1], JSON.stringify(process.env))' "${dump}"\n`,
      { mode: 0o755 },
    );
    process.env.PATH = `${bin}${delimiter}${savedPath ?? ""}`;
    const result = await connectClaude({ secret: OAUTH }, { fetch: fakeFetch(200) });
    // A slot this process inherited anyway (a shell export, an older supervisor environment).
    process.env[plan.slot] = OAUTH;
    for (const phase of ["connected", "disconnected"]) {
      if (phase === "disconnected") {
        setRuntimeCredentialEnabled(result.credential!.id as string, false);
        unsetRaviEnvKey(result.slot, process.env);
        process.env[plan.slot] = OAUTH;
      }
      expect(hasSecret(buildPm2Env())).toBe(false);
      rmSync(dump, { force: true });
      expect(runPm2(["save"]).status).toBe(0);
      const saved = readFileSync(dump, "utf8");
      expect(saved).not.toContain(OAUTH);
      expect(saved).not.toContain(plan.slot);
    }
  });
});

describe("B4: an interrupted connect is completed by running it again", () => {
  beforeEach(async () => {
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    await createIsolatedRaviState("ravi-connect-b4-");
  });

  afterEach(async () => {
    for (const key of Object.keys(process.env)) if (/^RAVI_CLAUDE_[0-9A-F]{12}$/.test(key)) delete process.env[key];
    await cleanupIsolatedRaviState(process.env.RAVI_STATE_DIR);
  });

  const daemonEnv = () => ({ RAVI_STATE_DIR: process.env.RAVI_STATE_DIR, HOME: process.env.HOME });
  const lockPath = () => join(process.env.RAVI_STATE_DIR!, ".env.lock");

  function staleLock(pid: number): void {
    writeFileSync(lockPath(), `ravi-env-writer pid=${pid}\n`, { mode: 0o600 });
    utimesSync(lockPath(), new Date("2000-01-01"), new Date("2000-01-01"));
  }

  it("killed after the slot write, before the pool record: the retry creates exactly one credential", async () => {
    const plan = planClaudeSecret(OAUTH);
    setRaviEnvKey(plan.slot, OAUTH, process.env);
    expect(claudeCredentials()).toHaveLength(0);
    const result = await connectClaude({ secret: OAUTH }, { fetch: fakeFetch(200) });
    expect(result.outcome).toBe("connected");
    expect(claudeCredentials()).toHaveLength(1);
    expect(await nextSessionClaudeAuth(daemonEnv(), "b4-after-write")).toBe(OAUTH);
  });

  it("killed right after the rename (lock left, slot written, no record): the retry reclaims the lock and connects", async () => {
    const plan = planClaudeSecret(OAUTH);
    setRaviEnvKey(plan.slot, OAUTH, process.env);
    const dead = spawnSync("true");
    staleLock(dead.pid);
    const result = await connectClaude({ secret: OAUTH }, { fetch: fakeFetch(200) });
    expect(result.outcome).toBe("connected");
    expect(existsSync(lockPath())).toBe(false);
    expect(claudeCredentials()).toHaveLength(1);
    expect(envFileText().split(plan.slot)).toHaveLength(2);
    expect(await nextSessionClaudeAuth(daemonEnv(), "b4-after-rename")).toBe(OAUTH);
  });

  it("never reclaims the lock of a running writer: busy, nothing changed", async () => {
    const live = spawn("sleep", ["30"]);
    try {
      staleLock(live.pid!);
      await expect(connectClaude({ secret: OAUTH }, { fetch: fakeFetch(200) })).rejects.toMatchObject({
        code: "ENV_FILE_BUSY",
      });
      expect(readFileSync(lockPath(), "utf8")).toBe(`ravi-env-writer pid=${live.pid}\n`);
      expect(claudeCredentials()).toHaveLength(0);
    } finally {
      live.kill();
    }
  });

  it("a write that fails before the slot changes nothing in the pool", async () => {
    writeFileSync(join(process.env.RAVI_STATE_DIR!, ".env"), "", { mode: 0o644 });
    chmodSync(join(process.env.RAVI_STATE_DIR!, ".env"), 0o644);
    await expect(connectClaude({ secret: OAUTH }, { fetch: fakeFetch(200) })).rejects.toBeInstanceOf(RaviEnvFileError);
    expect(claudeCredentials()).toHaveLength(0);
  });
});

describe("B5: only the installation owner connects", () => {
  let ownerId = "";
  let otherId = "";

  beforeEach(async () => {
    delete process.env.RAVI_AGENT_ID;
    await createIsolatedRaviState("ravi-connect-b5-");
    ownerId = createContact({ phone: "5511900008200", name: "Dona", status: "allowed", tags: ["permission-owner"] }).id;
    otherId = createContact({ phone: "5511900008201", name: "Outro", status: "allowed" }).id;
  });

  afterEach(async () => {
    delete process.env.RAVI_AGENT_ID;
    closeContacts();
    await cleanupIsolatedRaviState(process.env.RAVI_STATE_DIR);
  });

  function turn(contactId: string | undefined, agentId = "main"): ToolContext {
    return {
      contextId: "ctx_connect",
      agentId,
      sessionKey: `agent:${agentId}:main`,
      context: {
        contextId: "ctx_connect",
        contextKey: "rctx_connect",
        kind: "agent-runtime",
        agentId,
        sessionKey: `agent:${agentId}:main`,
        capabilities: [{ permission: "admin", objectType: "system", objectId: "*", source: "test" }],
        ...(contactId ? { metadata: { actorPrincipal: `contact:${contactId}`, directHumanTurn: true } } : {}),
        createdAt: 0,
      },
    } as ToolContext;
  }

  async function refusedWithNothingWritten(run: () => Promise<unknown>): Promise<void> {
    await expect(run()).rejects.toMatchObject({ code: "OWNER_REQUIRED" });
    expect(envFileText()).toBe("");
    expect(claudeCredentials()).toHaveLength(0);
  }

  it("the local operator (terminal, no turn, no agent) connects", async () => {
    const result = await connectClaude({ secret: OAUTH }, { fetch: fakeFetch(200) });
    expect(result.outcome).toBe("connected");
  });

  it("an agent turn, a non-owner contact and an agent-marked process are refused before anything is written", async () => {
    const calls: Call[] = [];
    await refusedWithNothingWritten(() =>
      runWithContext(turn(undefined), () => connectClaude({ secret: OAUTH }, { fetch: fakeFetch(200, calls) })),
    );
    await refusedWithNothingWritten(() =>
      runWithContext(turn(otherId), () => connectClaude({ secret: OAUTH }, { fetch: fakeFetch(200, calls) })),
    );
    process.env.RAVI_AGENT_ID = "main";
    await refusedWithNothingWritten(() => connectClaude({ secret: OAUTH }, { fetch: fakeFetch(200, calls) }));
    expect(calls).toHaveLength(0);
  });

  it("the owner's own direct turn passes this check (the command itself stays terminal-only through @CliOnly)", async () => {
    const result = await runWithContext(turn(ownerId), () =>
      connectClaude({ secret: OAUTH }, { fetch: fakeFetch(200) }),
    );
    expect(result.outcome).toBe("connected");
  });
});
