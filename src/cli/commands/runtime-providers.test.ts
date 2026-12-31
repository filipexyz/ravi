import { EventEmitter } from "node:events";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";
import { getAgent } from "../../router/config.js";
import { buildRegistry } from "../registry-snapshot.js";
import { buildRouteTable } from "../../sdk/gateway/route-table.js";
import { ContractError } from "../agent-contract.js";
import type { DeviceLoginProcess } from "../../runtime/provider-device-login.js";
import { resetDaemonProcessForTests } from "../../daemon-profile/process-role.js";

afterAll(() => mock.restore());

const actualCliContextModule = await import("../context.js");
mock.module("../context.js", () => ({
  ...actualCliContextModule,
  hasContext: () => true,
  fail: (message: string) => {
    throw new Error(message);
  },
}));

const { RuntimeProvidersClaudeCommands, RuntimeProvidersCodexLoginCommands, RuntimeProvidersGrokLoginCommands } =
  await import("./runtime-providers.js");

function fakeProcess(prompt: string, pid = 4242): DeviceLoginProcess {
  const stdout = new EventEmitter();
  queueMicrotask(() => stdout.emit("data", prompt));
  return {
    pid,
    stdout: stdout as unknown as NodeJS.ReadableStream,
    stderr: new EventEmitter() as unknown as NodeJS.ReadableStream,
    unref() {},
    kill() {
      return true;
    },
  };
}

async function captureConsoleAsync<T>(fn: () => Promise<T>): Promise<{ output: string; result: T }> {
  const originalLog = console.log;
  const logs: string[] = [];
  console.log = (value?: unknown) => {
    if (typeof value === "string") logs.push(value);
  };
  try {
    // Run the command first: the output exists only after it finishes.
    const result = await fn();
    return { output: logs.join("\n"), result };
  } finally {
    console.log = originalLog;
  }
}

function captureConsole<T>(fn: () => T): { output: string; result: T } {
  const originalLog = console.log;
  const logs: string[] = [];
  console.log = (value?: unknown) => {
    if (typeof value === "string") logs.push(value);
  };
  try {
    return { output: logs.join("\n"), result: fn() };
  } finally {
    console.log = originalLog;
  }
}

describe("RuntimeProvidersCommands", () => {
  let previousToken: string | undefined;
  let previousApiKey: string | undefined;

  beforeEach(async () => {
    previousToken = process.env.CLAUDE_CODE_OAUTH_TOKEN;
    previousApiKey = process.env.ANTHROPIC_API_KEY;
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    delete process.env.ANTHROPIC_API_KEY;
    await createIsolatedRaviState("ravi-runtime-providers-cli-");
  });

  afterEach(async () => {
    resetDaemonProcessForTests(false);
    if (previousToken === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    else process.env.CLAUDE_CODE_OAUTH_TOKEN = previousToken;
    if (previousApiKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = previousApiKey;
    await cleanupIsolatedRaviState(process.env.RAVI_STATE_DIR);
  });

  it("refuses a Claude --label with a line break before writing the token to the env file", async () => {
    const { existsSync, readFileSync } = await import("node:fs");
    const { getRaviEnvFilePath } = await import("../../runtime/ravi-env-file.js");
    const { listRuntimeCredentials } = await import("../../runtime/credential-store.js");
    const commands = new RuntimeProvidersClaudeCommands();
    const token = "sk-ant-oat01-label-refusal-secret";
    let thrown: unknown;
    await captureConsoleAsync(async () => {
      try {
        await commands.configure(token, false, undefined, "claude-oauth\t", false, true);
      } catch (error) {
        thrown = error;
      }
    });
    expect(thrown).toBeInstanceOf(ContractError);
    const contractError = thrown as InstanceType<typeof ContractError>;
    expect(contractError.exitCode).toBe(2);
    expect(contractError.envelope().error.code).toBe("USAGE_ERROR");
    expect(JSON.stringify(contractError.envelope())).not.toContain(token);
    const envPath = getRaviEnvFilePath();
    expect(existsSync(envPath) ? readFileSync(envPath, "utf8") : "").not.toContain("CLAUDE_CODE_OAUTH_TOKEN");
    expect(listRuntimeCredentials({ includeDisabled: true }).total).toBe(0);

    // A value made only of controls must not fall back to the default label either.
    let controlOnly: unknown;
    await captureConsoleAsync(async () => {
      try {
        await commands.configure(token, false, undefined, "\n\t", false, true);
      } catch (error) {
        controlOnly = error;
      }
    });
    expect((controlOnly as InstanceType<typeof ContractError>).code).toBe("USAGE_ERROR");
    expect(existsSync(envPath) ? readFileSync(envPath, "utf8") : "").not.toContain("CLAUDE_CODE_OAUTH_TOKEN");
    expect(listRuntimeCredentials({ includeDisabled: true }).total).toBe(0);
  });

  it("configures Claude OAuth without echoing the token and can set the agent provider", async () => {
    const commands = new RuntimeProvidersClaudeCommands();
    const token = "sk-ant-oat01-configure-secret";
    const result = await captureConsoleAsync(() =>
      commands.configure(token, false, "main", "claude-oauth", true, true),
    );
    expect(result.output).not.toContain(token);
    const payload = result.result as {
      env: { redacted: boolean; value: string };
      credential: { id: string; authMethod: string; agentAllowlist: string[] };
      agents: Array<{ id: string; provider: string; changed: boolean }>;
    };
    expect(payload.env).toMatchObject({ redacted: true, value: "[REDACTED]" });
    expect(payload.credential.authMethod).toBe("claude-oauth");
    expect(payload.credential.agentAllowlist).toEqual(["main"]);
    expect(payload.agents).toEqual([{ id: "main", provider: "claude", changed: true }]);
    expect(getAgent("main")?.provider).toBe("claude");
    expect(JSON.stringify(payload.credential)).not.toContain(token);
  });

  it("stores an Anthropic API key only in the credential store, and the next session start resolves it", async () => {
    const { existsSync, readFileSync } = await import("node:fs");
    const { getRaviEnvFilePath } = await import("../../runtime/ravi-env-file.js");
    const { resolveRuntimeCredentialAttemptBinding } = await import("../../runtime/credential-resolver.js");
    const commands = new RuntimeProvidersClaudeCommands();
    const envFile = () => (existsSync(getRaviEnvFilePath()) ? readFileSync(getRaviEnvFilePath(), "utf8") : "");
    const resolveKey = async () => {
      const resolution = await resolveRuntimeCredentialAttemptBinding({
        runtimeProvider: "claude",
        agentId: "main",
        refreshPool: false,
        env: {},
      });
      return resolution.attemptBinding;
    };

    // sk-ant-usr: an API key without the api03 prefix must still be read as an API key, not an OAuth token.
    let credentialId = "";
    for (const [key, created] of [
      ["sk-ant-api03-configure-api-key-secret", true],
      ["sk-ant-usr-configure-rotated-key-secret", false],
    ] as const) {
      const result = await captureConsoleAsync(() => commands.configure(key, false, "main", undefined, false, true));
      // The printed JSON payload was captured, and it holds no part of the key.
      expect(result.output).toContain('"secretStore": "ravi-secret"');
      expect(result.output).not.toContain(key);
      const payload = result.result as {
        env: unknown;
        secretStore: string;
        daemonReloadRequired: boolean;
        credential: { id: string; label: string; authMethod: string; agentAllowlist: string[] };
        credentialCreated: boolean;
      };
      expect(payload).toMatchObject({ env: null, secretStore: "ravi-secret", daemonReloadRequired: false });
      expect(payload.credential).toMatchObject({
        label: "claude-api-key",
        authMethod: "api-key",
        agentAllowlist: ["main"],
      });
      // The same label rotates the key in place: one credential, the new value.
      expect(payload.credentialCreated).toBe(created);
      if (created) credentialId = payload.credential.id;
      else expect(payload.credential.id).toBe(credentialId);
      expect(JSON.stringify(payload)).not.toContain(key);

      // Neither the env file nor any process environment holds the key.
      expect(process.env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(envFile()).not.toContain("ANTHROPIC_API_KEY");
      expect(envFile()).not.toContain(key);

      // A session start resolving with an empty environment gets the key from the store: no restart, no env.
      const binding = await resolveKey();
      expect(binding?.credentialId).toBe(credentialId);
      expect(binding?.authMethod).toBe("api-key");
      expect(binding?.resolvedEnv).toEqual({ ANTHROPIC_API_KEY: key });
    }
  });

  it("rotates a renamed API-key credential in place, on the reference it already reads", async () => {
    const { renameRuntimeCredential } = await import("../../runtime/credential-rename.js");
    const { resolveRuntimeCredentialAttemptBinding } = await import("../../runtime/credential-resolver.js");
    const commands = new RuntimeProvidersClaudeCommands();
    const first = (
      await captureConsoleAsync(() =>
        commands.configure("sk-ant-api03-before-rename-secret", false, "main", undefined, false, true),
      )
    ).result as { credential: { id: string } };
    renameRuntimeCredential(first.credential.id, "claude-renamed");
    const second = (
      await captureConsoleAsync(() =>
        commands.configure("sk-ant-api03-after-rename-secret", false, "main", "claude-renamed", false, true),
      )
    ).result as { credential: { id: string }; credentialCreated: boolean };
    expect(second.credentialCreated).toBe(false);
    expect(second.credential.id).toBe(first.credential.id);
    const resolution = await resolveRuntimeCredentialAttemptBinding({
      runtimeProvider: "claude",
      agentId: "main",
      refreshPool: false,
      env: {},
    });
    expect(resolution.attemptBinding?.resolvedEnv).toEqual({ ANTHROPIC_API_KEY: "sk-ant-api03-after-rename-secret" });
  });

  async function configureQuiet(
    commands: InstanceType<typeof RuntimeProvidersClaudeCommands>,
    token: string,
    options: { agents?: string; label?: string; setProvider?: boolean } = {},
  ) {
    return (
      await captureConsoleAsync(() =>
        commands.configure(token, false, options.agents, options.label, options.setProvider ?? false, true),
      )
    ).result as {
      credential: { id: string; label: string; enabled: boolean; priority: number; agentAllowlist: string[] };
      credentialCreated: boolean;
    };
  }

  async function keyFor(agentId: string, env: Record<string, string | undefined> = {}) {
    const { resolveRuntimeCredentialAttemptBinding } = await import("../../runtime/credential-resolver.js");
    const resolution = await resolveRuntimeCredentialAttemptBinding({ runtimeProvider: "claude", agentId, env });
    return resolution.attemptBinding;
  }

  it("gives a new credential under a renamed credential's old label a secret of its own", async () => {
    const { renameRuntimeCredential } = await import("../../runtime/credential-rename.js");
    const commands = new RuntimeProvidersClaudeCommands();
    const first = await configureQuiet(commands, "sk-ant-api03-renamed-credential-key", { agents: "main" });
    renameRuntimeCredential(first.credential.id, "claude-cliente");
    // The default label again: no credential has it now, so this one is new and must not touch the renamed one.
    const second = await configureQuiet(commands, "sk-ant-api03-new-credential-key", { agents: "other" });
    expect(second.credentialCreated).toBe(true);
    expect(second.credential.id).not.toBe(first.credential.id);
    expect((await keyFor("main"))?.resolvedEnv).toEqual({ ANTHROPIC_API_KEY: "sk-ant-api03-renamed-credential-key" });
    expect((await keyFor("other"))?.resolvedEnv).toEqual({ ANTHROPIC_API_KEY: "sk-ant-api03-new-credential-key" });
  });

  it("applies the agents a rotation asks for, and keeps them when it asks for none", async () => {
    const commands = new RuntimeProvidersClaudeCommands();
    await configureQuiet(commands, "sk-ant-api03-agents-first-key", { agents: "main" });
    const moved = await configureQuiet(commands, "sk-ant-api03-agents-second-key", { agents: "other" });
    expect(moved.credentialCreated).toBe(false);
    expect(moved.credential.agentAllowlist).toEqual(["other"]);
    expect(await keyFor("main")).toBeNull();
    expect((await keyFor("other"))?.resolvedEnv).toEqual({ ANTHROPIC_API_KEY: "sk-ant-api03-agents-second-key" });
    const kept = await configureQuiet(commands, "sk-ant-api03-agents-third-key");
    expect(kept.credential.agentAllowlist).toEqual(["other"]);
  });

  it("refuses an unknown agent for --set-provider before the stored key changes", async () => {
    const commands = new RuntimeProvidersClaudeCommands();
    await configureQuiet(commands, "sk-ant-api03-set-provider-kept-key", { agents: "main" });
    let thrown: unknown;
    await captureConsoleAsync(async () => {
      try {
        await commands.configure("sk-ant-api03-set-provider-new-key", false, "ghost", undefined, true, true);
      } catch (error) {
        thrown = error;
      }
    });
    expect((thrown as InstanceType<typeof ContractError>).code).toBe("AGENT_NOT_FOUND");
    expect((await keyFor("main"))?.resolvedEnv).toEqual({ ANTHROPIC_API_KEY: "sk-ant-api03-set-provider-kept-key" });
  });

  it("makes a credential a 401 left invalid usable again when a new key is configured", async () => {
    const { getDb } = await import("../../router/router-db.js");
    const commands = new RuntimeProvidersClaudeCommands();
    const first = await configureQuiet(commands, "sk-ant-api03-rejected-by-provider", { agents: "main" });
    // What a 401 on the first turn leaves (credential-store statusForFailure: auth_invalid -> invalid).
    getDb()
      .prepare("UPDATE runtime_credentials SET status = 'invalid', last_error_reason = 'auth_invalid' WHERE id = ?")
      .run(first.credential.id);
    getDb()
      .prepare(
        `INSERT INTO runtime_credential_health (credential_id, last_failure_at, consecutive_failures, request_count,
           last_failure_kind, updated_at) VALUES (?, ?, 1, 1, 'auth_invalid', ?)
         ON CONFLICT(credential_id) DO UPDATE SET consecutive_failures = 1, last_failure_kind = 'auth_invalid'`,
      )
      .run(first.credential.id, Date.now(), Date.now());
    expect(await keyFor("main")).toBeNull();

    const rotated = await configureQuiet(commands, "sk-ant-api03-replacement-key-ok", { agents: "main" });
    expect(rotated.credential.id).toBe(first.credential.id);
    // A normal session start, pool refresh included, now uses the new key.
    expect((await keyFor("main"))?.resolvedEnv).toEqual({ ANTHROPIC_API_KEY: "sk-ant-api03-replacement-key-ok" });
  });

  it("lets a late 401 of the replaced key leave the new one usable, and a 401 of the new key count", async () => {
    const { getRuntimeCredential, recordRuntimeCredentialFailure } = await import("../../runtime/credential-store.js");
    const commands = new RuntimeProvidersClaudeCommands();
    const first = await configureQuiet(commands, "sk-ant-api03-old-session-key-value", { agents: "main" });
    // A session resolved the old key, and the reference it read it from, before the rotation.
    const oldSession = await keyFor("main");
    expect(oldSession?.secretRefs).toHaveLength(1);
    await configureQuiet(commands, "sk-ant-api03-new-session-key-value", { agents: "main" });
    const signal = {
      kind: "auth_invalid" as const,
      confidence: "high" as const,
      runtimeProvider: "claude",
      scope: "credential" as const,
      source: "http" as const,
    };
    recordRuntimeCredentialFailure(first.credential.id, signal, undefined, { secretRefs: oldSession!.secretRefs! });
    expect(getRuntimeCredential(first.credential.id)?.status).toBe("healthy");
    const newSession = await keyFor("main");
    expect(newSession?.resolvedEnv).toEqual({ ANTHROPIC_API_KEY: "sk-ant-api03-new-session-key-value" });
    expect(newSession?.secretRefs).not.toEqual(oldSession?.secretRefs);
    recordRuntimeCredentialFailure(first.credential.id, signal, undefined, { secretRefs: newSession!.secretRefs! });
    expect(getRuntimeCredential(first.credential.id)?.status).toBe("invalid");
  });

  it("rotates an API key under the next revision's reference and drops the old value", async () => {
    const { readdirSync } = await import("node:fs");
    const { getRuntimeCredential } = await import("../../runtime/credential-store.js");
    const commands = new RuntimeProvidersClaudeCommands();
    const directory = join(process.env.RAVI_STATE_DIR!, "credential-secrets");
    const first = await configureQuiet(commands, "sk-ant-api03-first-revision-value", { agents: "main" });
    const refOf = () => getRuntimeCredential(first.credential.id)!.bindings[0]!.secretRef;
    const firstRef = refOf();
    await configureQuiet(commands, "sk-ant-api03-second-revision-value", { agents: "main" });
    expect(refOf()).not.toBe(firstRef);
    expect(readdirSync(directory)).toHaveLength(1);
    const binding = await keyFor("main");
    expect(binding?.secretRefs).toEqual([refOf()]);
    expect(binding?.resolvedEnv).toEqual({ ANTHROPIC_API_KEY: "sk-ant-api03-second-revision-value" });
  });

  it("runs one configure at a time: a second one waits, then refuses without writing anything", async () => {
    const { existsSync, readdirSync } = await import("node:fs");
    const { acquireKernelLock } = await import("../../cloud-auth/store-lock.js");
    const { listRuntimeCredentials } = await import("../../runtime/credential-store.js");
    const lock = acquireKernelLock(join(process.env.RAVI_STATE_DIR!, "runtime-provider-configure.lock"), 0);
    expect(lock).not.toBeNull();
    const commands = new RuntimeProvidersClaudeCommands();
    let thrown: unknown;
    try {
      await captureConsoleAsync(async () => {
        try {
          await commands.configure("sk-ant-api03-waits-for-the-lock", false, "main", undefined, false, true);
        } catch (error) {
          thrown = error;
        }
      });
    } finally {
      lock!.release();
    }
    const envelope = (thrown as InstanceType<typeof ContractError>).envelope();
    expect(envelope.error.code).toBe("USAGE_ERROR");
    expect(JSON.stringify(envelope)).toContain("retryable");
    expect(listRuntimeCredentials({ includeDisabled: true }).total).toBe(0);
    const directory = join(process.env.RAVI_STATE_DIR!, "credential-secrets");
    expect(existsSync(directory) ? readdirSync(directory) : []).toEqual([]);
    // Released: the same configure goes through.
    const done = await configureQuiet(commands, "sk-ant-api03-waits-for-the-lock", { agents: "main" });
    expect(done.credentialCreated).toBe(true);
  }, 20_000);

  it("sets the provider of main when --set-provider comes without --agents, also on a rotation", async () => {
    const commands = new RuntimeProvidersClaudeCommands();
    await configureQuiet(commands, "sk-ant-api03-set-provider-scope-one", { agents: "other" });
    const rotated = (
      await captureConsoleAsync(() =>
        commands.configure("sk-ant-api03-set-provider-scope-two", false, undefined, undefined, true, true),
      )
    ).result as { agents: Array<{ id: string }>; credential: { agentAllowlist: string[] } };
    expect(rotated.agents.map((agent) => agent.id)).toEqual(["main"]);
    expect(rotated.credential.agentAllowlist).toEqual(["other"]);
  });

  it("refuses to rotate a credential with this label that reads its token from somewhere else", async () => {
    const { existsSync, readFileSync } = await import("node:fs");
    const { getRaviEnvFilePath } = await import("../../runtime/ravi-env-file.js");
    const { createRuntimeCredential } = await import("../../runtime/credential-store.js");
    createRuntimeCredential({
      label: "claude-oauth",
      runtimeProvider: "claude",
      upstreamProvider: "anthropic",
      authMethod: "claude-oauth",
      sourceKind: "env",
      agentAllowlist: ["main"],
      bindings: [
        {
          sourceKind: "env",
          targetKind: "env",
          targetName: "CLAUDE_CODE_OAUTH_TOKEN",
          secretRef: "env:OTHER_TOKEN",
          sensitive: true,
          remoteForward: false,
        },
      ],
    });
    const commands = new RuntimeProvidersClaudeCommands();
    const token = "sk-ant-oat01-conflicting-label-token";
    let thrown: unknown;
    await captureConsoleAsync(async () => {
      try {
        await commands.configure(token, false, undefined, undefined, false, true);
      } catch (error) {
        thrown = error;
      }
    });
    const envelope = (thrown as InstanceType<typeof ContractError>).envelope();
    expect(envelope.error.code).toBe("USAGE_ERROR");
    expect(JSON.stringify(envelope)).not.toContain(token);
    const envPath = getRaviEnvFilePath();
    expect(existsSync(envPath) ? readFileSync(envPath, "utf8") : "").not.toContain(token);
  });

  it("keeps a disabled credential disabled and says so", async () => {
    const { setRuntimeCredentialEnabled } = await import("../../runtime/credential-store.js");
    const commands = new RuntimeProvidersClaudeCommands();
    const first = await configureQuiet(commands, "sk-ant-api03-disabled-first-key", { agents: "main" });
    setRuntimeCredentialEnabled(first.credential.id, false);
    const result = await captureConsoleAsync(() =>
      commands.configure("sk-ant-api03-disabled-second-key", false, undefined, undefined, false, false),
    );
    expect(result.output).toContain("is disabled");
    expect(result.output).not.toContain("configured");
    expect((result.result as { credential: { enabled: boolean } }).credential.enabled).toBe(false);
    expect(await keyFor("main")).toBeNull();
  });

  it("prefers a usable OAuth credential over an API key, in either configuration order", async () => {
    const oauth = "sk-ant-oat01-preferred-subscription-token";
    const orders = [
      ["api", "oauth"],
      ["oauth", "api"],
    ] as const;
    const commands = new RuntimeProvidersClaudeCommands();
    for (const [index, order] of orders.entries()) {
      for (const kind of order) {
        const configured = await configureQuiet(
          commands,
          kind === "api" ? `sk-ant-api03-billed-fallback-key-${index}` : oauth,
          { agents: "main", label: `${kind}-${index}` },
        );
        expect(configured.credential.priority).toBe(kind === "api" ? -10 : 0);
      }
      expect((await keyFor("main", { CLAUDE_CODE_OAUTH_TOKEN: oauth }))?.authMethod).toBe("claude-oauth");
      // No OAuth token where the credential reads it: an API key serves.
      expect((await keyFor("main", {}))?.authMethod).toBe("api-key");
    }
  });

  it("refuses an API key value that cannot be one, before anything is written and without echoing it", async () => {
    const { existsSync, readdirSync } = await import("node:fs");
    const { listRuntimeCredentials } = await import("../../runtime/credential-store.js");
    const commands = new RuntimeProvidersClaudeCommands();
    const directory = join(process.env.RAVI_STATE_DIR!, "credential-secrets");
    for (const value of [
      "sk-ant-api03-has a-space-inside-value",
      "sk-ant-api03-two\nsk-ant-api03-keys-pasted",
      "sk-ant-api03-control\u0007-character-value",
      "sk-ant-api03-non-ascii-ç-character-value",
      `sk-ant-api03-${"a".repeat(600)}`,
      "sk-ant-api03-zq9x",
      "sk-ant-oatX-not-a-real-oauth-token",
    ]) {
      let thrown: unknown;
      await captureConsoleAsync(async () => {
        try {
          await commands.configure(value, false, undefined, undefined, false, true);
        } catch (error) {
          thrown = error;
        }
      });
      expect(thrown).toBeInstanceOf(ContractError);
      const envelope = (thrown as InstanceType<typeof ContractError>).envelope();
      expect(envelope.error.code).toBe("USAGE_ERROR");
      expect(JSON.stringify(envelope)).not.toContain(value.slice(14));
      expect(listRuntimeCredentials({ includeDisabled: true }).total).toBe(0);
      expect(existsSync(directory) ? readdirSync(directory) : []).toEqual([]);
    }
  });

  it("refuses to resolve a ravi-secret binding whose stored value is gone, without leaking storage details", async () => {
    const { readdirSync, unlinkSync } = await import("node:fs");
    const { previewRuntimeCredentialResolution } = await import("../../runtime/credential-resolver.js");
    const commands = new RuntimeProvidersClaudeCommands();
    await captureConsoleAsync(() =>
      commands.configure("sk-ant-api03-missing-file-secret", false, "main", undefined, false, true),
    );
    const directory = join(process.env.RAVI_STATE_DIR!, "credential-secrets");
    for (const file of readdirSync(directory)) unlinkSync(join(directory, file));
    const preview = previewRuntimeCredentialResolution({ runtimeProvider: "claude", agentId: "main", env: {} });
    expect(preview.selected).toBeNull();
    expect(preview.rejected.map((item) => item.reason)).toEqual(["missing_secret:ravi-secret:[redacted]"]);
    expect(JSON.stringify(preview.rejected)).not.toContain(directory);
  });

  it("keeps an OAuth token on the claude-oauth path and says a reload is needed outside the daemon", async () => {
    const commands = new RuntimeProvidersClaudeCommands();
    const token = "sk-ant-oat01-outside-daemon-secret";
    const result = await captureConsoleAsync(() => commands.configure(token, false, undefined, undefined, false, true));
    const payload = result.result as {
      env: { key: string; daemonReloadRequired: boolean };
      secretStore: string;
      daemonReloadRequired: boolean;
      credential: { label: string; authMethod: string };
    };
    expect(payload.env).toMatchObject({ key: "CLAUDE_CODE_OAUTH_TOKEN", daemonReloadRequired: true });
    expect(payload).toMatchObject({ secretStore: "env", daemonReloadRequired: true });
    expect(payload.credential).toMatchObject({ label: "claude-oauth", authMethod: "claude-oauth" });
    expect(process.env.ANTHROPIC_API_KEY).toBeUndefined();
  });

  it("starts, authorizes, and completes a Codex device login", async () => {
    const commands = new RuntimeProvidersCodexLoginCommands({
      env: { ...process.env, CODEX_HOME: join(process.env.RAVI_STATE_DIR!, "codex-test-profile") },
      spawn: () =>
        fakeProcess(`
1. Open this link
 https://auth.openai.com/codex/device
2. Enter this one-time code
 ABCD-EFGH
`),
      isPidAlive: () => true,
      sleep: async () => {},
      startTimeoutMs: 200,
    });
    const started = await captureConsoleAsync(() => commands.start(true));
    const startPayload = started.result as {
      login: { id: string; verificationUrl: string; userCode: string; home: string };
    };
    expect(startPayload.login.verificationUrl).toBe("https://auth.openai.com/codex/device");
    expect(startPayload.login.userCode).toBe("ABCD-EFGH");
    expect(startPayload.login.home).toBe(join(process.env.RAVI_STATE_DIR!, "codex-test-profile"));

    // A bad --label is refused before the login is read: USAGE_ERROR, not LOGIN_NOT_READY.
    try {
      commands.complete(startPayload.login.id, "main", "codex-home\n", false, true);
      throw new Error("expected a bad label to fail");
    } catch (err) {
      expect(err).toBeInstanceOf(ContractError);
      expect((err as ContractError).code).toBe("USAGE_ERROR");
    }

    try {
      commands.complete(startPayload.login.id, "main", "codex-home", false, true);
      throw new Error("expected pending complete to fail");
    } catch (err) {
      expect(err).toBeInstanceOf(ContractError);
      expect((err as ContractError).code).toBe("LOGIN_NOT_READY");
      expect((err as ContractError).details.retryable).toBe(true);
    }

    writeFileSync(join(startPayload.login.home, "auth.json"), '{"ok":true}\n', { mode: 0o600 });
    const status = captureConsole(() => commands.status(startPayload.login.id, true));
    expect(status.result.login.status).toBe("authorized");

    const completed = captureConsole(() => commands.complete(startPayload.login.id, "main", "codex-home", false, true));
    const completePayload = completed.result as {
      credential: { runtimeProvider: string; authMethod: string };
    };
    expect(completePayload.credential).toMatchObject({ runtimeProvider: "codex", authMethod: "codex-profile" });
  });

  it("cancels a Grok login and maps not-found to the contract envelope", async () => {
    const commands = new RuntimeProvidersGrokLoginCommands({
      env: { ...process.env, GROK_HOME: join(process.env.RAVI_STATE_DIR!, "grok-test-profile") },
      spawn: () => fakeProcess("Visit https://auth.x.ai/device and enter code: WXYZ-1234\n"),
      isPidAlive: () => true,
      killPid: () => {},
      sleep: async () => {},
      startTimeoutMs: 200,
    });
    const started = await captureConsoleAsync(() => commands.start(true));
    const id = started.result.login.id;
    const cancelled = captureConsole(() => commands.cancel(id, true));
    expect(cancelled.result.login.status).toBe("cancelled");

    try {
      commands.status("plogin_missing", true);
      throw new Error("expected failure");
    } catch (err) {
      expect(err).toBeInstanceOf(ContractError);
      expect((err as ContractError).code).toBe("LOGIN_NOT_FOUND");
      expect((err as ContractError).exitCode).toBe(1);
    }
  });

  it("registers the Hub gateway paths", () => {
    const table = buildRouteTable(
      buildRegistry([
        RuntimeProvidersClaudeCommands,
        RuntimeProvidersCodexLoginCommands,
        RuntimeProvidersGrokLoginCommands,
      ]),
    );
    expect([...table.byPath.keys()].sort()).toEqual([
      "/api/v1/runtime/providers/claude/configure",
      "/api/v1/runtime/providers/codex/login/cancel",
      "/api/v1/runtime/providers/codex/login/complete",
      "/api/v1/runtime/providers/codex/login/start",
      "/api/v1/runtime/providers/codex/login/status",
      "/api/v1/runtime/providers/grok/login/cancel",
      "/api/v1/runtime/providers/grok/login/complete",
      "/api/v1/runtime/providers/grok/login/start",
      "/api/v1/runtime/providers/grok/login/status",
    ]);
  });
});
