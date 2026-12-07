/**
 * `ravi connect claude`: one step from "I have a code that starts with sk-ant-"
 * to "the next turn uses it". Classifies the secret by prefix, proves it with
 * the provider BEFORE writing anything, stores it in its own managed `.env`
 * slot, and attaches a pool credential bound to that slot. The daemon reads the
 * slot from the managed file on the next resolution (credential-resolver), so
 * no restart is needed.
 *
 * The secret only lives in memory here: it is never returned, logged, put in an
 * error message or written anywhere but the 0600 managed env file.
 */

import { createHash } from "node:crypto";
import { createRuntimeCredential, listRuntimeCredentials, serializeRuntimeCredential } from "./credential-store.js";
import type { RuntimeCredentialRecord } from "./credential-types.js";
import { classifyAnthropicSecretShape } from "./credential-secret-shape.js";
import { RAVI_CLAUDE_SECRET_KEY_RE, setRaviEnvKey } from "./ravi-env-file.js";

export const ANTHROPIC_VERIFY_URL = "https://api.anthropic.com/v1/models?limit=1";
const VERIFY_TIMEOUT_MS = 15_000;

export type ClaudeSecretKind = "oauth" | "api-key";

export interface ClaudeSecretPlan {
  kind: ClaudeSecretKind;
  authMethod: "claude-oauth" | "api-key";
  /** Provider-facing env var the runtime exports for this credential. */
  targetEnv: "CLAUDE_CODE_OAUTH_TOKEN" | "ANTHROPIC_API_KEY";
  /** Managed `.env` slot that holds the secret: `RAVI_CLAUDE_<12 hex>`. */
  slot: string;
  /** Non-secret short id derived from the secret hash (first 6 hex, lowercase). */
  shortId: string;
}

export type ConnectVerification =
  | { status: "accepted"; httpStatus: number }
  | { status: "rejected"; httpStatus: number }
  | { status: "skipped" }
  | { status: "unreachable"; reason: string };

export type ConnectClaudeOutcome = "connected" | "already_connected" | "rejected";

export interface ConnectClaudeResult {
  outcome: ConnectClaudeOutcome;
  kind: ClaudeSecretKind;
  slot: string;
  verification: ConnectVerification;
  credential: ReturnType<typeof serializeRuntimeCredential> | null;
  /** Plain Portuguese summary for the person at the terminal. Never contains the secret. */
  message: string;
}

export class ConnectClaudeError extends Error {
  readonly code: "SECRET_NOT_CLAUDE" | "SECRET_EMPTY";

  constructor(code: ConnectClaudeError["code"], message: string) {
    super(message);
    this.name = "ConnectClaudeError";
    this.code = code;
  }
}

export interface ConnectClaudeDeps {
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}

export function planClaudeSecret(secret: string): ClaudeSecretPlan {
  const value = secret.trim();
  if (!value) throw new ConnectClaudeError("SECRET_EMPTY", "Nenhum código foi informado.");
  // The generic sk-ant- fallback in classifyAnthropicSecretShape treats any other
  // sk-ant- value as an API key; here only the two documented prefixes connect.
  const shape = classifyAnthropicSecretShape(value);
  const kind: ClaudeSecretKind | null = /^sk-ant-oat/i.test(value)
    ? "oauth"
    : /^sk-ant-api/i.test(value) && shape === "api-key"
      ? "api-key"
      : null;
  if (!kind) {
    throw new ConnectClaudeError(
      "SECRET_NOT_CLAUDE",
      "Esse código não parece uma credencial do Claude. Use um código que comece com sk-ant-oat (assinatura, gerado por `claude setup-token`) ou sk-ant-api (chave da API da Anthropic).",
    );
  }
  const digest = createHash("sha256").update(value).digest("hex").toUpperCase();
  const slot = `RAVI_CLAUDE_${digest.slice(0, 12)}`;
  if (!RAVI_CLAUDE_SECRET_KEY_RE.test(slot)) throw new Error("Internal: invalid connect slot name.");
  return {
    kind,
    authMethod: kind === "oauth" ? "claude-oauth" : "api-key",
    targetEnv: kind === "oauth" ? "CLAUDE_CODE_OAUTH_TOKEN" : "ANTHROPIC_API_KEY",
    slot,
    shortId: digest.slice(0, 6).toLowerCase(),
  };
}

/** One cheap authenticated call (no model turn, no tokens billed): 2xx accepted, 401/403 rejected. */
export async function verifyClaudeSecret(
  secret: string,
  kind: ClaudeSecretKind,
  deps: Pick<ConnectClaudeDeps, "fetch"> = {},
): Promise<ConnectVerification> {
  const doFetch = deps.fetch ?? fetch;
  const headers: Record<string, string> = { "anthropic-version": "2023-06-01" };
  if (kind === "oauth") {
    headers.authorization = `Bearer ${secret.trim()}`;
    headers["anthropic-beta"] = "oauth-2025-04-20";
  } else {
    headers["x-api-key"] = secret.trim();
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), VERIFY_TIMEOUT_MS);
  try {
    const response = await doFetch(ANTHROPIC_VERIFY_URL, { method: "GET", headers, signal: controller.signal });
    if (response.status === 401 || response.status === 403) return { status: "rejected", httpStatus: response.status };
    if (response.ok) return { status: "accepted", httpStatus: response.status };
    return { status: "unreachable", reason: `a Anthropic respondeu HTTP ${response.status}` };
  } catch (error) {
    // no-cause: The fetch error can echo request headers on some runtimes; only its class name leaves this function.
    const name = error instanceof Error ? error.name : "erro";
    return {
      status: "unreachable",
      reason: name === "AbortError" ? "a Anthropic não respondeu em 15 s" : `falha de rede (${name})`,
    };
  } finally {
    clearTimeout(timer);
  }
}

function findConnectedCredential(slot: string): RuntimeCredentialRecord | null {
  const ref = `env:${slot}`;
  const page = listRuntimeCredentials({ runtimeProvider: "claude", includeDisabled: true, limit: 500 });
  return page.items.find((credential) => credential.bindings.some((binding) => binding.secretRef === ref)) ?? null;
}

export async function connectClaude(
  input: { secret: string; verify?: boolean },
  deps: ConnectClaudeDeps = {},
): Promise<ConnectClaudeResult> {
  const plan = planClaudeSecret(input.secret);
  const verification: ConnectVerification =
    input.verify === false ? { status: "skipped" } : await verifyClaudeSecret(input.secret, plan.kind, deps);

  if (verification.status === "rejected") {
    return {
      outcome: "rejected",
      kind: plan.kind,
      slot: plan.slot,
      verification,
      credential: null,
      message: `A Anthropic recusou esse código (HTTP ${verification.httpStatus}). Nada foi gravado. Confira se copiou o código inteiro e se ele não foi revogado.`,
    };
  }

  const existing = findConnectedCredential(plan.slot);
  // Write (or rewrite) the slot even when the credential exists: a lost .env
  // line must not leave a pool entry that points at nothing.
  setRaviEnvKey(plan.slot, input.secret.trim(), deps.env ?? process.env);
  const credential =
    existing ??
    createRuntimeCredential({
      label: `claude-${plan.kind === "oauth" ? "assinatura" : "api"}-${plan.shortId}`,
      runtimeProvider: "claude",
      upstreamProvider: "anthropic",
      authMethod: plan.authMethod,
      sourceKind: "env",
      notes: "connected by ravi connect claude",
      bindings: [
        {
          sourceKind: "env",
          targetKind: "env",
          targetName: plan.targetEnv,
          secretRef: `env:${plan.slot}`,
          sourceHint: plan.slot,
          sensitive: true,
          remoteForward: false,
        },
      ],
    });

  const kindText = plan.kind === "oauth" ? "assinatura do Claude" : "chave da API da Anthropic";
  const verifiedText =
    verification.status === "accepted"
      ? "A Anthropic aceitou o código."
      : verification.status === "skipped"
        ? "Não verifiquei o código com a Anthropic (--skip-verify)."
        : `Não consegui verificar com a Anthropic agora (${verification.reason}); o código foi gravado e será testado no primeiro uso.`;
  const head = existing
    ? `Esse código já estava conectado (${credential.label}).`
    : `Conectado: ${kindText} (${credential.label}).`;
  return {
    outcome: existing ? "already_connected" : "connected",
    kind: plan.kind,
    slot: plan.slot,
    verification,
    credential: serializeRuntimeCredential(credential, { includeBindings: true }),
    message: `${head} ${verifiedText} Ela já está no pool do Claude e vale a partir da próxima conversa, sem reiniciar o Ravi; uma conversa já aberta passa a poder usá-la quando for reaberta.`,
  };
}
