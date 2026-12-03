import { afterAll, afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import {
  getOrCreateSession,
  resolveSession,
  updateSessionEffortOverride,
  updateSessionModelOverride,
  updateSessionRuntimeProviderOverride,
} from "../../router/sessions.js";
import { createClaudeRuntimeProvider } from "../../runtime/claude-provider.js";
import { createRuntimeCredential } from "../../runtime/credential-store.js";
import { registerRuntimeProvider } from "../../runtime/provider-registry.js";
import type { RuntimeEvent, SessionRuntimeProvider } from "../../runtime/types.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../../test/ravi-state.js";

const actualScopeModule = await import("../../permissions/scope.js");
mock.module("../../permissions/scope.js", () => ({
  ...actualScopeModule,
  getScopeContext: () => undefined,
  isScopeEnforced: () => false,
  canAccessSession: () => true,
  canAccessResource: () => true,
  canModifySession: () => true,
  filterAccessibleSessions: <T>(_: unknown, sessions: T[]) => sessions,
}));

const { SessionCommands, runtimeProbeFailureNextStep } = await import("./sessions.js");

const SESSION_KEY = "agent:main:update-probe-credential";
const SESSION_NAME = "update-probe-credential";
// Built at runtime so no literal looks like a provider token.
const SECRET_ENV = "RAVI_UPDATE_PROBE_SECRET";

let stateDir: string | null = null;

/** Reaching this provider means the credential step passed; its turn fails so the update rolls back. */
function failingTurnProvider(): SessionRuntimeProvider {
  return {
    id: "claude",
    getCapabilities: () => {
      throw new Error("not used by the probe");
    },
    startSession: () => ({
      provider: "claude",
      events: (async function* () {
        yield { type: "turn.failed", error: "model not found: sonnet-9" } as unknown as RuntimeEvent;
      })(),
      interrupt: async () => {},
    }),
  };
}

/** One Claude credential pinned to its upstream and to model "sonnet", like the NBA pool of 02/12. */
function pinnedCredential(agentAllowlist?: string[]): void {
  createRuntimeCredential({
    id: "rcred_update_probe",
    label: "claude-pinned",
    runtimeProvider: "claude",
    upstreamProvider: "anthropic",
    modelAllowlist: ["sonnet"],
    ...(agentAllowlist ? { agentAllowlist } : {}),
    bindings: [
      {
        sourceKind: "env",
        targetKind: "env",
        targetName: "ANTHROPIC_AUTH_UPDATE_PROBE",
        secretRef: `env:${SECRET_ENV}`,
        sourceHint: SECRET_ENV,
        sensitive: true,
        remoteForward: false,
      },
    ],
  });
}

// State migration runs on first use; a loaded machine needs more than the default 5 s.
beforeEach(async () => {
  stateDir = await createIsolatedRaviState("ravi-sessions-update-probe-credential-");
  registerRuntimeProvider("claude", failingTurnProvider);
  process.env[SECRET_ENV] = ["update", "probe", "fixture"].join("-");
  getOrCreateSession(SESSION_KEY, "main", "/tmp/main", { name: SESSION_NAME });
  updateSessionRuntimeProviderOverride(SESSION_KEY, "claude");
  updateSessionModelOverride(SESSION_KEY, "haiku");
  updateSessionEffortOverride(SESSION_KEY, "high");
}, 30_000);

afterEach(async () => {
  delete process.env[SECRET_ENV];
  registerRuntimeProvider("claude", createClaudeRuntimeProvider);
  await cleanupIsolatedRaviState(stateDir);
  stateDir = null;
});

afterAll(() => mock.restore());

/** Run `sessions update --json --model sonnet --effort low` and return the failure envelope. */
async function runFailingUpdate(): Promise<Record<string, unknown> & { runtimeProbe?: Record<string, unknown> }> {
  const lines: string[] = [];
  const originalLog = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map((arg) => String(arg)).join(" "));
  };
  try {
    await new SessionCommands().update(SESSION_NAME, undefined, "sonnet", "low", undefined, undefined, undefined, true);
  } catch {
    // The failure envelope is printed before the ContractError is thrown.
  } finally {
    console.log = originalLog;
  }
  const stdout = lines.join("\n");
  const start = Math.max(stdout.lastIndexOf('{\n  "success"'), stdout.lastIndexOf('{"success"'));
  expect(start).toBeGreaterThanOrEqual(0);
  const envelope = JSON.parse(stdout.slice(start)) as { success: boolean; error: Record<string, unknown> };
  expect(envelope.success).toBe(false);
  expect(envelope.error.code).toBe("RUNTIME_PROBE_FAILED");
  return envelope.error as never;
}

describe("sessions update probe failure names where it stopped and why", () => {
  it("selects a credential pinned to the upstream a real turn derives, so the probe reaches the turn", async () => {
    pinnedCredential();

    const error = await runFailingUpdate();

    // The credential step passed although the update never named an upstream:
    // the NBA failure of 02/12 stopped here with upstream_mismatch.
    expect(error.runtimeProbe).toMatchObject({ phase: "turn", upstreamProvider: "anthropic", rejectedCredentials: [] });
    expect(String(error.message)).toContain("while running the test turn");
  });

  it("reports the credential phase, each refusal and the preview command when the pool serves nobody", async () => {
    pinnedCredential(["other-agent"]);

    const error = await runFailingUpdate();

    expect(error.runtimeProbe).toEqual({
      phase: "credential",
      provider: "claude",
      model: "sonnet",
      upstreamProvider: "anthropic",
      rejectedCredentials: [
        {
          label: "claude-pinned",
          reason: "agent_not_allowed",
          detail: 'credential only serves agent "other-agent"; the request came from agent "main"',
        },
      ],
    });
    const message = String(error.message);
    expect(message).toContain("while choosing a managed credential");
    expect(message).toContain("claude-pinned refused (agent_not_allowed)");
    expect(message).not.toContain("[redacted");
    expect(String(error.suggestedAction)).toContain(
      "ravi runtime credentials select --provider claude --model sonnet --upstream anthropic --agent main --json",
    );
    expect(resolveSession(SESSION_KEY)).toMatchObject({ modelOverride: "haiku", effortOverride: "high" });
  });
});

describe("probe failure next step builds a command only from ids the envelope accepts", () => {
  const probe = { phase: "credential" as const, provider: "claude", upstreamProvider: "anthropic", timedOut: false };

  it("builds the preview command when every id is in format", () => {
    expect(runtimeProbeFailureNextStep({ ...probe, model: "sonnet" }, "main")).toContain(
      "ravi runtime credentials select --provider claude --model sonnet --upstream anthropic --agent main --json",
    );
  });

  it.each([
    ["a model with brackets", { model: "claude-opus-4-5[1m]" }, "main"],
    ["an agent id with a glob", { model: "sonnet" }, "legacy*agent"],
    ["an upstream with a space", { model: "sonnet", upstreamProvider: "anthropic cloud" }, "main"],
  ])("gives the step in words, without a command, for %s", (_case, override, agentId) => {
    const step = runtimeProbeFailureNextStep({ ...probe, ...override }, agentId);
    expect(step).not.toContain("--provider");
    expect(step).not.toContain("[1m]");
    expect(step).not.toContain("legacy*agent");
    expect(step).toContain("no command is built");
  });
});
