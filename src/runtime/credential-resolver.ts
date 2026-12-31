import { randomUUID } from "node:crypto";
import { executeWrite } from "../db/write-retry.js";
import { getDb } from "../router/router-db.js";
import { selectRuntimeCredential, type RuntimeCredentialSelectionResult } from "./credential-pool.js";
import { refreshRuntimeCredentialPool } from "./credential-refresh.js";
import { recoverCodexProfile } from "./codex-profile-recovery.js";
import {
  applyRuntimeCredentialShapeInvalid,
  getRuntimeCredential,
  getRuntimeCredentialHealth,
} from "./credential-store.js";
import { describeResolvedSecretShapeMismatch } from "./credential-secret-shape.js";
import { resolveRuntimeCredentialUpstreamProvider } from "./credential-upstream.js";
import { isRuntimeSecretRef, readRuntimeSecret } from "./runtime-secret-store.js";
import type {
  RuntimeCredentialAttemptBinding,
  RuntimeCredentialRecord,
  RuntimeCredentialSecretBinding,
  RuntimeCredentialSessionMetadata,
  RuntimeCredentialSelectionRequest,
} from "./credential-types.js";

export interface RuntimeCredentialResolutionResult {
  attemptBinding: RuntimeCredentialAttemptBinding | null;
  selected: RuntimeCredentialRecord | null;
  candidates: RuntimeCredentialRecord[];
  rejected: RuntimeCredentialSelectionResult["rejected"];
  managedPoolConfigured: boolean;
}

export interface RuntimeCredentialResolveOptions extends RuntimeCredentialSelectionRequest {
  env?: Record<string, string | undefined>;
  refreshPool?: boolean;
}

/**
 * The selection request every caller sends the pool. A request without an
 * upstream gets the one a real turn derives for its provider and model
 * (`credential-upstream`): the probe used to omit it, so a credential pinned to
 * `anthropic` was refused as `upstream_mismatch` while the next real turn would
 * have used it.
 */
export function normalizeRuntimeCredentialSelectionRequest<T extends RuntimeCredentialSelectionRequest>(
  request: T,
  env: Record<string, string | undefined> = process.env,
): T & { upstreamProvider?: string } {
  if (request.upstreamProvider?.trim()) return request;
  const upstreamProvider = resolveRuntimeCredentialUpstreamProvider(request.runtimeProvider, request.model, env);
  return upstreamProvider ? { ...request, upstreamProvider } : request;
}

export interface RuntimeCredentialResolutionPreview {
  request: RuntimeCredentialSelectionRequest;
  /** The credential a start with this request would bind, after the same secret checks. */
  selected: RuntimeCredentialRecord | null;
  candidates: RuntimeCredentialRecord[];
  rejected: RuntimeCredentialSelectionResult["rejected"];
  managedPoolConfigured: boolean;
}

/**
 * Read-only twin of {@link resolveRuntimeCredentialAttemptBinding}: the same
 * normalized request, the same pool filter and the same per-candidate secret
 * checks, without refreshing the pool, reserving an attempt or recording a
 * shape failure. When the preview selects a credential, a start resolves it;
 * when it does not, `rejected` says why for each one.
 */
export function previewRuntimeCredentialResolution(
  options: RuntimeCredentialResolveOptions,
): RuntimeCredentialResolutionPreview {
  const env = options.env ?? process.env;
  const request = normalizeRuntimeCredentialSelectionRequest(options, env);
  const selection = selectRuntimeCredential(request);
  const rejected = [...selection.rejected];
  const managedPoolConfigured = selection.candidates.length > 0 || selection.rejected.length > 0;
  for (const candidate of selection.candidates) {
    const evaluation = evaluateRuntimeCredentialBinding(candidate, env);
    if (evaluation.ok) {
      return { request, selected: candidate, candidates: selection.candidates, rejected, managedPoolConfigured };
    }
    rejected.push(rejectionFromEvaluation(candidate, evaluation));
  }
  return { request, selected: null, candidates: selection.candidates, rejected, managedPoolConfigured };
}

/** Do generic refresh first. Spend at most one native account read per
 * empty-pool selection, never delaying an already bindable credential. */
export async function refreshForRuntimeStart(options: RuntimeCredentialResolveOptions): Promise<void> {
  const refreshed = await refreshRuntimeCredentialPool({ ...options, reason: "preselect" });
  if (options.runtimeProvider !== "codex" || !refreshed.length || previewRuntimeCredentialResolution(options).selected)
    return;
  for (const result of refreshed) {
    if (result.action !== "unsupported") continue;
    const credential = getRuntimeCredential(result.credentialId);
    if (!credential) continue;
    const probe = recoverCodexProfile(credential, getRuntimeCredentialHealth(credential.id));
    if (probe) {
      await probe;
      return;
    }
  }
}

export async function resolveRuntimeCredentialAttemptBinding(
  rawOptions: RuntimeCredentialResolveOptions,
): Promise<RuntimeCredentialResolutionResult> {
  const options = normalizeRuntimeCredentialSelectionRequest(rawOptions, rawOptions.env ?? process.env);
  if (options.refreshPool !== false) {
    await refreshForRuntimeStart(options);
  }
  return executeWrite(
    getDb(),
    (db) => {
      const selection = selectRuntimeCredential(options);
      const rejected = [...selection.rejected];
      const managedPoolConfigured = selection.candidates.length > 0 || selection.rejected.length > 0;

      for (const candidate of selection.candidates) {
        const attempt = tryResolveAttemptBinding(db, candidate, options.env ?? process.env);
        if (attempt.ok) {
          const attemptId = `rcatt_${randomUUID()}`;
          db.prepare(
            `
            INSERT INTO runtime_credential_attempts (
              id, session_key, session_name, run_id, turn_id, runtime_provider, upstream_provider,
              model, credential_id, status, started_at, metadata_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'reserved', ?, ?)
          `,
          ).run(
            attemptId,
            options.sessionKey ?? null,
            options.sessionName ?? null,
            options.runId ?? null,
            options.turnId ?? null,
            options.runtimeProvider,
            options.upstreamProvider ?? candidate.upstreamProvider ?? null,
            options.model ?? null,
            candidate.id,
            options.now ?? Date.now(),
            JSON.stringify({ reason: "preselect" }),
          );
          return {
            attemptBinding: {
              ...attempt.binding,
              attemptId,
            },
            selected: candidate,
            candidates: selection.candidates,
            rejected,
            managedPoolConfigured,
          };
        }
        rejected.push(rejectionFromEvaluation(candidate, attempt));
      }

      return {
        attemptBinding: null,
        selected: null,
        candidates: selection.candidates,
        rejected,
        managedPoolConfigured,
      };
    },
    { label: "runtime-credential-resolve-attempt" },
  );
}

export function buildRuntimeCredentialSessionMetadata(
  binding: RuntimeCredentialAttemptBinding,
): RuntimeCredentialSessionMetadata {
  return {
    attemptId: binding.attemptId ?? null,
    credentialId: binding.credentialId,
    ...(binding.modelBrokerId ? { modelBrokerId: binding.modelBrokerId } : {}),
    ...(binding.modelBrokerProfileRef ? { modelBrokerProfileRef: binding.modelBrokerProfileRef } : {}),
    ...(binding.modelBrokerLeaseId ? { modelBrokerLeaseId: binding.modelBrokerLeaseId } : {}),
    ...(binding.modelBrokerRuntimeId ? { modelBrokerRuntimeId: binding.modelBrokerRuntimeId } : {}),
    ...(binding.modelBrokerSessionKey ? { modelBrokerSessionKey: binding.modelBrokerSessionKey } : {}),
    ...(binding.modelBrokerTurnId ? { modelBrokerTurnId: binding.modelBrokerTurnId } : {}),
    ...(binding.modelBrokerRouteRevision ? { modelBrokerRouteRevision: binding.modelBrokerRouteRevision } : {}),
    ...(binding.modelBrokerCompatibilityRevision
      ? { modelBrokerCompatibilityRevision: binding.modelBrokerCompatibilityRevision }
      : {}),
    ...(binding.modelBrokerSelectionCompatibilityKey
      ? { modelBrokerSelectionCompatibilityKey: binding.modelBrokerSelectionCompatibilityKey }
      : {}),
    ...(binding.modelBrokerLeaseExpiresAt ? { modelBrokerLeaseExpiresAt: binding.modelBrokerLeaseExpiresAt } : {}),
    fingerprint: binding.fingerprint,
    runtimeProvider: binding.runtimeProvider,
    ...(binding.upstreamProvider ? { upstreamProvider: binding.upstreamProvider } : {}),
    ...(binding.authMethod ? { authMethod: binding.authMethod } : {}),
    ...(binding.sessionCompatibilityKey ? { sessionCompatibilityKey: binding.sessionCompatibilityKey } : {}),
  };
}

export function mergeRuntimeCredentialSessionMetadata(
  params: Record<string, unknown> | undefined,
  binding: RuntimeCredentialAttemptBinding | undefined,
): Record<string, unknown> | undefined {
  if (!binding) return params;
  return {
    ...(params ?? {}),
    runtimeCredential: buildRuntimeCredentialSessionMetadata(binding),
  };
}

export function readRuntimeCredentialSessionMetadata(
  params: Record<string, unknown> | undefined,
): RuntimeCredentialSessionMetadata | undefined {
  const raw = params?.runtimeCredential;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  if (
    typeof record.credentialId !== "string" ||
    typeof record.fingerprint !== "string" ||
    typeof record.runtimeProvider !== "string"
  ) {
    return undefined;
  }
  return {
    ...(typeof record.attemptId === "string" ? { attemptId: record.attemptId } : {}),
    credentialId: record.credentialId,
    ...(typeof record.modelBrokerId === "string" ? { modelBrokerId: record.modelBrokerId } : {}),
    ...(typeof record.modelBrokerProfileRef === "string"
      ? { modelBrokerProfileRef: record.modelBrokerProfileRef }
      : {}),
    ...(typeof record.modelBrokerLeaseId === "string" ? { modelBrokerLeaseId: record.modelBrokerLeaseId } : {}),
    ...(typeof record.modelBrokerRuntimeId === "string" ? { modelBrokerRuntimeId: record.modelBrokerRuntimeId } : {}),
    ...(typeof record.modelBrokerSessionKey === "string"
      ? { modelBrokerSessionKey: record.modelBrokerSessionKey }
      : {}),
    ...(typeof record.modelBrokerTurnId === "string" ? { modelBrokerTurnId: record.modelBrokerTurnId } : {}),
    ...(typeof record.modelBrokerRouteRevision === "string"
      ? { modelBrokerRouteRevision: record.modelBrokerRouteRevision }
      : {}),
    ...(typeof record.modelBrokerCompatibilityRevision === "string"
      ? { modelBrokerCompatibilityRevision: record.modelBrokerCompatibilityRevision }
      : {}),
    ...(typeof record.modelBrokerSelectionCompatibilityKey === "string"
      ? { modelBrokerSelectionCompatibilityKey: record.modelBrokerSelectionCompatibilityKey }
      : {}),
    ...(typeof record.modelBrokerLeaseExpiresAt === "number"
      ? { modelBrokerLeaseExpiresAt: record.modelBrokerLeaseExpiresAt }
      : {}),
    fingerprint: record.fingerprint,
    runtimeProvider: record.runtimeProvider,
    ...(typeof record.upstreamProvider === "string" ? { upstreamProvider: record.upstreamProvider } : {}),
    ...(typeof record.authMethod === "string" ? { authMethod: record.authMethod } : {}),
    ...(typeof record.sessionCompatibilityKey === "string"
      ? { sessionCompatibilityKey: record.sessionCompatibilityKey }
      : {}),
  };
}

export function isRuntimeCredentialSessionCompatible(
  params: Record<string, unknown> | undefined,
  binding: RuntimeCredentialAttemptBinding | null | undefined,
): boolean {
  if (!binding) return readRuntimeCredentialSessionMetadata(params) === undefined;
  const stored = readRuntimeCredentialSessionMetadata(params);
  if (!stored) return false;
  if (stored.runtimeProvider !== binding.runtimeProvider) return false;
  if ((stored.modelBrokerId ?? "") !== (binding.modelBrokerId ?? "")) return false;
  if ((stored.modelBrokerProfileRef ?? "") !== (binding.modelBrokerProfileRef ?? "")) return false;
  if ((stored.upstreamProvider ?? "") !== (binding.upstreamProvider ?? "")) return false;
  if ((stored.modelBrokerRouteRevision ?? "") !== (binding.modelBrokerRouteRevision ?? "")) return false;
  if (
    (stored.modelBrokerCompatibilityRevision ?? "") !== (binding.modelBrokerCompatibilityRevision ?? "") ||
    (stored.modelBrokerSelectionCompatibilityKey ?? "") !== (binding.modelBrokerSelectionCompatibilityKey ?? "")
  ) {
    return false;
  }
  if (stored.fingerprint !== binding.fingerprint) return false;
  return (
    (stored.sessionCompatibilityKey ?? stored.credentialId) ===
    (binding.sessionCompatibilityKey ?? binding.credentialId)
  );
}

export function serializeRuntimeCredentialAttemptBinding(binding: RuntimeCredentialAttemptBinding) {
  return {
    attemptId: binding.attemptId ?? null,
    credentialId: binding.credentialId,
    modelBrokerId: binding.modelBrokerId ?? null,
    modelBrokerProfileRef: binding.modelBrokerProfileRef ?? null,
    modelBrokerLeaseId: binding.modelBrokerLeaseId ?? null,
    modelBrokerRuntimeId: binding.modelBrokerRuntimeId ?? null,
    modelBrokerSessionKey: binding.modelBrokerSessionKey ?? null,
    modelBrokerTurnId: binding.modelBrokerTurnId ?? null,
    modelBrokerRouteRevision: binding.modelBrokerRouteRevision ?? null,
    modelBrokerCompatibilityRevision: binding.modelBrokerCompatibilityRevision ?? null,
    modelBrokerSelectionCompatibilityKey: binding.modelBrokerSelectionCompatibilityKey ?? null,
    modelBrokerLeaseExpiresAt: binding.modelBrokerLeaseExpiresAt ?? null,
    label: binding.label,
    fingerprint: binding.fingerprint,
    runtimeProvider: binding.runtimeProvider,
    upstreamProvider: binding.upstreamProvider ?? null,
    authMethod: binding.authMethod ?? null,
    sessionCompatibilityKey: binding.sessionCompatibilityKey ?? null,
    authProfileRef: binding.authProfileRef ? redactPath(binding.authProfileRef) : null,
    ...(binding.blockedProcessAuthEnvKeys?.length
      ? { blockedProcessAuthEnvKeys: [...binding.blockedProcessAuthEnvKeys].sort() }
      : {}),
    envKeys: Object.keys(binding.resolvedEnv).map(redactEnvName).sort(),
    sensitiveEnvKeys: binding.sensitiveEnvKeys.map(redactEnvName).sort(),
    remoteForwardEnvKeys: binding.remoteForwardEnvKeys.map(redactEnvName).sort(),
    bindings: binding.bindings.map((item) => ({
      id: item.id,
      sourceKind: item.sourceKind,
      targetKind: item.targetKind,
      targetName: redactEnvName(item.targetName),
      secretRef: redactSecretRef(item.secretRef),
      sensitive: item.sensitive,
      remoteForward: item.remoteForward,
    })),
  };
}

type RuntimeCredentialBindingEvaluation =
  | { ok: true; binding: RuntimeCredentialAttemptBinding }
  | { ok: false; reason: string; detail?: string; shapeMismatchMessage?: string };

function rejectionFromEvaluation(
  credential: RuntimeCredentialRecord,
  evaluation: Extract<RuntimeCredentialBindingEvaluation, { ok: false }>,
): RuntimeCredentialSelectionResult["rejected"][number] {
  return {
    credentialId: credential.id,
    label: credential.label,
    reason: evaluation.reason,
    ...(evaluation.detail ? { detail: evaluation.detail } : {}),
  };
}

function tryResolveAttemptBinding(
  db: ReturnType<typeof getDb>,
  credential: RuntimeCredentialRecord,
  env: Record<string, string | undefined>,
): RuntimeCredentialBindingEvaluation {
  const evaluation = evaluateRuntimeCredentialBinding(credential, env);
  if (!evaluation.ok && evaluation.shapeMismatchMessage) {
    applyRuntimeCredentialShapeInvalid(db, credential.id, evaluation.shapeMismatchMessage);
  }
  return evaluation;
}

/** Pure: resolves a candidate's secret bindings from `env` without writing anything. */
function evaluateRuntimeCredentialBinding(
  credential: RuntimeCredentialRecord,
  env: Record<string, string | undefined>,
): RuntimeCredentialBindingEvaluation {
  const resolvedEnv: Record<string, string> = {};

  if (credential.authMethod === "model-broker") {
    return {
      ok: false,
      reason: "model_broker_requires_route_lease",
      detail: "credential is served by a model broker and needs a route lease, which only a real turn takes",
    };
  }

  for (const binding of credential.bindings) {
    if (binding.targetKind !== "env") continue;
    const resolved = resolveSecretBinding(binding, env);
    if (!resolved.ok) return resolved;
    resolvedEnv[binding.targetName] = resolved.value;
  }

  for (const [targetName, value] of Object.entries(resolvedEnv)) {
    const mismatch = describeResolvedSecretShapeMismatch({
      label: credential.label,
      authMethod: credential.authMethod,
      targetName,
      value,
    });
    if (!mismatch) continue;
    return {
      ok: false,
      reason: mismatch.reason,
      detail: `secret bound to ${maskEnvNameForText(targetName)} does not have the shape ${credential.authMethod ?? "this credential"} expects`,
      shapeMismatchMessage: mismatch.message,
    };
  }

  return {
    ok: true,
    binding: {
      credentialId: credential.id,
      label: credential.label,
      fingerprint: credential.fingerprint,
      runtimeProvider: credential.runtimeProvider,
      ...(credential.upstreamProvider ? { upstreamProvider: credential.upstreamProvider } : {}),
      ...(credential.authMethod ? { authMethod: credential.authMethod } : {}),
      ...(credential.sessionCompatibilityKey ? { sessionCompatibilityKey: credential.sessionCompatibilityKey } : {}),
      ...(credential.authProfileRef ? { authProfileRef: credential.authProfileRef } : {}),
      // The references the values above were read from, from the same record: a failure is the current secret's
      // only while they are still the credential's (recordRuntimeCredentialFailure).
      secretRefs: credential.bindings
        .filter((binding) => binding.sourceKind === "ravi-secret" && binding.targetKind === "env")
        .map((binding) => binding.secretRef),
      resolvedEnv,
      sensitiveEnvKeys: credential.sensitiveEnvKeys,
      remoteForwardEnvKeys: credential.remoteForwardEnvKeys,
      bindings: credential.bindings,
    },
  };
}

/**
 * Provider env keys of a resolved credential whose value Ravi keeps on this host only: a `ravi-secret` binding not
 * marked for remote forwarding. A provider process on another host must not receive them; the start is refused
 * instead of sending the key or falling back to the remote host's own login.
 */
export function runtimeCredentialLocalOnlyTargets(
  bindings: readonly Pick<
    RuntimeCredentialSecretBinding,
    "sourceKind" | "targetKind" | "targetName" | "remoteForward"
  >[],
): string[] {
  return bindings
    .filter((binding) => binding.sourceKind === "ravi-secret" && binding.targetKind === "env" && !binding.remoteForward)
    .map((binding) => binding.targetName);
}

function resolveSecretBinding(
  binding: RuntimeCredentialSecretBinding,
  env: Record<string, string | undefined>,
): { ok: true; value: string } | { ok: false; reason: string; detail: string } {
  if (binding.sourceKind === "ravi-secret" && isRuntimeSecretRef(binding.secretRef)) {
    try {
      const value = readRuntimeSecret(binding.secretRef).trim();
      if (value) return { ok: true, value };
    } catch {
      // no-cause: the store throws one fixed error; the rejection below names the binding without storage details.
    }
    return {
      ok: false,
      reason: `missing_secret:${redactSecretRef(binding.secretRef)}`,
      detail: "the secret Ravi stored for this credential is missing or unreadable; configure it again",
    };
  }

  if (binding.sourceKind !== "env" || !binding.secretRef.startsWith("env:")) {
    return {
      ok: false,
      reason: `unsupported_secret_source:${binding.sourceKind}:${binding.targetKind}`,
      detail: `secret source ${binding.sourceKind} cannot be resolved for a ${binding.targetKind} binding`,
    };
  }

  const envName = binding.secretRef.slice("env:".length);
  const value = env[envName]?.trim();
  if (!value) {
    return {
      ok: false,
      reason: `missing_secret:${redactSecretRef(binding.secretRef)}`,
      detail: `environment variable ${maskEnvNameForText(envName)} is not set in the process that resolves the credential (the daemon reads it from its .env file)`,
    };
  }
  return { ok: true, value };
}

function redactSecretRef(secretRef: string): string {
  if (secretRef.startsWith("env:")) return `env:${redactEnvName(secretRef.slice(4))}`;
  if (secretRef.startsWith("file:")) return `file:${redactPath(secretRef.slice(5))}`;
  const [kind] = secretRef.split(":", 1);
  return kind ? `${kind}:[redacted]` : "[redacted]";
}

/** Env var name for human text: the first two segments and an asterisk, no brackets the diagnostic redactor would swallow. */
function maskEnvNameForText(value: string): string {
  const parts = value.split("_");
  return parts.length <= 2 ? value : `${parts[0]}_${parts[1]}_*`;
}

function redactEnvName(value: string): string {
  if (!value) return value;
  const parts = value.split("_");
  if (parts.length <= 2) return value;
  return `${parts[0]}_${parts[1]}_[redacted]`;
}

function redactPath(value: string): string {
  return value.replace(/\/Users\/[^/]+/g, "/Users/[redacted]");
}
