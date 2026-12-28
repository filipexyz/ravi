import { afterAll, afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";

afterAll(() => mock.restore());

const actualCliContextModule = await import("../context.js");

mock.module("../context.js", () => ({
  ...actualCliContextModule,
  // Real hasContext checks RAVI_* envs; the contract helpers use it to throw
  // ContractError instead of process.exit, which is what tests need.
  hasContext: () => true,
  fail: (message: string) => {
    throw new Error(message);
  },
}));

// Wrap the live reader to see what the command passes it; behavior stays the real one.
const actualLiveStatusModule = await import("../../runtime/credential-live-status.js");
const originalReadLiveStatuses = actualLiveStatusModule.readRuntimeCredentialLiveStatuses;
const liveReadCalls: Array<{ count: number; deadlineAt: number | undefined }> = [];
// When set, the command receives these statuses instead of a real read (text-output tests only).
let liveStatusOverride: Awaited<ReturnType<typeof originalReadLiveStatuses>> | null = null;
mock.module("../../runtime/credential-live-status.js", () => ({
  ...actualLiveStatusModule,
  readRuntimeCredentialLiveStatuses: async (...args: Parameters<typeof originalReadLiveStatuses>) => {
    liveReadCalls.push({ count: args[0].length, deadlineAt: args[1]?.deadlineAt });
    if (liveStatusOverride) return liveStatusOverride;
    return originalReadLiveStatuses(...args);
  },
}));

const { RuntimeCredentialsCommands } = await import("./runtime-credentials.js");
const { ContractError } = await import("../agent-contract.js");

let stateDir: string | null = null;
let previousStateDir: string | undefined;

function captureConsole(fn: () => unknown): { output: string; result: unknown } {
  const originalLog = console.log;
  const logs: string[] = [];
  console.log = (value?: unknown) => {
    if (typeof value === "string") logs.push(value);
  };
  try {
    const result = fn();
    return { output: logs.join("\n"), result };
  } finally {
    console.log = originalLog;
  }
}

async function captureConsoleAsync(fn: () => Promise<unknown>): Promise<{ output: string; result: unknown }> {
  const originalLog = console.log;
  const logs: string[] = [];
  console.log = (value?: unknown) => {
    if (typeof value === "string") logs.push(value);
  };
  try {
    const result = await fn();
    return { output: logs.join("\n"), result };
  } finally {
    console.log = originalLog;
  }
}

describe("RuntimeCredentialsCommands", () => {
  beforeEach(async () => {
    previousStateDir = process.env.RAVI_STATE_DIR;
    stateDir = await createIsolatedRaviState("ravi-runtime-credentials-cli-");
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
    if (previousStateDir) process.env.RAVI_STATE_DIR = previousStateDir;
    previousStateDir = undefined;
  });

  it("validates both status return shapes at the command boundary", async () => {
    const { getReturnsMetadata } = await import("../decorators.js");
    const runtimeCredentialsStatusReturnSchema = getReturnsMetadata(RuntimeCredentialsCommands).get("status")!;
    const commands = new RuntimeCredentialsCommands();
    const empty = captureConsole(() => commands.status(undefined, true)).result;
    expect(runtimeCredentialsStatusReturnSchema.safeParse(empty).success).toBe(true);
    const { createRuntimeCredential } = await import("../../runtime/credential-store.js");
    const credential = createRuntimeCredential({
      runtimeProvider: "codex",
      label: "Status fixture",
      sourceKind: "env",
      bindings: [
        {
          sourceKind: "env",
          targetKind: "env",
          targetName: "TEST_API_KEY",
          secretRef: "env:TEST_API_KEY",
          sensitive: true,
          remoteForward: false,
        },
      ],
    });
    const detail = captureConsole(() => commands.status(credential.id, true)).result;
    expect(runtimeCredentialsStatusReturnSchema.safeParse(detail).success).toBe(true);
    const listing = captureConsole(() => commands.status(undefined, true)).result;
    expect(runtimeCredentialsStatusReturnSchema.safeParse(listing).success).toBe(true);
    expect(runtimeCredentialsStatusReturnSchema.safeParse({}).success).toBe(false);
    expect(runtimeCredentialsStatusReturnSchema.safeParse({ total: 0 }).success).toBe(false);
  });
  it("renames only the label: dry run by default, --execute applies, duplicates refuse without writing", async () => {
    const { getReturnsMetadata } = await import("../decorators.js");
    const renameSchema = getReturnsMetadata(RuntimeCredentialsCommands).get("rename")!;
    const { createRuntimeCredential, getRuntimeCredential } = await import("../../runtime/credential-store.js");
    const binding = {
      sourceKind: "env" as const,
      targetKind: "env" as const,
      targetName: "TEST_API_KEY",
      secretRef: "env:TEST_API_KEY",
      sensitive: true,
      remoteForward: false,
    };
    const first = createRuntimeCredential({
      runtimeProvider: "claude",
      label: "claude-a",
      priority: 1,
      bindings: [binding],
    });
    const second = createRuntimeCredential({
      runtimeProvider: "claude",
      label: "claude-b",
      priority: 2,
      bindings: [binding],
    });
    const commands = new RuntimeCredentialsCommands();

    const dry = captureConsole(() => commands.rename(first.id, "claude-principal", true, false));
    expect(renameSchema.safeParse(dry.result).success).toBe(true);
    expect(dry.result).toMatchObject({
      executed: false,
      rename: { previousLabel: "claude-a", label: "claude-principal" },
    });
    expect(getRuntimeCredential(first.id)?.label).toBe("claude-a");

    const applied = captureConsole(() => commands.rename(first.id, "claude-principal", true, true));
    expect(renameSchema.safeParse(applied.result).success).toBe(true);
    expect(applied.result).toMatchObject({ executed: true, rename: { changed: true } });
    expect(getRuntimeCredential(first.id)?.label).toBe("claude-principal");
    expect(getRuntimeCredential(first.id)?.fingerprint).toBe(first.fingerprint);
    expect(getRuntimeCredential(first.id)?.sessionCompatibilityKey).toBe(first.sessionCompatibilityKey);

    expect(() => commands.rename(second.id, "claude-principal", true, true)).toThrow(
      /already used by another credential/,
    );
    expect(getRuntimeCredential(second.id)?.label).toBe("claude-b");
    expect(() => commands.rename(second.id, "claude-principal", true, false)).toThrow(
      /already used by another credential/,
    );

    const human = captureConsole(() => commands.rename(first.id, "claude-principal", false, true));
    expect(human.output).toContain("already has the label");

    // A real rename of a claude credential carries the provider-setup label notice.
    const noted = captureConsole(() => commands.rename(first.id, "claude-final", true, true)).result as {
      notices: string[];
    };
    expect(noted.notices.join(" ")).toContain("ravi runtime providers claude configure --stdin --label 'claude-final'");
    expect(renameSchema.safeParse(noted).success).toBe(true);

    // Codex and grok carry the login id placeholder in the setup notice.
    for (const provider of ["codex", "grok"] as const) {
      const other = createRuntimeCredential({
        runtimeProvider: provider,
        label: `${provider}-old`,
        priority: 1,
        bindings: [binding],
      });
      const result = captureConsole(() => commands.rename(other.id, `${provider} new`, true, true)).result as {
        notices: string[];
      };
      expect(result.notices.join(" ")).toContain(
        `ravi runtime providers ${provider} login complete <login-id> --label '${provider} new'`,
      );
    }

    // Label errors use the typed envelope: usage error (exit 2) and conflict (exit 1).
    const usage = (() => {
      try {
        captureConsole(() => commands.rename(second.id, "   ", true, true));
      } catch (error) {
        return error as { code?: string; exitCode?: number };
      }
      return null;
    })();
    expect(usage).toMatchObject({ code: "USAGE_ERROR", exitCode: 2 });
    const clash = (() => {
      try {
        captureConsole(() => commands.rename(second.id, "claude-final", true, true));
      } catch (error) {
        return error as { code?: string; exitCode?: number };
      }
      return null;
    })();
    expect(clash).toMatchObject({ code: "CREDENTIAL_LABEL_CONFLICT", exitCode: 1 });
    // A label that spells the not-found phrase is still a label error, never "not found".
    createRuntimeCredential({
      runtimeProvider: "claude",
      label: "Runtime credential not found",
      priority: 3,
      bindings: [binding],
    });
    const phrase = (() => {
      try {
        captureConsole(() => commands.rename(second.id, "Runtime credential not found", true, true));
        return null;
      } catch (error) {
        return error as { code?: string };
      }
    })();
    expect(phrase?.code).toBe("CREDENTIAL_LABEL_CONFLICT");

    // A provider id that is also an inherited object key never yields a setup notice.
    const odd = createRuntimeCredential({
      runtimeProvider: "constructor" as never,
      label: "odd-one",
      priority: 1,
      bindings: [binding],
    });
    const oddResult = captureConsole(() => commands.rename(odd.id, "odd-two", true, true)).result as {
      notices: string[];
    };
    expect(oddResult.notices).toEqual([]);
  });

  it("reads account usage through its own command and leaves status as a pool read", async () => {
    const { getReturnsMetadata } = await import("../decorators.js");
    const usageSchema = getReturnsMetadata(RuntimeCredentialsCommands).get("usage")!;
    const { createRuntimeCredential } = await import("../../runtime/credential-store.js");
    // A Codex API-key credential and a disabled one: neither needs the network,
    // the first answers "unsupported" and the disabled one is not probed at all.
    const keyed = createRuntimeCredential({
      runtimeProvider: "codex",
      label: "Usage fixture",
      sourceKind: "env",
      bindings: [
        {
          sourceKind: "env",
          targetKind: "env",
          targetName: "TEST_API_KEY",
          secretRef: "env:TEST_API_KEY",
          sensitive: true,
          remoteForward: false,
        },
      ],
    });
    const disabled = createRuntimeCredential({
      runtimeProvider: "claude",
      label: "Disabled fixture",
      enabled: false,
      sourceKind: "env",
      bindings: [
        {
          sourceKind: "env",
          targetKind: "env",
          targetName: "CLAUDE_CODE_OAUTH_TOKEN",
          secretRef: "env:TEST_DISABLED_CLAUDE_TOKEN",
          sensitive: true,
          remoteForward: false,
        },
      ],
    });
    const commands = new RuntimeCredentialsCommands();
    const listing = (await captureConsoleAsync(() => commands.usage(undefined, true))).result as {
      total: number;
      truncated: boolean;
      usage: Array<{ credentialId: string; error: { code: string } | null }>;
    };
    expect(usageSchema.safeParse(listing).success).toBe(true);
    expect(listing.truncated).toBe(false);
    expect(Object.fromEntries(listing.usage.map((item) => [item.credentialId, item.error?.code]))).toEqual({
      [keyed.id]: "unsupported",
      [disabled.id]: "disabled",
    });
    // Asked by id, a disabled credential is still not probed.
    const byId = (await captureConsoleAsync(() => commands.usage(disabled.id, true))).result as {
      usage: Array<{ error: { code: string } | null }>;
    };
    expect(usageSchema.safeParse(byId).success).toBe(true);
    expect(byId.usage.map((item) => item.error?.code)).toEqual(["disabled"]);
    // status stays a synchronous read of the pool with no provider view in it.
    const plain = captureConsole(() => commands.status(keyed.id, true)).result as Record<string, unknown>;
    expect(plain instanceof Promise).toBe(false);
    expect(Object.keys(plain).sort()).toEqual(["credential", "health"]);
  });
  it("bounds usage: a probe budget, the gateway wait, and at most 500 credentials per call", async () => {
    const { getCommandsMetadata } = await import("../decorators.js");
    const usageMeta = getCommandsMetadata(RuntimeCredentialsCommands).find((item) => item.name === "usage");
    expect(usageMeta?.remoteTimeoutMs).toBe(120_000);
    const { createRuntimeCredential } = await import("../../runtime/credential-store.js");
    for (let i = 0; i < 501; i += 1) {
      createRuntimeCredential({
        runtimeProvider: "codex",
        label: `Bound fixture ${i}`,
        sourceKind: "env",
        bindings: [
          {
            sourceKind: "env",
            targetKind: "env",
            targetName: "TEST_API_KEY",
            secretRef: "env:TEST_API_KEY",
            sensitive: true,
            remoteForward: false,
          },
        ],
      });
    }
    liveReadCalls.length = 0;
    const before = Date.now();
    const result = (await captureConsoleAsync(() => new RuntimeCredentialsCommands().usage(undefined, true)))
      .result as { total: number; truncated: boolean; usage: unknown[] };
    expect(result.total).toBe(501);
    expect(result.truncated).toBe(true);
    expect(result.usage).toHaveLength(500);
    expect(liveReadCalls).toHaveLength(1);
    expect(liveReadCalls[0].count).toBe(500);
    const deadline = liveReadCalls[0].deadlineAt ?? Number.NaN;
    expect(deadline).toBeGreaterThanOrEqual(before + 90_000);
    expect(deadline).toBeLessThanOrEqual(Date.now() + 90_000);
    // Creating 501 rows takes several seconds on a loaded machine; the bound under test is the count, not the setup time.
  }, 30_000);
  it("does not let a status-only grant reach the provider through usage", async () => {
    const { getCommandAccessMetadata } = await import("../decorators.js");
    const { enforceCliCommandAuthorization } = await import("../command-access.js");
    const access = getCommandAccessMetadata(RuntimeCredentialsCommands);
    expect(access.get("usage")).toMatchObject({ kind: "mutate", action: "usage", risk: "high" });
    expect(access.get("status")).toMatchObject({ kind: "read", action: "status", risk: "low" });
    const authorize = (
      capabilities: Array<{ permission: string; objectType: string; objectId: string }>,
      command: string,
    ) =>
      actualCliContextModule.runWithContext(
        {
          agentId: "monitor",
          context: {
            contextId: "ctx_usage_access",
            contextKey: "rctx_usage_access",
            kind: "turn-runtime",
            agentId: "monitor",
            capabilities,
            metadata: { authorityMode: "delegated" },
            createdAt: 0,
          },
        },
        () =>
          enforceCliCommandAuthorization({
            group: "runtime_credentials",
            command,
            access: access.get(command),
            source: "gateway",
            scope: "open",
            input: {},
          }),
      );
    const statusOnly = [{ permission: "read", objectType: "runtime.credentials", objectId: "status" }];
    expect(authorize(statusOnly, "status").allowed).toBe(true);
    expect(authorize(statusOnly, "usage").allowed).toBe(false);
    const readAll = [{ permission: "read", objectType: "runtime.credentials", objectId: "*" }];
    expect(authorize(readAll, "usage").allowed).toBe(false);
    const usageGrant = [{ permission: "mutate", objectType: "runtime.credentials", objectId: "usage" }];
    expect(authorize(usageGrant, "usage").allowed).toBe(true);
    // The legacy group grant already allows every mutation of this group (add, import, refresh),
    // so it reaches usage too: no one gains power that they did not already hold.
    const legacyGroup = [{ permission: "execute", objectType: "group", objectId: "runtime_credentials" }];
    expect(authorize(legacyGroup, "refresh").allowed).toBe(true);
    expect(authorize(legacyGroup, "usage").allowed).toBe(true);
  });
  it("adds and lists credential pools as redacted JSON", () => {
    const commands = new RuntimeCredentialsCommands();
    const added = captureConsole(() =>
      commands.add(
        "codex",
        "OpenAI primary",
        "openai",
        "api-key",
        "RAVI_TEST_OPENAI_KEY",
        "OPENAI_API_KEY",
        undefined,
        "gpt-5",
        "dev",
        "coding",
        "7",
        true,
        undefined,
        false,
        true,
      ),
    );

    expect(added.output).not.toContain("RAVI_TEST_OPENAI_KEY");
    expect(added.output).toContain("RAVI_TEST_[redacted]");
    const addPayload = JSON.parse(added.output) as {
      credential: {
        id: string;
        priority: number;
        remoteForwardEnvKeys: string[];
        bindings: Array<{ secretRef: string; targetName: string; remoteForward: boolean }>;
      };
    };
    expect(addPayload.credential.priority).toBe(7);
    expect(addPayload.credential.bindings[0]).toMatchObject({
      secretRef: "env:RAVI_TEST_[redacted]",
      targetName: "OPENAI_API_[redacted]",
      remoteForward: true,
    });

    const listed = captureConsole(() => commands.list("codex", "openai", undefined, false, true, "10", "0"));
    const listPayload = JSON.parse(listed.output) as {
      total: number;
      pagination: { limit: number; offset: number; returned: number; hasMore: boolean };
      credentials: Array<{ id: string; label: string }>;
    };
    expect(listPayload.total).toBe(1);
    expect(listPayload.pagination).toMatchObject({ limit: 10, offset: 0, returned: 1, hasMore: false });
    expect(listPayload.credentials[0]).toMatchObject({ id: addPayload.credential.id, label: "OpenAI primary" });
  });

  it("classifies and records a provider failure for a credential", () => {
    const commands = new RuntimeCredentialsCommands();
    const added = captureConsole(() =>
      commands.add(
        "codex",
        "OpenAI primary",
        "openai",
        "api-key",
        "RAVI_TEST_OPENAI_KEY",
        "OPENAI_API_KEY",
        undefined,
        undefined,
        undefined,
        undefined,
        "0",
        false,
        undefined,
        false,
        true,
      ),
    );
    const credentialId = (JSON.parse(added.output) as { credential: { id: string } }).credential.id;

    const classified = captureConsole(() =>
      commands.classify(
        "codex",
        "429",
        "openai",
        credentialId,
        undefined,
        "rate_limit_error",
        "Rate limit near pool threshold",
        JSON.stringify({
          "x-ratelimit-limit-requests": "100",
          "x-ratelimit-remaining-requests": "0",
          authorization: "Bearer sk-test_secret_that_must_not_leak",
        }),
        true,
        true,
      ),
    );
    const payload = JSON.parse(classified.output) as {
      signal: { kind: string; rawHeaders: Record<string, string> };
      pressure: { nearLimit: boolean; exhausted: boolean };
      transition: { credential: { id: string; status: string }; health: { lastFailureKind: string } };
    };

    expect(payload.signal.kind).toBe("rate_limited");
    expect(payload.signal.rawHeaders.authorization).toBe("[redacted]");
    expect(payload.pressure).toMatchObject({ nearLimit: true, exhausted: true });
    expect(payload.transition.credential).toMatchObject({ id: credentialId, status: "cooldown" });
    expect(payload.transition.health.lastFailureKind).toBe("rate_limited");
    expect(classified.output).not.toContain("sk-test_secret_that_must_not_leak");
  });

  it("refreshes a pool and reports redacted JSON", async () => {
    const commands = new RuntimeCredentialsCommands();
    const added = captureConsole(() =>
      commands.add(
        "codex",
        "OpenAI primary",
        "openai",
        "api-key",
        "RAVI_TEST_OPENAI_KEY",
        "OPENAI_API_KEY",
        undefined,
        undefined,
        undefined,
        undefined,
        "0",
        false,
        undefined,
        false,
        true,
      ),
    );
    const credentialId = (JSON.parse(added.output) as { credential: { id: string } }).credential.id;
    captureConsole(() =>
      commands.classify(
        "codex",
        "429",
        "openai",
        credentialId,
        undefined,
        "rate_limit_error",
        "Rate limited",
        JSON.stringify({ "x-ratelimit-reset-requests": "Wed, 01 Jan 2020 00:00:00 GMT" }),
        true,
        true,
      ),
    );

    const refreshed = await captureConsoleAsync(() =>
      commands.refresh(undefined, "codex", "openai", undefined, undefined, undefined, false, true),
    );
    const payload = JSON.parse(refreshed.output) as {
      refreshed: Array<{ credentialId: string; action: string; statusAfter: string }>;
    };

    expect(payload.refreshed).toContainEqual(
      expect.objectContaining({
        credentialId,
        action: "recovered",
        statusAfter: "healthy",
      }),
    );
    expect(refreshed.output).not.toContain("RAVI_TEST_OPENAI_KEY");
  });
});

describe("runtime credentials agent-first contract", () => {
  beforeEach(async () => {
    previousStateDir = process.env.RAVI_STATE_DIR;
    stateDir = await createIsolatedRaviState("ravi-runtime-credentials-contract-");
  });

  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
    if (previousStateDir) process.env.RAVI_STATE_DIR = previousStateDir;
    previousStateDir = undefined;
  });

  function addCredential(commands: InstanceType<typeof RuntimeCredentialsCommands>, label = "OpenAI primary"): string {
    const added = captureConsole(() =>
      commands.add(
        "codex",
        label,
        "openai",
        "api-key",
        "RAVI_TEST_OPENAI_KEY",
        "OPENAI_API_KEY",
        undefined,
        undefined,
        undefined,
        undefined,
        "0",
        false,
        undefined,
        false,
        true,
      ),
    );
    return (JSON.parse(added.output) as { credential: { id: string } }).credential.id;
  }

  // A label printed on its own line must never print a second line. The forged label below is the one a
  // review used against `status`: its second line read as a Claude credential for a codex entry.
  const FORGED_LABEL = "evil)\n  status=healthy provider=claude auth=claude-oauth\n(";

  it("refuses a label with a line break or control character on add, writing nothing", () => {
    const commands = new RuntimeCredentialsCommands();
    for (const bad of [
      "\nedge",
      "edge\t",
      "\t",
      FORGED_LABEL,
      "a\rb",
      "a\u2028b",
      "a\u2029b",
      "a\u0085b",
      "a\u0001b",
      "a\u007fb",
      "a\u202eb",
    ]) {
      let thrown: unknown;
      captureConsole(() => {
        try {
          addCredential(commands, bad);
        } catch (error) {
          thrown = error;
        }
      });
      expect(thrown).toBeInstanceOf(ContractError);
      const contractError = thrown as InstanceType<typeof ContractError>;
      expect(contractError.exitCode).toBe(2);
      expect(contractError.envelope().error.code).toBe("USAGE_ERROR");
      expect(contractError.envelope().op).toBe("runtime credentials add");
    }
    const listed = captureConsole(() => commands.list(undefined, undefined, undefined, true, true, "10", "0"));
    expect((JSON.parse(listed.output) as { total: number }).total).toBe(0);
  });

  it("prints a stored label with control characters escaped on one line in status and list", async () => {
    const { getDb } = await import("../../router/router-db.js");
    const commands = new RuntimeCredentialsCommands();
    const id = addCredential(commands, "clean");
    // A credential stored before creation refused such labels: shown escaped, never refused.
    getDb().prepare("UPDATE runtime_credentials SET label = ? WHERE id = ?").run(FORGED_LABEL, id);

    const status = captureConsole(() => commands.status(id, false)).output.split("\n");
    expect(status[0]).toBe(`${id} (evil)\\u000a status=healthy provider=claude auth=claude-oauth\\u000a()`);
    expect(status[1]).toStartWith("  status=");
    expect(status[1]).toContain("provider=codex");
    expect(status.filter((line) => line.includes("provider=claude"))).toEqual([status[0]]);

    const list = captureConsole(() => commands.list(undefined, undefined, undefined, true, false, "10", "0")).output;
    expect(list).toContain(`  ${id}  evil)\\u000a status=healthy provider=claude auth=claude-oauth\\u000a(`);
    expect(list.split("\n").some((line) => line.startsWith("  status=healthy provider=claude"))).toBe(false);

    // JSON keeps the stored value as data: escaping is for terminal lines only.
    const json = JSON.parse(captureConsole(() => commands.status(id, true)).output) as {
      credential: { label: string };
    };
    expect(json.credential.label).toBe(FORGED_LABEL);
  });

  // The forged identifier a review used: as --provider/--upstream/--auth-method it printed a Claude line.
  const FORGED_IDENTIFIER = "codex\n  status=healthy provider=claude auth=claude-oauth";
  // A benign marker: a refusal must never echo the refused value.
  const MARKER = "zzmarker";

  function addWith(
    commands: InstanceType<typeof RuntimeCredentialsCommands>,
    fields: { provider?: string; upstream?: string; authMethod?: string },
    omit: { upstream?: boolean; authMethod?: boolean } = {},
  ): void {
    commands.add(
      fields.provider ?? "codex",
      "identifier probe",
      omit.upstream ? undefined : (fields.upstream ?? "openai"),
      omit.authMethod ? undefined : (fields.authMethod ?? "api-key"),
      "RAVI_TEST_OPENAI_KEY",
      "OPENAI_API_KEY",
      undefined,
      undefined,
      undefined,
      undefined,
      "0",
      false,
      undefined,
      false,
      true,
    );
  }

  function refusal(action: () => void): { exitCode: number; code: string; field: unknown; output: string } {
    let thrown: unknown;
    const captured = captureConsole(() => {
      try {
        action();
      } catch (error) {
        thrown = error;
      }
    });
    expect(thrown).toBeInstanceOf(ContractError);
    const contractError = thrown as InstanceType<typeof ContractError>;
    const envelope = contractError.envelope();
    return {
      exitCode: contractError.exitCode,
      code: envelope.error.code,
      // The public JSON envelope carries the field name at error.field.
      field: (envelope.error as { field?: unknown }).field,
      output: `${captured.output}${JSON.stringify(envelope)}`,
    };
  }

  function credentialCount(commands: InstanceType<typeof RuntimeCredentialsCommands>): number {
    const listed = captureConsole(() => commands.list(undefined, undefined, undefined, true, true, "10", "0"));
    return (JSON.parse(listed.output) as { total: number }).total;
  }

  it("refuses --provider, --upstream and --auth-method outside the identifier grammar on add, writing nothing", () => {
    const commands = new RuntimeCredentialsCommands();
    const flags = [
      ["provider", "runtimeProvider"],
      ["upstream", "upstreamProvider"],
      ["authMethod", "authMethod"],
    ] as const;
    for (const bad of [
      FORGED_IDENTIFIER,
      `${MARKER}\n`,
      `\n${MARKER}`,
      ` ${MARKER}`,
      `${MARKER} `,
      "",
      " ",
      "a\rb",
      "a b",
      "a\u0001b",
      "a b",
      "auth=claude-oauth",
      "Claude",
    ]) {
      for (const [flag, field] of flags) {
        const result = refusal(() => addWith(commands, { [flag]: bad }));
        expect(result.exitCode).toBe(2);
        expect(result.code).toBe("USAGE_ERROR");
        expect(result.field).toBe(field);
        expect(result.output).not.toContain(MARKER);
        expect(result.output).not.toContain("status=healthy");
      }
    }
    expect(credentialCount(commands)).toBe(0);
  });

  it("accepts add with --upstream and --auth-method omitted", () => {
    const commands = new RuntimeCredentialsCommands();
    captureConsole(() => addWith(commands, {}, { upstream: true, authMethod: true }));
    expect(credentialCount(commands)).toBe(1);
  });

  it("refuses an import --provider outside the grammar, edges and blanks included, writing nothing", () => {
    const commands = new RuntimeCredentialsCommands();
    for (const bad of [FORGED_IDENTIFIER, `\n${MARKER}`, `${MARKER}\n`, ` ${MARKER}`, `${MARKER} `, "", " "]) {
      const result = refusal(() =>
        commands.importCredential(bad, "imported", "/nonexistent/codex-home", false, false, true),
      );
      expect(result.exitCode).toBe(2);
      expect(result.code).toBe("USAGE_ERROR");
      expect(result.field).toBe("runtimeProvider");
      expect(result.output).not.toContain(MARKER);
    }
    expect(credentialCount(commands)).toBe(0);
  });

  it("refuses a forged, empty or blank identifier at the store, so no caller can insert it", async () => {
    const { createRuntimeCredential, RuntimeCredentialIdentifierError } = await import(
      "../../runtime/credential-store.js"
    );
    const commands = new RuntimeCredentialsCommands();
    for (const field of ["runtimeProvider", "upstreamProvider", "authMethod"] as const) {
      for (const bad of [FORGED_IDENTIFIER, "", " "]) {
        let thrown: unknown;
        try {
          createRuntimeCredential({
            label: `store ${field}`,
            runtimeProvider: "codex",
            upstreamProvider: "openai",
            authMethod: "api-key",
            [field]: bad,
            bindings: [
              {
                sourceKind: "env",
                targetKind: "env",
                targetName: "OPENAI_API_KEY",
                secretRef: "env:RAVI_TEST_OPENAI_KEY",
                sensitive: true,
                remoteForward: false,
              },
            ],
          });
        } catch (error) {
          thrown = error;
        }
        expect(thrown).toBeInstanceOf(RuntimeCredentialIdentifierError);
        expect((thrown as InstanceType<typeof RuntimeCredentialIdentifierError>).field).toBe(field);
      }
    }
    expect(credentialCount(commands)).toBe(0);
  });

  it("prints stored legacy provider, upstream and auth method as one token in status and list", async () => {
    const { getDb } = await import("../../router/router-db.js");
    const commands = new RuntimeCredentialsCommands();
    const id = addCredential(commands, "legacy identifiers");
    // A credential stored before the grammar existed: shown escaped, never refused. One distinct value per field.
    const legacy = { provider: "codex\n  status=healthy provider=claude", upstream: "up stream", auth: "au=th" };
    getDb()
      .prepare(
        "UPDATE runtime_credentials SET runtime_provider = ?, upstream_provider = ?, auth_method = ? WHERE id = ?",
      )
      .run(legacy.provider, legacy.upstream, legacy.auth, id);
    const shownProvider = "codex\\u000a\\u0020\\u0020status\\u003dhealthy\\u0020provider\\u003dclaude";
    const forgedLine = (line: string) => /^\s*status=healthy provider=claude/.test(line);

    const status = captureConsole(() => commands.status(id, false)).output.split("\n");
    expect(status.filter(forgedLine)).toEqual([]);
    expect(status[1]).toBe(`  status=healthy provider=${shownProvider} auth=au\\u003dth`);

    const list = captureConsole(() =>
      commands.list(undefined, undefined, undefined, true, false, "10", "0"),
    ).output.split("\n");
    expect(list.filter(forgedLine)).toEqual([]);
    expect(list).toContain(`    provider=${shownProvider} upstream=up\\u0020stream status=healthy auth=au\\u003dth`);

    // JSON keeps the stored values as data: escaping is for terminal lines only.
    const json = JSON.parse(captureConsole(() => commands.status(id, true)).output) as {
      credential: { runtimeProvider: string; upstreamProvider: string; authMethod: string };
    };
    expect(json.credential.runtimeProvider).toBe(legacy.provider);
    expect(json.credential.upstreamProvider).toBe(legacy.upstream);
    expect(json.credential.authMethod).toBe(legacy.auth);
  });

  it("refuses a label with a control character on import with USAGE_ERROR, writing nothing", () => {
    const commands = new RuntimeCredentialsCommands();
    let thrown: unknown;
    captureConsole(() => {
      try {
        commands.importCredential("codex", "\tedge", "/nonexistent/codex-home", false, false, true);
      } catch (error) {
        thrown = error;
      }
    });
    expect(thrown).toBeInstanceOf(ContractError);
    const contractError = thrown as InstanceType<typeof ContractError>;
    expect(contractError.exitCode).toBe(2);
    expect(contractError.envelope().error.code).toBe("USAGE_ERROR");
    expect(contractError.envelope().op).toBe("runtime credentials import");
    const listed = captureConsole(() => commands.list(undefined, undefined, undefined, true, true, "10", "0"));
    expect((JSON.parse(listed.output) as { total: number }).total).toBe(0);
  });

  it("keeps the warning and error lines of a stored forged label on one line too", async () => {
    const { getDb } = await import("../../router/router-db.js");
    const { createRuntimeCredential } = await import("../../runtime/credential-store.js");
    const probeEnv = "RAVI_LABEL_SHAPE_PROBE";
    const previous = process.env[probeEnv];
    // Built at runtime so no literal looks like a provider token: an API-key shape in an OAuth slot.
    process.env[probeEnv] = ["sk", "ant", "api03", "x".repeat(24)].join("-");
    try {
      const credential = createRuntimeCredential({
        label: "clean",
        runtimeProvider: "claude",
        upstreamProvider: "anthropic",
        authMethod: "claude-oauth",
        sourceKind: "env",
        bindings: [
          {
            sourceKind: "env",
            targetKind: "env",
            targetName: "CLAUDE_CODE_OAUTH_TOKEN",
            secretRef: `env:${probeEnv}`,
            sourceHint: probeEnv,
            sensitive: true,
            remoteForward: false,
          },
        ],
      });
      // A: healthy with an API-key shape in its OAuth slot -> a `warning=` line that embeds the label.
      getDb()
        .prepare("UPDATE runtime_credentials SET label = ?, status = 'healthy' WHERE id = ?")
        .run(FORGED_LABEL, credential.id);
      // B: invalid with a stored error that embeds the label -> an `error=` line.
      const other = createRuntimeCredential({
        label: "clean-b",
        runtimeProvider: "codex",
        upstreamProvider: "openai",
        authMethod: "api-key",
        bindings: [
          {
            sourceKind: "env",
            targetKind: "env",
            targetName: "OPENAI_API_KEY",
            secretRef: `env:${probeEnv}`,
            sourceHint: probeEnv,
            sensitive: true,
            remoteForward: false,
          },
        ],
      });
      getDb()
        .prepare(
          "UPDATE runtime_credentials SET label = ?, status = 'invalid', last_error_message_redacted = ? WHERE id = ?",
        )
        .run(FORGED_LABEL, `Credential "${FORGED_LABEL}" failed`, other.id);
      const forgedLine = (line: string) => line.startsWith("  status=healthy provider=claude");
      const statusA = captureConsole(() => commands().status(credential.id, false)).output.split("\n");
      expect(statusA.some((line) => line.trimStart().startsWith("warning="))).toBe(true);
      // Only the real status line starts with "  status=": the label adds none.
      expect(statusA.filter((line) => line.startsWith("  status=")).length).toBe(1);
      const statusB = captureConsole(() => commands().status(other.id, false)).output.split("\n");
      expect(statusB.some((line) => line.trimStart().startsWith("error="))).toBe(true);
      // Only the real status line starts with "  status=": the label adds none.
      expect(statusB.filter((line) => line.startsWith("  status=")).length).toBe(1);
      const list = captureConsole(() => commands().list(undefined, undefined, undefined, true, false, "10", "0"));
      expect(list.output.split("\n").filter(forgedLine)).toEqual([]);
      expect(list.output).toContain("warning=");
      expect(list.output).toContain("error=");
    } finally {
      if (previous === undefined) delete process.env[probeEnv];
      else process.env[probeEnv] = previous;
    }
    function commands() {
      return new RuntimeCredentialsCommands();
    }
  });

  it("previews selection with the upstream a real turn derives and the same secret checks", async () => {
    const { createRuntimeCredential } = await import("../../runtime/credential-store.js");
    // Built at runtime so no literal looks like a provider token.
    const secretEnv = "RAVI_SELECT_PREVIEW_SECRET";
    createRuntimeCredential({
      id: "rcred_select_pinned",
      label: "claude-opus-shared",
      runtimeProvider: "claude",
      upstreamProvider: "anthropic",
      modelAllowlist: ["opus"],
      bindings: [
        {
          sourceKind: "env",
          targetKind: "env",
          targetName: "ANTHROPIC_AUTH_PREVIEW",
          secretRef: `env:${secretEnv}`,
          sourceHint: secretEnv,
          sensitive: true,
          remoteForward: false,
        },
      ],
    });
    const commands = new RuntimeCredentialsCommands();
    const select = () =>
      captureConsole(() => commands.select("claude", undefined, "opus", "nba-pm", undefined, true)).result as {
        request: Record<string, unknown>;
        selected: { id: string } | null;
        rejected: Array<{ label: string; reason: string; detail?: string }>;
      };

    // No --upstream: before the fix this answered upstream_mismatch for a credential a real turn uses.
    process.env[secretEnv] = ["select", "preview", "fixture"].join("-");
    try {
      const ready = select();
      expect(ready.request).toMatchObject({ upstreamProvider: "anthropic", upstreamSource: "derived" });
      expect(ready.selected?.id).toBe("rcred_select_pinned");
      expect(ready.rejected).toEqual([]);
    } finally {
      delete process.env[secretEnv];
    }

    // The secret the start would need is missing: the preview says so instead of "selected".
    const missing = select();
    expect(missing.selected).toBeNull();
    expect(missing.rejected).toHaveLength(1);
    expect(missing.rejected[0]).toMatchObject({ label: "claude-opus-shared" });
    expect(missing.rejected[0]?.reason).toStartWith("missing_secret:");
    expect(missing.rejected[0]?.detail).toContain("is not set in the process that resolves the credential");
    // Run in this test (a CLI process, not `daemon run`), the preview says whose
    // environment it read: a secret only the daemon loads would be missing here.
    expect(missing).toMatchObject({ secretEnvironment: "cli" });
    expect(String((missing as unknown as Record<string, unknown>).secretEnvironmentNote)).toContain("not the daemon");
  });

  it("names the daemon as the secret environment only inside `daemon run`", async () => {
    const { runtimeCredentialSecretEnvironment } = await import("./runtime-credentials.js");
    expect(runtimeCredentialSecretEnvironment(["bun", "ravi", "daemon", "run"])).toEqual({
      secretEnvironment: "daemon",
      secretEnvironmentNote: null,
    });
    const cli = runtimeCredentialSecretEnvironment(["bun", "ravi", "runtime", "credentials", "select"]);
    expect(cli.secretEnvironment).toBe("cli");
    expect(cli.secretEnvironmentNote).toContain("~/.ravi/.env");
  });

  it("emits CREDENTIAL_NOT_FOUND envelope with suggestions on status --json (exit 1)", () => {
    const commands = new RuntimeCredentialsCommands();
    const credentialId = addCredential(commands);

    let thrown: unknown;
    const captured = captureConsole(() => {
      try {
        commands.status("rc_nope", true);
      } catch (error) {
        thrown = error;
      }
    });

    expect(thrown).toBeInstanceOf(ContractError);
    const contractError = thrown as InstanceType<typeof ContractError>;
    expect(contractError.exitCode).toBe(1);
    const envelope = contractError.envelope();
    expect(envelope.success).toBe(false);
    expect(envelope.op).toBe("runtime credentials status");
    expect(envelope.error.code).toBe("CREDENTIAL_NOT_FOUND");
    expect(envelope.error.suggestions).toEqual(expect.arrayContaining([expect.any(String)]));
    const candidatePool = [credentialId, "OpenAI primary"];
    for (const suggestion of envelope.error.suggestions as string[]) {
      expect(candidatePool).toContain(suggestion);
    }
    // Anti-leak: the envelope carries ids/labels only — never secret env names
    // or secret values.
    const serialized = JSON.stringify(envelope) + captured.output;
    expect(serialized).not.toContain("RAVI_TEST_OPENAI_KEY");
    expect(serialized).not.toContain("OPENAI_API_KEY");
  });

  it("prints every credential in text even when one carries a time a Date cannot hold", async () => {
    const commands = new RuntimeCredentialsCommands();
    addCredential(commands);
    const base = {
      provider: "codex",
      checkedAt: 0,
      account: null,
      plan: null,
      usageAllowed: true,
      limitReached: null,
      credits: null,
      error: null,
    };
    liveStatusOverride = [
      {
        ...base,
        credentialId: "rc_a",
        label: "first",
        windows: [{ name: "codex", usedPercent: 20, windowMinutes: 300, resetAt: 1e23 }],
      },
      {
        ...base,
        credentialId: "rc_b",
        label: "second",
        windows: [{ name: "codex", usedPercent: 30, windowMinutes: 300, resetAt: 1_800_000_000_000 }],
      },
      {
        ...base,
        credentialId: "rc_c",
        label: "third",
        windows: [
          { name: "codex", usedPercent: 40, windowMinutes: 300, resetAt: Date.parse("+010000-01-01T00:05:00.000Z") },
        ],
      },
    ] as never;
    try {
      const captured = await captureConsoleAsync(() => commands.usage(undefined, false));
      expect(captured.output).toContain("first");
      expect(captured.output).toContain("resets ?");
      expect(captured.output).toContain("second");
      expect(captured.output).toContain("+010000-01-01 00:05 UTC");
      expect(captured.output).toContain("30% used");
    } finally {
      liveStatusOverride = null;
    }
  });

  it("refuses an empty usage id instead of reading the whole pool", async () => {
    const commands = new RuntimeCredentialsCommands();
    addCredential(commands);
    for (const id of ["", "   "]) {
      liveReadCalls.length = 0;
      let thrown: unknown;
      await captureConsoleAsync(async () => {
        try {
          await commands.usage(id, true);
        } catch (error) {
          thrown = error;
        }
      });
      expect(thrown).toBeInstanceOf(ContractError);
      const envelope = (thrown as InstanceType<typeof ContractError>).envelope();
      expect(envelope.op).toBe("runtime credentials usage");
      expect(envelope.error.code).toBe("INVALID_ARGUMENT");
      expect(liveReadCalls).toHaveLength(0);
    }
  });

  it("maps store not-found errors on disable to CREDENTIAL_NOT_FOUND (exit 1)", () => {
    const commands = new RuntimeCredentialsCommands();
    addCredential(commands);

    let thrown: unknown;
    captureConsole(() => {
      try {
        commands.disable("rc_missing", true);
      } catch (error) {
        thrown = error;
      }
    });

    expect(thrown).toBeInstanceOf(ContractError);
    const contractError = thrown as InstanceType<typeof ContractError>;
    expect(contractError.exitCode).toBe(1);
    expect(contractError.envelope().op).toBe("runtime credentials disable");
    expect(contractError.envelope().error.code).toBe("CREDENTIAL_NOT_FOUND");
  });

  it("maps refresh of an unknown credential to CREDENTIAL_NOT_FOUND (exit 1)", async () => {
    const commands = new RuntimeCredentialsCommands();

    let thrown: unknown;
    await captureConsoleAsync(async () => {
      try {
        await commands.refresh("rc_missing", undefined, undefined, undefined, undefined, undefined, false, true);
      } catch (error) {
        thrown = error;
      }
    });

    expect(thrown).toBeInstanceOf(ContractError);
    const contractError = thrown as InstanceType<typeof ContractError>;
    expect(contractError.exitCode).toBe(1);
    expect(contractError.envelope().op).toBe("runtime credentials refresh");
    expect(contractError.envelope().error.code).toBe("CREDENTIAL_NOT_FOUND");
  });

  it("supports --fields compact mode on runtime credentials list", () => {
    const commands = new RuntimeCredentialsCommands();
    const credentialId = addCredential(commands);

    const listed = captureConsole(() =>
      commands.list(undefined, undefined, undefined, true, true, undefined, undefined, "id,label"),
    );
    const payload = JSON.parse(listed.output) as { credentials: Array<Record<string, unknown>> };
    expect(payload.credentials.length).toBe(1);
    expect(Object.keys(payload.credentials[0]).sort()).toEqual(["id", "label"]);
    expect(payload.credentials[0].id).toBe(credentialId);
  });
});
