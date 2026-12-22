import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { redactDiagnosticText } from "../utils/error-diagnostic.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { formatRuntimeCredentialResolutionFailure } from "./credential-profile-env.js";
import { createRuntimeCredential } from "./credential-store.js";
import { previewRuntimeCredentialResolution, resolveRuntimeCredentialAttemptBinding } from "./credential-resolver.js";
import { probeRuntimeTurn } from "./runtime-probe.js";
import type { RuntimeEvent, SessionRuntimeProvider } from "./types.js";

// Secret values are built at runtime so no literal looks like a provider token.
const SECRET_ENV = "RAVI_PARITY_CLAUDE_SECRET";
const secretValue = ["parity", "fixture", "value"].join("-");

let stateDir: string | null = null;

/** The NBA pool of 02/12: one Claude credential pinned to its upstream and to model "opus". */
function createPinnedOpusCredential(overrides: { agentAllowlist?: string[]; secretEnv?: string } = {}) {
  createRuntimeCredential({
    id: "rcred_opus_shared",
    label: "claude-opus-shared",
    runtimeProvider: "claude",
    upstreamProvider: "anthropic",
    modelAllowlist: ["opus"],
    ...(overrides.agentAllowlist ? { agentAllowlist: overrides.agentAllowlist } : {}),
    bindings: [
      {
        sourceKind: "env",
        targetKind: "env",
        targetName: "ANTHROPIC_AUTH_PARITY",
        secretRef: `env:${overrides.secretEnv ?? SECRET_ENV}`,
        sourceHint: overrides.secretEnv ?? SECRET_ENV,
        sensitive: true,
        remoteForward: false,
      },
    ],
  });
}

function okProvider(): SessionRuntimeProvider {
  return {
    id: "claude",
    getCapabilities: () => {
      throw new Error("not used by the probe");
    },
    startSession: () => ({
      provider: "claude",
      events: (async function* () {
        yield { type: "turn.complete" } as unknown as RuntimeEvent;
      })(),
      interrupt: async () => {},
    }),
  };
}

describe("runtime credential: probe and preview ask the pool the same question", () => {
  // State migration runs on first use; a loaded machine needs more than the default 5 s.
  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-credential-probe-parity-");
  }, 30_000);

  afterEach(async () => {
    await cleanupIsolatedRaviState(stateDir);
    stateDir = null;
  });

  it("resolves an upstream-pinned credential for a request that names no upstream (NBA, 02/12)", async () => {
    createPinnedOpusCredential();
    const env = { [SECRET_ENV]: secretValue };

    // The probe and older callers sent no upstream; a real turn derives "anthropic".
    const resolution = await resolveRuntimeCredentialAttemptBinding({
      runtimeProvider: "claude",
      model: "opus",
      agentId: "nba-pm",
      env,
      refreshPool: false,
    });

    expect(resolution.selected?.id).toBe("rcred_opus_shared");
    expect(resolution.rejected).toEqual([]);
  });

  it("probes an upstream-pinned credential through the real resolver and reaches the turn", async () => {
    createPinnedOpusCredential();
    const seen: Array<string | undefined> = [];

    const result = await probeRuntimeTurn({
      provider: "claude",
      model: "opus",
      agentId: "nba-pm",
      env: { [SECRET_ENV]: secretValue },
      createProvider: () => okProvider(),
      resolveCredential: async (options) => {
        seen.push(options.upstreamProvider);
        return resolveRuntimeCredentialAttemptBinding({ ...options, refreshPool: false });
      },
    });

    expect(seen).toEqual(["anthropic"]);
    expect(result).toMatchObject({ ok: true, upstreamProvider: "anthropic", credentialLabel: "claude-opus-shared" });
  });

  it("reports the credential phase and every refusal with its cause when nothing in the pool serves the request", async () => {
    createPinnedOpusCredential({ agentAllowlist: ["nba-admin"] });

    const result = await probeRuntimeTurn({
      provider: "claude",
      model: "opus",
      agentId: "nba-pm",
      env: { [SECRET_ENV]: secretValue },
      createProvider: () => okProvider(),
      resolveCredential: (options) => resolveRuntimeCredentialAttemptBinding({ ...options, refreshPool: false }),
    });

    expect(result.ok).toBe(false);
    expect(result.phase).toBe("credential");
    expect(result.rejectedCredentials).toEqual([
      {
        label: "claude-opus-shared",
        reason: "agent_not_allowed",
        detail: 'credential only serves agent "nba-admin"; the request came from agent "nba-pm"',
      },
    ]);
    // The text survives the redactor every CLI and gateway envelope applies.
    const egress = redactDiagnosticText(String(result.error));
    expect(egress).not.toContain("[redacted");
    expect(egress).toContain("claude-opus-shared refused (agent_not_allowed)");
    expect(egress).toContain('only serves agent "nba-admin"');
    expect(egress).toContain("(upstream anthropic, agent nba-pm)");
  });

  it("names a missing secret as the cause without the redactor swallowing it", async () => {
    createPinnedOpusCredential({ secretEnv: "RAVI_PARITY_ABSENT_SECRET" });

    const result = await probeRuntimeTurn({
      provider: "claude",
      model: "opus",
      agentId: "nba-pm",
      env: {},
      createProvider: () => okProvider(),
      resolveCredential: (options) => resolveRuntimeCredentialAttemptBinding({ ...options, refreshPool: false }),
    });

    expect(result.phase).toBe("credential");
    expect(result.rejectedCredentials?.[0]).toMatchObject({ label: "claude-opus-shared" });
    expect(result.rejectedCredentials?.[0]?.reason).toStartWith("missing_secret:");
    const egress = redactDiagnosticText(String(result.error));
    expect(egress).not.toContain("[redacted");
    expect(egress).toContain("environment variable RAVI_PARITY_*");
  });

  it("keeps preview and resolution in agreement for every request shape", async () => {
    createPinnedOpusCredential({ agentAllowlist: ["nba-pm", "nba-admin"] });
    createRuntimeCredential({
      id: "rcred_absent_secret",
      label: "claude-absent-secret",
      runtimeProvider: "claude",
      upstreamProvider: "anthropic",
      priority: 10,
      bindings: [
        {
          sourceKind: "env",
          targetKind: "env",
          targetName: "ANTHROPIC_AUTH_PARITY",
          secretRef: "env:RAVI_PARITY_NEVER_SET",
          sourceHint: "RAVI_PARITY_NEVER_SET",
          sensitive: true,
          remoteForward: false,
        },
      ],
    });
    const env = { [SECRET_ENV]: secretValue };
    const requests = [
      { model: "opus", agentId: "nba-pm" },
      { model: "opus", agentId: "nba-pm", upstreamProvider: "anthropic" },
      { model: "opus", agentId: "nba-pm", upstreamProvider: "openrouter" },
      { model: "sonnet", agentId: "nba-pm" },
      { model: "opus", agentId: "someone-else" },
      { model: "anthropic/opus", agentId: "nba-admin" },
    ];

    for (const request of requests) {
      const preview = previewRuntimeCredentialResolution({ runtimeProvider: "claude", ...request, env });
      const resolved = await resolveRuntimeCredentialAttemptBinding({
        runtimeProvider: "claude",
        ...request,
        env,
        refreshPool: false,
      });
      const label = JSON.stringify(request);
      expect(`${label} -> ${preview.selected?.id ?? null}`).toBe(`${label} -> ${resolved.selected?.id ?? null}`);
      const reasons = (items: Array<{ label: string; reason: string }>) =>
        items.map((item) => `${item.label}:${item.reason}`).sort();
      expect(reasons(preview.rejected)).toEqual(reasons(resolved.rejected));
    }
  });

  it("formats refusals so the diagnostic redactor keeps them, and the old wording survives too", () => {
    const rejected = [
      {
        label: "claude-opus-shared",
        reason: "upstream_mismatch",
        detail: 'credential is pinned to upstream "anthropic"; the request asked for upstream none',
      },
      { label: "nba-michael-test", reason: "status:exhausted", detail: "credential health is exhausted" },
    ];
    const text = formatRuntimeCredentialResolutionFailure("claude", "opus", rejected, {
      upstreamProvider: "anthropic",
      agentId: "nba-pm",
    });
    const egress = redactDiagnosticText(text);

    expect(egress).toBe(text);
    expect(egress).toContain("Pool refused 2 entries");
    expect(egress).toContain("nba-michael-test refused (status exhausted) because the credential health is exhausted");
    // The wording that reached the NBA customer as "Rejected credentials: [redacted:credentials]":
    // a refusal list under a credential label is entry ids and reason codes, not a secret.
    const legacy = "Rejected credentials: claude-opus-shared: upstream_mismatch; nba-michael-test: status:exhausted.";
    expect(redactDiagnosticText(legacy)).toBe(legacy);
  });
});
