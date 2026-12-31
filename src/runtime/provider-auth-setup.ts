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
import { runtimeSecretConnection, runtimeSecretConnectionFromRef, writeRuntimeSecret } from "./runtime-secret-store.js";

export type ProviderAuthAgentResult = {
  id: string;
  provider: string;
  changed: boolean;
};

type SerializedRuntimeCredential = ReturnType<typeof serializeRuntimeCredential>;

export type ClaudeConfigureResult = {
  /** The env-file write, for an OAuth token; null for an API key, which never touches the env file. */
  env: RaviEnvMutation | null;
  /** Where the secret went: the Ravi env file, or Ravi's runtime secret store. */
  secretStore: "env" | "ravi-secret";
  /** Whether the daemon must reload before a new session sees the secret. Always false for the secret store. */
  daemonReloadRequired: boolean;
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
 * Stores a Claude secret and attaches it to the runtime credential pool, told apart by shape
 * (`classifyAnthropicSecretShape`):
 *
 * - an OAuth token (`sk-ant-oat…`), or a value with neither shape, keeps the path it always had:
 *   `CLAUDE_CODE_OAUTH_TOKEN` in the Ravi env file, a `claude-oauth` credential bound to that variable;
 * - any other `sk-ant-` key is an Anthropic API key and goes only to Ravi's own runtime secret store
 *   (`runtime-secret-store.ts`), with an `api-key` credential bound to `ravi-secret:<connection>` that the
 *   resolver reads on every session start. Neither the env file nor the daemon's environment gets it, so the
 *   next session uses the key with no daemon restart, from the gateway or the operator's CLI alike.
 *
 * A session already started keeps the credential it resolved (reset it to switch).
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
  // Refuse a bad label (checked raw, before trim or the default) before the token is written anywhere:
  // a refusal leaves nothing behind.
  if (input.label !== undefined) assertRuntimeCredentialLabelPrintable(input.label);
  const apiKey = classifyAnthropicSecretShape(token) === "api-key";
  const label = input.label?.trim() || (apiKey ? "claude-api-key" : "claude-oauth");
  const agentIds = normalizeAgentIds(input.agents);

  let env: RaviEnvMutation | null = null;
  let binding: RuntimeCredentialInput["bindings"][number];
  if (apiKey) {
    // A credential found again (same label, possibly renamed since it was created) keeps the reference it
    // already reads: the new key overwrites that one, so a rotation never leaves the credential on the old value.
    const existing = listRuntimeCredentials({
      runtimeProvider: "claude",
      label,
      authMethod: "api-key",
      sourceKind: "ravi-secret",
      includeDisabled: true,
      limit: 1,
    }).items[0];
    const existingConnection = existing?.bindings
      .map((item) => (item.sourceKind === "ravi-secret" ? runtimeSecretConnectionFromRef(item.secretRef) : null))
      .find((connection): connection is string => connection !== null);
    const secretRef = writeRuntimeSecret(existingConnection ?? runtimeSecretConnection("claude", label), token);
    binding = {
      sourceKind: "ravi-secret",
      targetKind: "env",
      targetName: "ANTHROPIC_API_KEY",
      secretRef,
      sourceHint: "ravi runtime secret store",
      sensitive: true,
      remoteForward: false,
    };
  } else {
    env = setRaviEnvKey("CLAUDE_CODE_OAUTH_TOKEN", token, input.env ?? process.env);
    binding = {
      sourceKind: "env",
      targetKind: "env",
      targetName: "CLAUDE_CODE_OAUTH_TOKEN",
      secretRef: "env:CLAUDE_CODE_OAUTH_TOKEN",
      sourceHint: "CLAUDE_CODE_OAUTH_TOKEN",
      sensitive: true,
      remoteForward: false,
    };
  }
  const credential = upsertRuntimeCredential({
    label,
    runtimeProvider: "claude",
    upstreamProvider: "anthropic",
    authMethod: apiKey ? "api-key" : "claude-oauth",
    sourceKind: binding.sourceKind,
    agentAllowlist: agentIds,
    bindings: [binding],
  });
  return {
    env,
    secretStore: apiKey ? "ravi-secret" : "env",
    daemonReloadRequired: env?.daemonReloadRequired ?? false,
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
