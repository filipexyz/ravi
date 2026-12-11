import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { Database } from "bun:sqlite";
import { generateKeyPairSync, sign } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import * as approvalService from "../approval/service.js";
import { setApprovalGrantorRouterConfigForTest } from "../channels/slack/grantors.js";
import * as contacts from "../contacts.js";
import { resolveSlackCredentialConfigFromEnv } from "../channels/slack/credentials.js";
import { runWithContext } from "../cli/context.js";
import {
  canonicalize,
  EXTERNAL_AUTHORITY_ASSERTION_SETTING,
  EXTERNAL_AUTHORITY_PUBKEY_SETTING,
  resetExternalAuthorityCacheForTests,
  type ExternalScope,
} from "../permissions/external-authority-provider.js";
import { PERMISSION_PROVIDER_IDS_SETTING } from "../permissions/provider-registry.js";
import {
  dbCreateAgent,
  dbDeleteAgent,
  dbDeleteContext,
  dbSetSetting,
  dbUpdateAgent,
  dbUpdateContextCapabilities,
  type ContextCapability,
  type ContextRecord,
} from "../router/router-db.js";
import { createRuntimeContext, revokeRuntimeContext } from "../runtime/context-registry.js";
import { writeCredentialsFile } from "../runtime/credentials-store.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import * as backends from "./backends.js";
import { execCredentialBroker, explainCredentialPolicy, resolveCredentialSecret } from "./broker.js";
import {
  closeCredentialsDb,
  getCredentialsDbPath,
  setCredentialConnectionStatus,
  upsertCredentialConnection,
} from "./store.js";

const agentId = "broker-test-agent";
const fakeSecret = JSON.stringify({ appToken: "xapp-fixture-only", botToken: "xoxb-fixture-only" });
// The approval card is exercised on a provider that still asks for approval;
// Slack never asks (owner decision, 01/12/2026), so its own fixture lives apart.
const provider = "fixtureapi";
const useCapability = { permission: "use", objectType: "credential", objectId: `${provider}:fixture` };
const readCapability = { permission: "execute", objectType: provider, objectId: "auth.check" };
const writeCapability = { permission: "execute", objectType: provider, objectId: "chat.postMessage" };
const slackUseCapability = { permission: "use", objectType: "credential", objectId: "slack:fixture" };
const slackReadCapability = { permission: "execute", objectType: "slack", objectId: "auth.check" };
const bootstrapAuthority = { kind: "internal-service", service: "slack-channel-runtime" } as const;
const { privateKey, publicKey } = generateKeyPairSync("ed25519");
let stateDir: string;
let readSecret: ReturnType<typeof spyOn<typeof backends, "readSecret">>;
const envKeys = [
  "RAVI_CONTEXT_KEY",
  "RAVI_AGENT_ID",
  "RAVI_SESSION_KEY",
  "RAVI_SESSION_NAME",
  "RAVI_CREDENTIALS_PATH",
] as const;
let savedEnv: Partial<Record<(typeof envKeys)[number], string>>;

beforeEach(async () => {
  savedEnv = {};
  for (const key of envKeys) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  stateDir = await createIsolatedRaviState("ravi-broker-authorization-");
  process.env.RAVI_CREDENTIALS_PATH = join(stateDir, "default-credentials.json");
  dbCreateAgent({ id: agentId, cwd: stateDir });
  setLiveCapabilities([useCapability, readCapability, writeCapability]);
  for (const name of [provider, "slack"]) {
    upsertCredentialConnection({
      provider: name,
      connection: "fixture",
      backend: "vault",
      secretRef: "vault:secret/test-only#token",
      status: "active",
    });
  }
  readSecret = spyOn(backends, "readSecret").mockResolvedValue(fakeSecret);
  resetExternalAuthorityCacheForTests();
});

afterEach(async () => {
  approvalService.setApprovalServiceDependenciesForTest();
  setApprovalGrantorRouterConfigForTest();
  mock.restore();
  resetExternalAuthorityCacheForTests();
  closeCredentialsDb();
  await cleanupIsolatedRaviState(stateDir);
  for (const key of envKeys) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

function setLiveCapabilities(capabilities: ContextCapability[]) {
  dbUpdateAgent(agentId, { defaults: { runtimePermissions: { profile: "explicit-only", capabilities } } });
}

function caller(capabilities = [useCapability, readCapability, writeCapability], extra: Partial<ContextRecord> = {}) {
  return createRuntimeContext({ kind: "turn-runtime", agentId, capabilities, ...extra });
}

function asCaller<T>(context: ContextRecord, fn: () => T): T {
  return runWithContext({ context, contextId: context.contextId, agentId, transport: "tool" }, fn);
}

function resolve(action = "auth.check") {
  return resolveCredentialSecret({ provider, connection: "fixture", action });
}

function resolveSlack(action: string) {
  return resolveCredentialSecret({ provider: "slack", connection: "fixture", action });
}

function audits(): Array<Record<string, unknown>> {
  const db = new Database(getCredentialsDbPath(), { readonly: true });
  try {
    return db.query("SELECT * FROM credential_audit_events ORDER BY rowid").all() as Array<Record<string, unknown>>;
  } finally {
    db.close();
  }
}

function externalAuthority(scope: ExternalScope[]) {
  const assertionPath = join(stateDir, "authority.json");
  const payload = { iss: "fixture", sub: `agent:${agentId}`, exp: Math.floor(Date.now() / 1000) + 120, scope };
  writeFileSync(
    assertionPath,
    JSON.stringify({
      ...payload,
      sig: sign(null, Buffer.from(canonicalize(payload)), privateKey).toString("base64"),
    }),
  );
  dbSetSetting(PERMISSION_PROVIDER_IDS_SETTING, "context-capabilities,external-authority");
  dbSetSetting(EXTERNAL_AUTHORITY_ASSERTION_SETTING, assertionPath);
  dbSetSetting(EXTERNAL_AUTHORITY_PUBKEY_SETTING, publicKey.export({ type: "spki", format: "pem" }).toString());
  resetExternalAuthorityCacheForTests();
}

async function denied(promise: Promise<unknown>, code: string) {
  await expect(promise).rejects.toMatchObject({ code });
  expect(readSecret).not.toHaveBeenCalled();
  expect(JSON.stringify(audits())).not.toContain("fixture-only");
}

describe("credential broker authorization boundary", () => {
  it("lets an authorized Slack adapter consume the configured connection and audits no secret", async () => {
    setLiveCapabilities([slackUseCapability, slackReadCapability]);
    const context = caller([slackUseCapability, slackReadCapability]);
    const config = await asCaller(context, () =>
      resolveSlackCredentialConfigFromEnv(
        {},
        {
          action: "auth.check",
          channel: {
            name: "test-slack",
            provider: "slack",
            enabled: true,
            credentialConnection: "fixture",
            createdAt: 0,
            updatedAt: 0,
          },
        },
      ),
    );
    expect(config).toMatchObject({ source: "broker", connection: "fixture", botToken: "xoxb-fixture-only" });
    expect(readSecret).toHaveBeenCalledTimes(1);
    expect(audits().at(-1)).toMatchObject({
      decision: "allow",
      result_status: "secret_resolved",
      actor_context_id: context.contextId,
      agent_id: agentId,
    });
    expect(JSON.stringify(audits())).not.toContain("fixture-only");
  });

  for (const [label, capabilities] of [
    ["credential use", [readCapability]],
    ["provider action", [useCapability]],
  ] as const) {
    it(`denies a missing ${label} capability before reading the secret`, async () => {
      await denied(
        asCaller(caller([...capabilities]), () => resolve()),
        "authorization_denied",
      );
      expect(audits().at(-1)).toMatchObject({
        decision: "deny",
        error_code: "authorization_denied",
        agent_id: agentId,
      });
    });
  }

  it("does not let a broad live executor ceiling widen a narrowed issued context", async () => {
    setLiveCapabilities([{ permission: "admin", objectType: "system", objectId: "*" }]);
    await denied(
      asCaller(caller([readCapability]), () => resolve()),
      "authorization_denied",
    );
  });

  it("rechecks the live executor ceiling after the turn was issued", async () => {
    const context = caller();
    setLiveCapabilities([readCapability]);
    await denied(
      asCaller(context, () => resolve()),
      "authorization_denied",
    );
  });

  it("uses current persisted capabilities instead of a cached snapshot", async () => {
    const context = caller();
    dbUpdateContextCapabilities(context.contextId, [readCapability]);
    await denied(
      asCaller(context, () => resolve()),
      "authorization_denied",
    );
  });

  for (const state of ["revoked", "expired", "deleted", "agent deleted", "forged key"] as const) {
    it(`rejects a ${state} caller before reading the secret`, async () => {
      let context = caller([], state === "expired" ? { expiresAt: Date.now() - 1 } : {});
      if (state === "revoked") revokeRuntimeContext(context.contextId);
      if (state === "deleted") dbDeleteContext(context.contextId);
      if (state === "agent deleted") dbDeleteAgent(agentId);
      if (state === "forged key") context = { ...context, contextKey: "rctx_forged_fixture" };
      await denied(
        asCaller(context, () => resolve()),
        "caller_invalid",
      );
    });
  }

  it("does not infer operator authority from missing context or default credentials", async () => {
    const context = caller();
    process.env.RAVI_CREDENTIALS_PATH = join(stateDir, "default-credentials.json");
    writeCredentialsFile({
      version: 1,
      default: context.contextKey,
      contexts: {
        [context.contextKey]: {
          context_id: context.contextId,
          agent_id: agentId,
          label: "fixture",
          kind: context.kind,
          issued_at: Date.now(),
          expires_at: null,
        },
      },
    });
    await denied(resolve(), "caller_invalid");
  });

  it("does not fall back from an invalid explicit key to default credentials or host authority", async () => {
    const context = caller();
    writeCredentialsFile({
      version: 1,
      default: context.contextKey,
      contexts: {
        [context.contextKey]: {
          context_id: context.contextId,
          agent_id: agentId,
          label: "fixture",
          kind: context.kind,
          issued_at: Date.now(),
          expires_at: null,
        },
      },
    });
    process.env.RAVI_CONTEXT_KEY = "rctx_invalid_fixture";
    await denied(
      resolveCredentialSecret({
        provider: "slack",
        connection: "fixture",
        action: "socket_mode.connect",
        authority: bootstrapAuthority,
      }),
      "caller_invalid",
    );
  });

  it("allows explicit host bootstrap without borrowing ambient agent authority", async () => {
    await resolveCredentialSecret({
      provider: "slack",
      connection: "fixture",
      action: "socket_mode.connect",
      authority: bootstrapAuthority,
    });
    expect(readSecret).toHaveBeenCalledTimes(1);
    expect(audits().at(-1)).toMatchObject({ decision: "allow", actor_context_id: "system:slack-channel-runtime" });
  });

  it("cannot use host bootstrap to bypass an active denied agent", async () => {
    await denied(
      asCaller(caller([]), () =>
        resolveCredentialSecret({
          provider: "slack",
          connection: "fixture",
          action: "socket_mode.connect",
          authority: bootstrapAuthority,
        }),
      ),
      "authorization_denied",
    );
  });

  it("does not allow bootstrap authority to execute other actions", async () => {
    await denied(
      resolveCredentialSecret({
        provider: "slack",
        connection: "fixture",
        action: "chat.postMessage",
        authority: bootstrapAuthority,
      }),
      "caller_invalid",
    );
  });

  it("lets the identity-link service show its private card and fall back to the DM, each on its own method", async () => {
    const identityLink = { kind: "internal-service", service: "identity-link" } as const;
    for (const action of ["chat.postEphemeral", "chat.postMessage", "users.info"]) {
      await resolveCredentialSecret({ provider: "slack", connection: "fixture", action, authority: identityLink });
      expect(audits().at(-1)).toMatchObject({ decision: "allow", action, actor_context_id: "system:identity-link" });
    }
    readSecret.mockClear();
    await denied(
      resolveCredentialSecret({
        provider: "slack",
        connection: "fixture",
        action: "chat.update",
        authority: identityLink,
      }),
      "caller_invalid",
    );
  });

  it("checks a real signed external provider denial even when the snapshot allows", async () => {
    externalAuthority([useCapability]);
    await denied(
      asCaller(caller(), () => resolve()),
      "authorization_denied",
    );
    expect(audits().at(-1)).toMatchObject({ decision: "deny" });
  });

  it("keeps external provider approval pending and never reads or grants locally", async () => {
    externalAuthority([useCapability, { ...readCapability, requiresApproval: true }]);
    const approval = spyOn(approvalService, "requestCascadingApproval");
    const pending = asCaller(caller(), () => resolve());
    await denied(pending, "approval_required");
    // The caller learns it waits on the external provider, not that a write was refused in the turn.
    const error = await pending.catch((caught: unknown) => caught);
    expect(error).toMatchObject({ approval: "pending_external" });
    expect(String((error as { detail?: string }).detail)).toContain("external permission provider");
    expect(approval).not.toHaveBeenCalled();
    expect(audits().at(-1)).toMatchObject({
      decision: "needs_approval",
      approval_required: 1,
      approval_status: "pending",
    });
  });

  it("allows a matching signed external provider decision", async () => {
    externalAuthority([useCapability, readCapability]);
    await asCaller(caller(), () => resolve());
    expect(readSecret).toHaveBeenCalledTimes(1);
  });

  it("resolves a valid explicit context key without a cached tool context", async () => {
    const context = caller();
    process.env.RAVI_CONTEXT_KEY = context.contextKey;
    await resolve();
    expect(readSecret).toHaveBeenCalledTimes(1);
    expect(audits().at(-1)).toMatchObject({ actor_context_id: context.contextId, agent_id: agentId });
  });

  it("keeps an executed broker CLI payload free of the consumed secret", async () => {
    const result = await asCaller(caller(), () =>
      execCredentialBroker({
        provider,
        connection: "fixture",
        action: "auth.check",
        dryRun: false,
      }),
    );
    expect(result).toMatchObject({ status: "executed", secretResolved: true });
    expect(JSON.stringify(result)).not.toContain("fixture-only");
    expect(readSecret).toHaveBeenCalledTimes(1);
  });

  it("never resolves a secret for dry-run", async () => {
    const result = await execCredentialBroker({
      provider: "slack",
      connection: "fixture",
      action: "chat.postMessage",
      dryRun: true,
    });
    expect(result).toMatchObject({ status: "planned", secretResolved: false });
    expect(readSecret).not.toHaveBeenCalled();
  });

  // 04/12/2026, the owner: "essas autorizações não podem mais chegar. ou passa, ou falha".
  it("fails a write that needs approval at once in an agent turn, and asks nobody", async () => {
    const approval = spyOn(approvalService, "requestCascadingApproval");
    const error = await asCaller(caller(), () => resolve("chat.postMessage")).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: "approval_required" });
    expect(String((error as { detail?: string }).detail)).toContain("Nobody is asked to approve it in the chat");
    expect(String((error as { detail?: string }).detail)).toContain("chat.postMessage");
    expect(approval).not.toHaveBeenCalled();
    expect(readSecret).not.toHaveBeenCalled();
    expect(audits().at(-1)).toMatchObject({
      decision: "needs_approval",
      approval_status: "refused_in_turn",
      result_status: "failed",
      error_code: "approval_required",
    });
  });

  // The other half of "passa ou falha": the same write runs from the operator's terminal (no agent context).
  it("runs the same write from the operator's terminal, outside an agent turn, and asks nobody", async () => {
    const approval = spyOn(approvalService, "requestCascadingApproval");
    const result = await resolveCredentialSecret({
      provider,
      connection: "fixture",
      action: "chat.postMessage",
      authority: { kind: "local-operator" },
    });
    expect(result.secret).toBe(fakeSecret);
    expect(result.policy.approval.required).toBe(true);
    expect(approval).not.toHaveBeenCalled();
    expect(readSecret).toHaveBeenCalledTimes(1);
    expect(audits().at(-1)).toMatchObject({
      decision: "allow",
      approval_status: "operator_control",
      result_status: "secret_resolved",
      actor_context_id: "operator:local",
    });
  });

  it("still reads, without asking anyone, on a provider that refuses writes from a turn", async () => {
    const approval = spyOn(approvalService, "requestCascadingApproval");
    await asCaller(caller(), () => resolve("auth.check"));
    expect(approval).not.toHaveBeenCalled();
    expect(readSecret).toHaveBeenCalledTimes(1);
  });

  it("revalidates a connection disabled while the host guard awaited membership", async () => {
    await expect(
      asCaller(caller(), () =>
        resolveCredentialSecret({
          provider,
          connection: "fixture",
          action: "auth.check",
          beforeResolve: async () => {
            setCredentialConnectionStatus(provider, "fixture", "disabled");
          },
        }),
      ),
    ).rejects.toMatchObject({ code: "connection_disabled" });
    expect(readSecret).not.toHaveBeenCalled();
  });

  it("does not retain backend secret material in thrown errors or audit", async () => {
    readSecret.mockRejectedValue(new Error(fakeSecret));
    const failure = (await asCaller(caller(), () => resolve()).catch((error: unknown) => error)) as Error;
    expect(failure.message).not.toContain("fixture-only");
    expect(failure.cause).toBeUndefined();
    expect(JSON.stringify(audits())).not.toContain("fixture-only");
  });
});

describe("Slack actions never ask for approval", () => {
  const slackActions = [
    "chat.postMessage",
    "chat.update",
    "chat.delete",
    "files.getUploadURLExternal",
    "conversations.create",
    "conversations.rename",
    "conversations.invite",
    "conversations.kick",
    "conversations.archive",
    "canvases.edit",
    "canvases.delete",
    "files.list",
    "slack.topology",
  ];
  const holdsAll = slackActions.map((objectId) => ({ permission: "execute", objectType: "slack", objectId }));
  const turns: Array<[string, Record<string, unknown>]> = [
    ["human", { actorResolution: "resolved", actorPrincipal: "contact:c-x", turnProvenance: { origin: "human" } }],
    [
      "daemon-restart resume",
      { actorPrincipal: "automation:daemon-restart", turnProvenance: { origin: "daemon-restart" } },
    ],
    ["cron", { turnProvenance: { origin: "cron" } }],
    ["agent relay", { turnProvenance: { origin: "agent" } }],
    ["without provenance", {}],
  ];

  for (const [label, metadata] of turns) {
    it(`runs every bot action without a card on a ${label} turn, and audits it as not requiring approval`, async () => {
      // The human author is an active contact; the other turns carry no person.
      spyOn(contacts, "getContactById").mockImplementation(
        (id: string) => (id === "c-x" ? { id, status: "allowed" } : null) as never,
      );
      const approval = spyOn(approvalService, "requestCascadingApproval");
      setLiveCapabilities([slackUseCapability, ...holdsAll]);
      const context = caller([slackUseCapability, ...holdsAll], { metadata });
      for (const action of slackActions) {
        await asCaller(context, () => resolveSlack(action));
      }
      expect(approval).not.toHaveBeenCalled();
      expect(readSecret).toHaveBeenCalledTimes(slackActions.length);
      const rows = audits().filter((row) => row.provider === "slack");
      expect(rows).toHaveLength(slackActions.length);
      for (const row of rows) {
        expect(row).toMatchObject({ decision: "allow", approval_required: 0, result_status: "secret_resolved" });
        expect(row.approval_status).toBeNull();
      }
    });
  }

  it("explains every Slack action as not requiring approval, and other providers as before", () => {
    for (const action of slackActions) {
      expect(explainCredentialPolicy({ provider: "slack", connection: "fixture", action }).approval).toEqual({
        required: false,
        reason: "provider_without_approval",
      });
    }
    expect(
      explainCredentialPolicy({ provider: "fixtureapi", connection: "fixture", action: "chat.update" }).approval,
    ).toEqual({
      required: true,
      reason: "write_or_destructive_provider_action",
    });
    expect(
      explainCredentialPolicy({ provider: "fixtureapi", connection: "fixture", action: "conversations.history" })
        .approval,
    ).toEqual({ required: false, reason: "read_only_provider_action" });
  });

  it("still requires the capabilities: no card, and no secret, without them", async () => {
    const approval = spyOn(approvalService, "requestCascadingApproval");
    await denied(
      asCaller(caller([slackUseCapability]), () => resolveSlack("chat.update")),
      "authorization_denied",
    );
    expect(approval).not.toHaveBeenCalled();
    expect(readSecret).not.toHaveBeenCalled();
  });
});
