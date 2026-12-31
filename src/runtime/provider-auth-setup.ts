/**
 * Orchestrates Hub-facing provider auth: write allowlisted env, then attach
 * a runtime credential pool entry (and optionally `agents.set provider`).
 */

import { getAgent, updateAgent } from "../router/config.js";
import {
  assertRuntimeCredentialLabelPrintable,
  createRuntimeCredential,
  listRuntimeCredentials,
  serializeRuntimeCredential,
} from "./credential-store.js";
import { classifyAnthropicSecretShape } from "./credential-secret-shape.js";
import type { RuntimeCredentialInput, RuntimeCredentialRecord } from "./credential-types.js";
import {
  type DeviceLoginDeps,
  type DeviceLoginProvider,
  type DeviceLoginSession,
  publicDeviceLogin,
  requireAuthorizedLogin,
} from "./provider-device-login.js";
import { setRaviEnvKey, type RaviEnvMutation } from "./ravi-env-file.js";

export type ProviderAuthAgentResult = {
  id: string;
  provider: string;
  changed: boolean;
};

type SerializedRuntimeCredential = ReturnType<typeof serializeRuntimeCredential>;

export type ClaudeConfigureResult = {
  env: RaviEnvMutation;
  credential: SerializedRuntimeCredential;
  credentialCreated: boolean;
  agents: ProviderAuthAgentResult[];
};

export type ProviderLoginCompleteResult = {
  login: DeviceLoginSession;
  credential: SerializedRuntimeCredential;
  credentialCreated: boolean;
  agents: ProviderAuthAgentResult[];
};

/**
 * The two Claude secrets this command accepts, told apart by shape (`classifyAnthropicSecretShape`): an OAuth token
 * (`sk-ant-oat…`) goes to `CLAUDE_CODE_OAUTH_TOKEN` as a `claude-oauth` credential; any other `sk-ant-` key is an
 * Anthropic API key and goes to `ANTHROPIC_API_KEY` as an `api-key` credential. A value with neither shape keeps the
 * OAuth path it always had.
 */
const CLAUDE_AUTH_TARGETS = {
  oauth: { envKey: "CLAUDE_CODE_OAUTH_TOKEN", authMethod: "claude-oauth", defaultLabel: "claude-oauth" },
  "api-key": { envKey: "ANTHROPIC_API_KEY", authMethod: "api-key", defaultLabel: "claude-api-key" },
} as const;

/**
 * Stores a Claude secret and attaches it to the runtime credential pool. Run through the gateway, the command runs
 * inside the daemon (`cli/host-cli-gateway.ts`), and the env write also sets the daemon's own `process.env`
 * (`ravi-env-file.ts`): the next session start resolves the credential from it, with no daemon restart. A session
 * already started keeps the credential it resolved (reset it to switch).
 */
export function configureClaudeAuth(input: {
  token: string;
  agents?: string[];
  setProvider?: boolean;
  label?: string;
  env?: NodeJS.ProcessEnv;
}): ClaudeConfigureResult {
  const token = input.token.trim();
  if (!token) throw new Error("Claude token or API key must not be empty.");
  // Refuse a bad label (checked raw, before trim or the default) before the token is written to the
  // env file: a refusal leaves nothing behind.
  if (input.label !== undefined) assertRuntimeCredentialLabelPrintable(input.label);
  const target = CLAUDE_AUTH_TARGETS[classifyAnthropicSecretShape(token) === "api-key" ? "api-key" : "oauth"];
  const label = input.label?.trim() || target.defaultLabel;
  const env = setRaviEnvKey(target.envKey, token, input.env ?? process.env);
  const agentIds = normalizeAgentIds(input.agents);
  const credential = upsertRuntimeCredential({
    label,
    runtimeProvider: "claude",
    upstreamProvider: "anthropic",
    authMethod: target.authMethod,
    sourceKind: "env",
    agentAllowlist: agentIds,
    bindings: [
      {
        sourceKind: "env",
        targetKind: "env",
        targetName: target.envKey,
        secretRef: `env:${target.envKey}`,
        sourceHint: target.envKey,
        sensitive: true,
        remoteForward: false,
      },
    ],
  });
  return {
    env,
    credential: serializeRuntimeCredential(credential.record, { includeBindings: true }),
    credentialCreated: credential.created,
    agents: maybeSetAgentProviders("claude", agentIds, input.setProvider === true),
  };
}

export function completeProviderLogin(
  provider: DeviceLoginProvider,
  loginId: string,
  input: {
    agents?: string[];
    setProvider?: boolean;
    label?: string;
  } = {},
  deps: DeviceLoginDeps = {},
): ProviderLoginCompleteResult {
  // Refuse a bad label before the login is read or completed: a refusal leaves the login usable.
  if (input.label !== undefined) assertRuntimeCredentialLabelPrintable(input.label);
  const login = requireAuthorizedLogin(loginId, deps);
  if (login.provider !== provider) {
    throw new Error(`Login ${loginId} belongs to ${login.provider}, not ${provider}.`);
  }
  const agentIds = normalizeAgentIds(input.agents);
  const credential =
    provider === "codex"
      ? upsertRuntimeCredential({
          label: input.label?.trim() || "codex-home",
          runtimeProvider: "codex",
          authMethod: "codex-profile",
          sourceKind: "provider-profile",
          authProfileRef: login.home,
          agentAllowlist: agentIds,
          notes: "provider-native profile imported after device login",
          bindings: [
            {
              sourceKind: "provider-profile",
              targetKind: "auth-profile",
              targetName: "profile",
              secretRef: `file:${login.home}`,
              sourceHint: login.home,
              sensitive: true,
              remoteForward: false,
            },
          ],
        })
      : upsertRuntimeCredential({
          label: input.label?.trim() || "grok-auth-profile",
          runtimeProvider: "grok",
          authMethod: "provider-profile",
          sourceKind: "provider-profile",
          authProfileRef: login.home,
          agentAllowlist: agentIds,
          notes: "provider-native profile imported after device login",
          bindings: [
            {
              sourceKind: "provider-profile",
              targetKind: "auth-profile",
              targetName: "profile",
              secretRef: `file:${login.home}`,
              sourceHint: login.home,
              sensitive: true,
              remoteForward: false,
            },
          ],
        });
  return {
    login: publicDeviceLogin(login),
    credential: serializeRuntimeCredential(credential.record, { includeBindings: true }),
    credentialCreated: credential.created,
    agents: maybeSetAgentProviders(provider, agentIds, input.setProvider === true),
  };
}

/** Finds a credential by label + auth method + profile/source, else creates it. Exported for tests. */
export function upsertRuntimeCredential(input: RuntimeCredentialInput): {
  record: RuntimeCredentialRecord;
  created: boolean;
} {
  // The whole key (provider + label + auth method + profile or source) is applied in SQL before the
  // page limit, so a credential is found however many homonyms or higher-priority entries precede it.
  const existing = listRuntimeCredentials({
    runtimeProvider: input.runtimeProvider,
    label: input.label,
    // An absent component is NULL, never a wildcard: a request without a method or source must not reuse a
    // credential that has one.
    authMethod: input.authMethod ?? null,
    ...(input.authProfileRef ? { authProfileRef: input.authProfileRef } : { sourceKind: input.sourceKind ?? null }),
    includeDisabled: true,
    limit: 1,
  }).items[0];
  if (existing) return { record: existing, created: false };
  return { record: createRuntimeCredential(input), created: true };
}

function maybeSetAgentProviders(provider: string, agentIds: string[], enabled: boolean): ProviderAuthAgentResult[] {
  if (!enabled) return [];
  return agentIds.map((id) => {
    const agent = getAgent(id);
    if (!agent) {
      throw new Error(`Agent not found: ${id}`);
    }
    const changed = agent.provider !== provider;
    if (changed) updateAgent(id, { provider });
    return { id, provider, changed };
  });
}

function normalizeAgentIds(agents: string[] | undefined): string[] {
  const ids = (agents ?? ["main"]).map((id) => id.trim()).filter(Boolean);
  return ids.length > 0 ? [...new Set(ids)] : ["main"];
}
