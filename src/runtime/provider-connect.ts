/**
 * `ravi connect claude`: one step from "I have a code that starts with sk-ant-"
 * to "the next turn uses it". Classifies the secret by prefix, proves it with
 * the provider BEFORE writing anything, stores it in its own managed `.env`
 * slot, and attaches a pool credential bound to that slot. The daemon reads the
 * slot from the managed file on each resolution (credential-resolver), so no
 * restart is needed to use it or to stop using it; no process keeps a slot in
 * its environment (`dropConnectSlots`).
 *
 * It promises nothing about other credentials: the pool picks by priority, and
 * the output says how to check the pool and how to disconnect.
 *
 * The secret only lives in memory here: it is never returned, logged, put in an
 * error message or written anywhere but the 0600 managed env file.
 */

import { createHash } from "node:crypto";
import { callerIsInstallationOwner } from "../permissions/source/owner-check.js";
import { selectRuntimeCredential } from "./credential-pool.js";
import {
  createRuntimeCredential,
  findRuntimeCredentialsBySecretRef,
  serializeRuntimeCredential,
} from "./credential-store.js";
import type { RuntimeCredentialRecord, RuntimeCredentialStatus } from "./credential-types.js";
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
  /** Whether the pool would pick this credential now: enabled and in a selectable state (not cooldown, exhausted, invalid, needs_reauth or disabled). */
  usable: boolean;
  /** Other Claude credentials the pool could pick now; 0 means disconnecting this one leaves Claude with none. */
  otherUsable: number;
  /** Plain Portuguese summary for the person at the terminal. Never contains the secret. */
  message: string;
}

/**
 * A subscription token joins at the default priority. An API key is billed per
 * token, so it joins below every default-priority credential and is picked only
 * when no subscription can serve; `ravi runtime credentials` changes that.
 */
export const CONNECT_PRIORITY: Record<ClaudeSecretKind, number> = { oauth: 0, "api-key": -10 };

export class ConnectClaudeError extends Error {
  readonly code: "SECRET_NOT_CLAUDE" | "SECRET_EMPTY" | "OWNER_REQUIRED";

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
  } catch {
    // no-cause: The fetch error can echo request headers on some runtimes; only a fixed category leaves this function.
    const timedOut = controller.signal.aborted;
    return { status: "unreachable", reason: timedOut ? "a Anthropic não respondeu em 15 s" : "falha de rede" };
  } finally {
    clearTimeout(timer);
  }
}

/** The pool states the selector skips (credential-pool INELIGIBLE_STATUSES). */
const UNSELECTABLE = new Set<RuntimeCredentialStatus>(["cooldown", "exhausted", "invalid", "needs_reauth", "disabled"]);

/**
 * Only the installation owner connects a credential (permissions/source/owner-check): at the host terminal that
 * is the local operator, with no turn and no agent. `@CliOnly` already keeps the command off the gateway; this is
 * the same check on the mutation itself, before the code is read or anything is written.
 */
export function assertConnectOwner(): void {
  if (!callerIsInstallationOwner()) {
    throw new ConnectClaudeError(
      "OWNER_REQUIRED",
      "Só o dono desta instalação do Ravi conecta uma credencial, no terminal do computador onde o Ravi roda.",
    );
  }
}

/** The credential already bound to this slot, looked up by exact reference (no page limit). */
function findConnectedCredential(slot: string): RuntimeCredentialRecord | null {
  return findRuntimeCredentialsBySecretRef(`env:${slot}`).find((item) => item.runtimeProvider === "claude") ?? null;
}

/** Claude credentials, other than `exceptId`, that the selector would accept now (state only; no secret is read). */
function countOtherUsable(exceptId: string): number {
  return selectRuntimeCredential({ runtimeProvider: "claude", upstreamProvider: "anthropic" }).candidates.filter(
    (item) => item.id !== exceptId,
  ).length;
}

export async function connectClaude(
  input: { secret: string; verify?: boolean },
  deps: ConnectClaudeDeps = {},
): Promise<ConnectClaudeResult> {
  assertConnectOwner();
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
      usable: false,
      otherUsable: 0,
      message: `A Anthropic recusou esse código (HTTP ${verification.httpStatus}). Nada foi gravado. Confira se copiou o código inteiro e se ele não foi revogado.`,
    };
  }

  const env = deps.env ?? process.env;
  const existing = findConnectedCredential(plan.slot);
  // The file first, then the pool: a failed write leaves the pool as it was. Write (or rewrite) the slot even
  // when the credential exists, so an interrupted earlier run or a lost .env line is completed by running again.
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

  const usable = credential.enabled && !UNSELECTABLE.has(credential.status);
  const otherUsable = countOtherUsable(credential.id);
  const kindText = plan.kind === "oauth" ? "assinatura do Claude" : "chave da API da Anthropic";
  const verifiedText =
    verification.status === "accepted"
      ? "A Anthropic aceitou o código."
      : verification.status === "skipped"
        ? "Não verifiquei o código com a Anthropic (--skip-verify)."
        : `Não consegui verificar com a Anthropic agora (${verification.reason}); o código foi gravado e será testado no primeiro uso.`;
  const head = existing
    ? `Esse código já estava conectado (${credential.label}, ${credential.id}).`
    : `Conectado: ${kindText} (${credential.label}, ${credential.id}).`;
  const state = !credential.enabled
    ? `Atenção: essa credencial está desativada e o Ravi não a usa. Para voltar a usar: ravi runtime credentials enable ${credential.id}`
    : usable
      ? "Ela está no pool do Claude a partir da próxima conversa, sem reiniciar o Ravi; uma conversa já aberta passa a poder usá-la quando for reaberta."
      : credential.status === "exhausted" || credential.status === "cooldown"
        ? `Ela está no pool do Claude, mas agora em ${credential.status === "exhausted" ? "limite de uso esgotado" : "pausa"} e o Ravi não a escolhe; volta quando o limite liberar.`
        : `Atenção: essa credencial está marcada como ${credential.status} e o Ravi não a usa. Veja o motivo em: ravi runtime credentials status ${credential.id}`;
  const order = `Ordem de uso: o Ravi escolhe pela prioridade do pool do Claude (assinatura entra com ${CONNECT_PRIORITY.oauth}; chave de API com ${CONNECT_PRIORITY["api-key"]}, por ser cobrada por uso). Uma credencial que o Ravi usava fora do pool (como CLAUDE_CODE_OAUTH_TOKEN) só é usada se estiver nessa lista. Confira com: ravi runtime credentials status`;
  const after =
    otherUsable > 0
      ? `Depois disso o pool do Claude ainda tem ${otherUsable} credencial(is) utilizável(is).`
      : `Depois disso não resta credencial utilizável no pool do Claude e as conversas do Claude não começam. Para restaurar: ravi connect claude (cole este código de novo) e ravi runtime credentials enable ${credential.id}`;
  const disconnect = `Para desconectar (vale na hora, sem reiniciar): ravi runtime credentials disable ${credential.id} e depois ravi runtime env unset ${plan.slot}. ${after}`;
  return {
    outcome: existing ? "already_connected" : "connected",
    kind: plan.kind,
    slot: plan.slot,
    verification,
    credential: serializeRuntimeCredential(credential, { includeBindings: true }),
    usable,
    otherUsable,
    message: `${head} ${verifiedText} ${state}\n${order}\n${disconnect}`,
  };
}
