/**
 * Orchestrates Hub-facing provider auth: write allowlisted env, then attach
 * a runtime credential pool entry (and optionally `agents.set provider`).
 */

import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { acquireKernelLock } from "../cloud-auth/store-lock.js";
import { getAgent, updateAgent } from "../router/config.js";
import { getRaviStateDir } from "../utils/paths.js";
import {
  applyRuntimeCredentialRotation,
  assertRuntimeCredentialLabelPrintable,
  createRuntimeCredential,
  getRuntimeCredentialSecretRevision,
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
import {
  deleteRuntimeSecret,
  runtimeSecretConnection,
  runtimeSecretConnectionFromRef,
  writeRuntimeSecret,
} from "./runtime-secret-store.js";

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

/** A Claude secret value refused before anything is written. The message never contains the value. */
export class ClaudeSecretValueError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClaudeSecretValueError";
  }
}

/** Another Claude configure holds the lock. Nothing was written; running the same command again is safe. */
export class ClaudeConfigureBusyError extends Error {
  constructor() {
    super("Another Claude configure is running. Nothing changed; run the same command again.");
    this.name = "ClaudeConfigureBusyError";
  }
}

/** An existing credential with the label asked for that this command cannot rotate. Nothing is written. */
export class ClaudeCredentialConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClaudeCredentialConflictError";
  }
}

/** Longest API key accepted, in bytes. Anthropic keys are around a hundred ASCII characters. */
export const CLAUDE_API_KEY_MAX_BYTES = 512;
const CLAUDE_API_KEY_MIN_LENGTH = 20;
/** Printable ASCII with no space: what an API key is made of. */
const CLAUDE_API_KEY_VALUE_RE = /^[\x21-\x7e]+$/;
/** The prefix reserved for OAuth tokens, also when the classifier did not read the value as one. */
const OAUTH_RESERVED_PREFIX_RE = /^sk-ant-oat/i;

/** Pool priority of an API-key credential configured here: below the OAuth default (0), so a subscription wins. */
export const CLAUDE_API_KEY_DEFAULT_PRIORITY = -10;

/**
 * Refuses an API key value that cannot be one, before anything is written: internal spaces, line breaks or control
 * characters (two pasted keys, a stray newline), a value over {@link CLAUDE_API_KEY_MAX_BYTES} or under 20
 * characters, and a value with the OAuth prefix the classifier did not read as an OAuth token (`sk-ant-oatX…`).
 */
export function assertClaudeApiKeyValue(value: string): void {
  if (OAUTH_RESERVED_PREFIX_RE.test(value)) {
    throw new ClaudeSecretValueError(
      "The value starts with sk-ant-oat, the OAuth token prefix, but is not a valid OAuth token. Paste the whole token.",
    );
  }
  if (Buffer.byteLength(value, "utf8") > CLAUDE_API_KEY_MAX_BYTES) {
    throw new ClaudeSecretValueError(`The API key is longer than ${CLAUDE_API_KEY_MAX_BYTES} bytes. Paste one key.`);
  }
  if (value.length < CLAUDE_API_KEY_MIN_LENGTH) {
    throw new ClaudeSecretValueError("The API key is too short. Paste the whole key.");
  }
  if (!CLAUDE_API_KEY_VALUE_RE.test(value)) {
    throw new ClaudeSecretValueError(
      "The API key contains a space, a line break or another control or non-ASCII character. Paste one key, alone.",
    );
  }
}

/**
 * Stores a Claude secret and attaches it to the runtime credential pool, told apart by shape
 * (`classifyAnthropicSecretShape`):
 *
 * - an OAuth token (`sk-ant-oat…`), or a value with neither shape, keeps the path it always had:
 *   `CLAUDE_CODE_OAUTH_TOKEN` in the Ravi env file, a `claude-oauth` credential bound to that variable;
 * - any other `sk-ant-` key is an Anthropic API key and goes only to Ravi's own runtime secret store
 *   (`runtime-secret-store.ts`), with an `api-key` credential bound to `ravi-secret:<connection>` that the
 *   resolver reads on every session start. Neither the env file nor the daemon's environment gets it, so the
 *   next session uses the key with no daemon restart, from the gateway or the operator's CLI alike. The credential
 *   is created with priority {@link CLAUDE_API_KEY_DEFAULT_PRIORITY}: an OAuth credential the pool can use wins.
 *
 * The same label again is a rotation of that credential: the new value replaces the old one in the place the
 * credential already reads, `agents` (when given) replace the agents it serves, and a credential a failed
 * authentication left unusable becomes usable again (`applyRuntimeCredentialRotation`). A disabled credential stays
 * disabled: the result says so. A session already started keeps the credential it resolved (reset it to switch).
 *
 * Every refusal (label, value, unknown agent for `setProvider`) happens before anything is written.
 */
export function configureClaudeAuth(input: {
  token: string;
  /** Agents the credential serves. Omitted: `main` for a new credential, unchanged for a rotation. */
  agents?: string[];
  setProvider?: boolean;
  label?: string;
  env?: NodeJS.ProcessEnv;
}): ClaudeConfigureResult {
  const token = input.token.trim();
  if (!token) throw new ClaudeSecretValueError("Claude token or API key must not be empty.");
  // Refuse a bad label (checked raw, before trim or the default) before the token is written anywhere:
  // a refusal leaves nothing behind.
  if (input.label !== undefined) assertRuntimeCredentialLabelPrintable(input.label);
  const apiKey = classifyAnthropicSecretShape(token) === "api-key";
  if (apiKey) assertClaudeApiKeyValue(token);
  const label = input.label?.trim() || (apiKey ? "claude-api-key" : "claude-oauth");
  const requestedAgents = input.agents === undefined ? undefined : normalizeAgentIds(input.agents);
  const setProvider = input.setProvider === true;
  // `--set-provider` sets the provider of the agents asked for, `main` when none: the same as before rotations.
  const providerAgents = requestedAgents ?? ["main"];
  if (setProvider) assertAgentsExist(providerAgents);
  const env = input.env ?? process.env;

  // One configure at a time per state directory: reading the credential, writing the secret (the store file or the
  // env file), switching the binding and the revision, and removing the replaced value all happen under it, so two
  // configures never interleave.
  return withConfigureLock(env, () => {
    const authMethod = apiKey ? "api-key" : "claude-oauth";
    const sourceKind = apiKey ? "ravi-secret" : "env";
    const existing = findCredential({ runtimeProvider: "claude", label, authMethod, sourceKind });

    // The reference the credential reads today, for an API-key rotation.
    const existingRef = existing?.bindings.find(
      (item) =>
        item.sourceKind === "ravi-secret" &&
        item.targetName === "ANTHROPIC_API_KEY" &&
        runtimeSecretConnectionFromRef(item.secretRef) !== null,
    )?.secretRef;
    // An existing credential must read the place this command writes; otherwise the rotation would report the new
    // secret while the credential keeps resolving another one (a credential made by `runtime credentials add`).
    if (
      existing &&
      !(apiKey
        ? existingRef
        : existing.bindings.some(
            (item) =>
              item.sourceKind === "env" &&
              item.secretRef === "env:CLAUDE_CODE_OAUTH_TOKEN" &&
              item.targetName === "CLAUDE_CODE_OAUTH_TOKEN",
          ))
    ) {
      throw new ClaudeCredentialConflictError(
        `Credential ${existing.id} has this label but reads its secret from a place this command does not write. ` +
          "Pass another --label, or change that credential with ravi runtime credentials.",
      );
    }

    let envMutation: RaviEnvMutation | null = null;
    let binding: RuntimeCredentialInput["bindings"][number];
    const credentialId = existing?.id ?? `rcred_${randomUUID()}`;
    if (apiKey) {
      // A referenced value never changes: a new credential gets the reference of its id (revision 0), and a
      // rotation writes the new value under the reference of the next revision, then switches the binding to it in
      // the transaction that moves the revision on (applyRuntimeCredentialRotation). A session reads the value by
      // the reference it read, and its authentication failure counts only while that reference is the current one.
      const nextRevision = existing ? getRuntimeCredentialSecretRevision(existing.id) + 1 : 0;
      binding = {
        sourceKind: "ravi-secret",
        targetKind: "env",
        targetName: "ANTHROPIC_API_KEY",
        secretRef: writeRuntimeSecret(runtimeSecretConnection("claude", credentialId, nextRevision), token),
        sourceHint: "ravi runtime secret store",
        sensitive: true,
        remoteForward: false,
      };
    } else {
      envMutation = setRaviEnvKey("CLAUDE_CODE_OAUTH_TOKEN", token, env);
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

    let record: RuntimeCredentialRecord;
    if (existing) {
      record = applyRuntimeCredentialRotation(existing.id, {
        ...(requestedAgents ? { agentAllowlist: requestedAgents } : {}),
        ...(apiKey ? { rebind: { targetName: "ANTHROPIC_API_KEY", secretRef: binding.secretRef } } : {}),
      });
      // After the commit no binding reads the replaced value. A failure here only leaves an unreferenced 0600 file.
      if (apiKey && existingRef && existingRef !== binding.secretRef) removeRuntimeSecretQuietly(existingRef);
    } else {
      record = createRuntimeCredential({
        id: credentialId,
        label,
        runtimeProvider: "claude",
        upstreamProvider: "anthropic",
        authMethod,
        sourceKind,
        ...(apiKey ? { priority: CLAUDE_API_KEY_DEFAULT_PRIORITY } : {}),
        agentAllowlist: requestedAgents ?? ["main"],
        bindings: [binding],
      });
    }
    return {
      env: envMutation,
      secretStore: apiKey ? "ravi-secret" : "env",
      daemonReloadRequired: envMutation?.daemonReloadRequired ?? false,
      credential: serializeRuntimeCredential(record, { includeBindings: true }),
      credentialCreated: !existing,
      agents: maybeSetAgentProviders("claude", providerAgents, setProvider),
    } satisfies ClaudeConfigureResult;
  });
}

/** How long a configure waits for another one to finish. It blocks the caller (the daemon, for a gateway call). */
const CONFIGURE_LOCK_WAIT_MS = 5_000;

/** Runs `run` under the kernel lock (`flock`) of Claude configures in this state directory. */
function withConfigureLock<T>(env: NodeJS.ProcessEnv, run: () => T): T {
  const stateDir = getRaviStateDir(env);
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const lock = acquireKernelLock(join(stateDir, "runtime-provider-configure.lock"), CONFIGURE_LOCK_WAIT_MS);
  if (!lock) throw new ClaudeConfigureBusyError();
  try {
    return run();
  } finally {
    lock.release();
  }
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

/** The credential with this provider, label, auth method and profile or source, if any (disabled included). */
function findCredential(input: {
  runtimeProvider: RuntimeCredentialInput["runtimeProvider"];
  label: string;
  authMethod?: string;
  sourceKind?: RuntimeCredentialInput["sourceKind"];
  authProfileRef?: string;
}): RuntimeCredentialRecord | undefined {
  // The whole key (provider + label + auth method + profile or source) is applied in SQL before the
  // page limit, so a credential is found however many homonyms or higher-priority entries precede it.
  return listRuntimeCredentials({
    runtimeProvider: input.runtimeProvider,
    label: input.label,
    // An absent component is NULL, never a wildcard: a request without a method or source must not reuse a
    // credential that has one.
    authMethod: input.authMethod ?? null,
    ...(input.authProfileRef ? { authProfileRef: input.authProfileRef } : { sourceKind: input.sourceKind ?? null }),
    includeDisabled: true,
    limit: 1,
  }).items[0];
}

/** Finds a credential by label + auth method + profile/source, else creates it. Exported for tests. */
export function upsertRuntimeCredential(input: RuntimeCredentialInput): {
  record: RuntimeCredentialRecord;
  created: boolean;
} {
  const existing = findCredential(input);
  if (existing) return { record: existing, created: false };
  return { record: createRuntimeCredential(input), created: true };
}

/** Removes a stored value no binding reads any more. A failure only leaves an unreferenced 0600 file behind. */
function removeRuntimeSecretQuietly(secretRef: string): void {
  try {
    deleteRuntimeSecret(secretRef);
  } catch {
    // no-cause: the store throws one fixed error; an unreferenced file is harmless and the configure result stands.
  }
}

function assertAgentsExist(agentIds: string[]): void {
  for (const id of agentIds) {
    if (!getAgent(id)) throw new Error(`Agent not found: ${id}`);
  }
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
