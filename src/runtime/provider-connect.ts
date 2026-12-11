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
import { RAVI_CLAUDE_SECRET_KEY_RE, readRaviEnvMap, setRaviEnvKey } from "./ravi-env-file.js";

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
  /** The subscription Ravi already used, adopted into the pool by reference ahead of a first API key; null otherwise. */
  adoptedInherited: ReturnType<typeof serializeRuntimeCredential> | null;
  /** Whether the pool can pick this credential now (enabled and not invalid). False when rejected. */
  usable: boolean;
  /** Plain Portuguese summary for the person at the terminal. Never contains the secret. */
  message: string;
}

/**
 * A subscription token joins at the default priority. An API key is billed per
 * token, so it joins below every default-priority credential and is picked only
 * when no subscription can serve; `ravi runtime credentials` changes that.
 */
export const CONNECT_PRIORITY: Record<ClaudeSecretKind, number> = { oauth: 0, "api-key": -10 };

/**
 * An inherited subscription (the `CLAUDE_CODE_OAUTH_TOKEN` Ravi used before the
 * pool had a Claude credential) joins below a subscription connected now and
 * above every API key.
 */
export const INHERITED_SUBSCRIPTION_PRIORITY = -5;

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

/**
 * Whether the operator's Ravi already authenticates Claude with a subscription
 * outside the pool: the process value or the managed `.env` line of
 * `CLAUDE_CODE_OAUTH_TOKEN`, with the subscription shape, other than the code
 * being connected. Only the presence leaves this function, never the value.
 */
function hasInheritedSubscription(env: NodeJS.ProcessEnv, connecting: string): boolean {
  const processValue = env.CLAUDE_CODE_OAUTH_TOKEN?.trim();
  let value = processValue;
  if (!value) {
    try {
      value = readRaviEnvMap(env).get("CLAUDE_CODE_OAUTH_TOKEN")?.trim();
    } catch {
      // no-cause: An unreadable env file means no inherited subscription can be proven; connect goes on without adopting one.
      value = undefined;
    }
  }
  return Boolean(value) && value !== connecting && classifyAnthropicSecretShape(value!) === "oauth";
}

/**
 * While the Claude pool is empty, a session authenticates with the process
 * environment; the first pool credential replaces it. Before a connected code
 * becomes that first credential, the subscription Ravi already uses enters the
 * pool by reference (`env:CLAUDE_CODE_OAUTH_TOKEN`, the value is not copied):
 * ahead of an API key, so the key stays a fallback (B1), and behind a connected
 * subscription, so disabling what was connected leaves the session on the
 * subscription it had before (B2).
 */
function adoptInheritedSubscription(secret: string, env: NodeJS.ProcessEnv): RuntimeCredentialRecord | null {
  if (!hasInheritedSubscription(env, secret)) return null;
  return createRuntimeCredential({
    label: "claude-assinatura-herdada",
    runtimeProvider: "claude",
    upstreamProvider: "anthropic",
    authMethod: "claude-oauth",
    sourceKind: "env",
    priority: INHERITED_SUBSCRIPTION_PRIORITY,
    notes: "subscription Ravi used before the pool; adopted by ravi connect claude",
    bindings: [
      {
        sourceKind: "env",
        targetKind: "env",
        targetName: "CLAUDE_CODE_OAUTH_TOKEN",
        secretRef: "env:CLAUDE_CODE_OAUTH_TOKEN",
        sourceHint: "CLAUDE_CODE_OAUTH_TOKEN",
        sensitive: true,
        remoteForward: false,
      },
    ],
  });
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
      adoptedInherited: null,
      usable: false,
      message: `A Anthropic recusou esse código (HTTP ${verification.httpStatus}). Nada foi gravado. Confira se copiou o código inteiro e se ele não foi revogado.`,
    };
  }

  const env = deps.env ?? process.env;
  const existing = findConnectedCredential(plan.slot);
  const poolWasEmpty =
    listRuntimeCredentials({ runtimeProvider: "claude", includeDisabled: true, limit: 1 }).items.length === 0;
  const adopted = existing || !poolWasEmpty ? null : adoptInheritedSubscription(input.secret.trim(), env);
  // Write (or rewrite) the slot even when the credential exists: a lost .env
  // line must not leave a pool entry that points at nothing.
  setRaviEnvKey(plan.slot, input.secret.trim(), env);
  const credential =
    existing ??
    createRuntimeCredential({
      label: `claude-${plan.kind === "oauth" ? "assinatura" : "api"}-${plan.shortId}`,
      runtimeProvider: "claude",
      upstreamProvider: "anthropic",
      authMethod: plan.authMethod,
      sourceKind: "env",
      priority: CONNECT_PRIORITY[plan.kind],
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

  const subscriptionInPool = listRuntimeCredentials({ runtimeProvider: "claude", limit: 500 }).items.some(
    (item) => item.enabled && item.authMethod === "claude-oauth",
  );
  const apiKeyText =
    plan.kind !== "api-key"
      ? adopted
        ? ` A assinatura que o Ravi já usava (CLAUDE_CODE_OAUTH_TOKEN) entrou no pool como ${adopted.label} (${adopted.id}), atrás desta, como reserva.`
        : ""
      : adopted
        ? ` A assinatura que o Ravi já usava (CLAUDE_CODE_OAUTH_TOKEN) entrou no pool como ${adopted.label} (${adopted.id}), na frente da chave: por ser cobrada por uso, a chave só é usada quando nenhuma assinatura do pool puder atender.`
        : subscriptionInPool
          ? " Por ser cobrada por uso, a chave de API fica atrás das assinaturas do pool: o Ravi só a usa quando nenhuma delas puder atender."
          : " Não há assinatura no pool do Claude: esta chave passa a atender todas as conversas do Claude, cobrando por uso. Para ter uma assinatura na frente, conecte um código sk-ant-oat.";
  const kindText = plan.kind === "oauth" ? "assinatura do Claude" : "chave da API da Anthropic";
  const verifiedText =
    verification.status === "accepted"
      ? "A Anthropic aceitou o código."
      : verification.status === "skipped"
        ? "Não verifiquei o código com a Anthropic (--skip-verify)."
        : `Não consegui verificar com a Anthropic agora (${verification.reason}); o código foi gravado e será testado no primeiro uso.`;
  const blocked =
    credential.status === "invalid" || credential.status === "needs_reauth" || credential.status === "disabled";
  const usable = credential.enabled && !blocked;
  const head = existing
    ? `Esse código já estava conectado (${credential.label}).`
    : `Conectado: ${kindText} (${credential.label}).`;
  const state = !credential.enabled
    ? `Atenção: essa credencial está desativada e o Ravi não a usa. Para voltar a usar: ravi runtime credentials enable ${credential.id}`
    : blocked
      ? `Atenção: essa credencial está marcada como ${credential.status} e o Ravi não a usa. Veja o motivo em: ravi runtime credentials status ${credential.id}`
      : credential.status === "exhausted" || credential.status === "cooldown"
        ? `Ela está no pool do Claude, mas agora em ${credential.status === "exhausted" ? "limite de uso esgotado" : "pausa"}; volta a ser usada quando o limite liberar.`
        : `Ela já está no pool do Claude e vale a partir da próxima conversa, sem reiniciar o Ravi; uma conversa já aberta passa a poder usá-la quando for reaberta.${apiKeyText}`;
  const undoAfter = adopted
    ? ` Desfeito, o Ravi volta à assinatura que já usava (${adopted.label}).`
    : poolWasEmpty && !existing
      ? " Esta é a primeira credencial do pool do Claude: desativada, o Ravi não volta sozinho ao login que usava antes, e as conversas do Claude ficam sem credencial até outra ser conectada."
      : "";
  const undo = `Guardado em ${plan.slot}. Para desfazer: ravi runtime credentials disable ${credential.id} e ravi runtime env unset ${plan.slot}; o Ravi só esquece o código depois de ravi daemon restart.${undoAfter}`;
  return {
    outcome: existing ? "already_connected" : "connected",
    kind: plan.kind,
    slot: plan.slot,
    verification,
    credential: serializeRuntimeCredential(credential, { includeBindings: true }),
    adoptedInherited: adopted ? serializeRuntimeCredential(adopted, { includeBindings: true }) : null,
    usable,
    message: `${head} ${verifiedText} ${state}\n${undo}`,
  };
}
