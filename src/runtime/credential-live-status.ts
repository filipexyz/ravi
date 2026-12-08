/**
 * Live account status for pool credentials.
 *
 * The pool only knows what the runtime learned from its own failures (a 429
 * stamps `resetAt`, nothing else). This module asks the provider itself, on
 * demand, what the account behind a credential looks like: which account and
 * plan, how much of each usage window is spent and when it resets.
 *
 * Rules this module keeps:
 * - Read only. It never starts a turn, never spends model quota and never
 *   changes pool state. A probe that fails is reported as an error state, never
 *   as zero usage and never as healthy.
 * - No secret leaves it. Tokens are read from the same place the resolver reads
 *   them (`env:` bindings) and only sent to the provider's own account endpoint.
 *   E-mail addresses are masked before they are returned.
 * - Never on the turn dispatch path: callers are operator commands only.
 *   Results are cached briefly and a provider rate limit is honored by caching
 *   the error until the provider says to retry.
 */

import { createInterface } from "node:readline";
import type { ChildProcess } from "node:child_process";
import { buildRuntimeCredentialProfileEnv } from "./credential-profile-env.js";
import { classifyAnthropicSecretShape } from "./credential-secret-shape.js";
import { spawnProviderProcess } from "./provider-unavailable.js";
import type { RuntimeCredentialRecord } from "./credential-types.js";

export type RuntimeCredentialLiveErrorCode =
  | "unsupported"
  | "secret_unavailable"
  | "provider_rate_limited"
  | "provider_auth_rejected"
  | "provider_error"
  | "timeout";

export interface RuntimeCredentialLiveWindow {
  /** Provider's window name, e.g. `five_hour`, `seven_day`, `codex`. */
  name: string;
  usedPercent: number | null;
  windowMinutes: number | null;
  /** Epoch milliseconds when the window resets, or null when the provider did not say. */
  resetAt: number | null;
}

export interface RuntimeCredentialLiveStatus {
  credentialId: string;
  label: string;
  provider: string;
  source: "provider-live";
  checkedAt: number;
  account: { type: string | null; email: string | null } | null;
  plan: string | null;
  windows: RuntimeCredentialLiveWindow[];
  /** Whether the provider currently allows ordinary use, when it says so. */
  usageAllowed: boolean | null;
  limitReached: string | null;
  credits: { hasCredits: boolean; unlimited: boolean; balance: string | null } | null;
  error: {
    code: RuntimeCredentialLiveErrorCode;
    message: string;
    retryable: boolean;
    retryAfterMs: number | null;
  } | null;
}

export interface CodexAccountSnapshot {
  account?: unknown;
  rateLimits?: unknown;
}

export type ProviderHttpResult = { status: number; body: unknown; retryAfterSeconds: number | null };

export interface RuntimeCredentialLiveDeps {
  env?: Record<string, string | undefined>;
  now?: () => number;
  timeoutMs?: number;
  readCodexAccount?: (input: { env: Record<string, string>; timeoutMs: number }) => Promise<CodexAccountSnapshot>;
  fetchClaudeUsage?: (input: { token: string; timeoutMs: number }) => Promise<ProviderHttpResult>;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const CACHE_TTL_MS = 60_000;
const MAX_RATE_LIMIT_CACHE_MS = 60 * 60_000;
const CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";

const cache = new Map<string, { value: RuntimeCredentialLiveStatus; expiresAt: number }>();

export function clearRuntimeCredentialLiveStatusCache(): void {
  cache.clear();
}

export async function readRuntimeCredentialLiveStatus(
  credential: RuntimeCredentialRecord,
  deps: RuntimeCredentialLiveDeps = {},
): Promise<RuntimeCredentialLiveStatus> {
  const now = deps.now ?? Date.now;
  const cached = cache.get(credential.id);
  if (cached && cached.expiresAt > now()) return cached.value;

  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let value: RuntimeCredentialLiveStatus;
  try {
    value = await withTimeout(probe(credential, deps, now, timeoutMs), timeoutMs, () =>
      errorStatus(credential, now(), "timeout", `the provider did not answer within ${timeoutMs} ms`, true),
    );
  } catch (error) {
    value = errorStatus(credential, now(), "provider_error", describeError(error), true);
  }

  const ttl =
    value.error?.code === "provider_rate_limited" && value.error.retryAfterMs
      ? Math.min(Math.max(value.error.retryAfterMs, CACHE_TTL_MS), MAX_RATE_LIMIT_CACHE_MS)
      : CACHE_TTL_MS;
  cache.set(credential.id, { value, expiresAt: now() + ttl });
  return value;
}

export async function readRuntimeCredentialLiveStatuses(
  credentials: RuntimeCredentialRecord[],
  deps: RuntimeCredentialLiveDeps = {},
): Promise<RuntimeCredentialLiveStatus[]> {
  const results: RuntimeCredentialLiveStatus[] = [];
  const concurrency = 4;
  for (let i = 0; i < credentials.length; i += concurrency) {
    const batch = credentials.slice(i, i + concurrency);
    results.push(...(await Promise.all(batch.map((credential) => readRuntimeCredentialLiveStatus(credential, deps)))));
  }
  return results;
}

async function probe(
  credential: RuntimeCredentialRecord,
  deps: RuntimeCredentialLiveDeps,
  now: () => number,
  timeoutMs: number,
): Promise<RuntimeCredentialLiveStatus> {
  const env = deps.env ?? process.env;
  if (credential.runtimeProvider === "codex") return probeCodex(credential, deps, env, now, timeoutMs);
  if (credential.runtimeProvider === "claude") return probeClaude(credential, deps, env, now, timeoutMs);
  return errorStatus(
    credential,
    now(),
    "unsupported",
    `no live account reader for provider ${credential.runtimeProvider}`,
    false,
  );
}

async function probeCodex(
  credential: RuntimeCredentialRecord,
  deps: RuntimeCredentialLiveDeps,
  env: Record<string, string | undefined>,
  now: () => number,
  timeoutMs: number,
): Promise<RuntimeCredentialLiveStatus> {
  const profileEnv = buildRuntimeCredentialProfileEnv("codex", credential);
  if (!profileEnv?.CODEX_HOME) {
    return errorStatus(
      credential,
      now(),
      "unsupported",
      "only Codex login profiles report account usage; an API key does not expose a usage window",
      false,
    );
  }
  const childEnv: Record<string, string> = { CODEX_HOME: profileEnv.CODEX_HOME };
  if (env.PATH) childEnv.PATH = env.PATH;
  if (env.HOME) childEnv.HOME = env.HOME;
  const reader = deps.readCodexAccount ?? readCodexAccountFromAppServer;
  const snapshot = await reader({ env: childEnv, timeoutMs });
  return mapCodexSnapshot(credential, snapshot, now());
}

export function mapCodexSnapshot(
  credential: RuntimeCredentialRecord,
  snapshot: CodexAccountSnapshot,
  checkedAt: number,
): RuntimeCredentialLiveStatus {
  const accountRoot = asRecord(snapshot.account);
  const account = asRecord(accountRoot?.account);
  const limits = asRecord(snapshot.rateLimits);
  const rate = asRecord(limits?.rateLimits);
  if (!account && !rate) {
    return errorStatus(credential, checkedAt, "provider_error", "the Codex app-server returned no account data", true);
  }
  const windows: RuntimeCredentialLiveWindow[] = [];
  const limitName = asString(rate?.limitId) ?? "codex";
  for (const [slot, suffix] of [
    ["primary", ""],
    ["secondary", ":secondary"],
  ] as const) {
    const window = asRecord(rate?.[slot]);
    if (!window) continue;
    windows.push({
      name: `${limitName}${suffix}`,
      usedPercent: asNumber(window.usedPercent),
      windowMinutes: asNumber(window.windowDurationMins),
      resetAt: secondsToMs(asNumber(window.resetsAt)),
    });
  }
  const credits = asRecord(rate?.credits);
  return {
    ...baseStatus(credential, checkedAt),
    account: account ? { type: asString(account.type), email: maskEmail(asString(account.email)) } : null,
    plan: asString(rate?.planType) ?? asString(account?.planType),
    windows,
    usageAllowed: typeof limits?.ordinaryUsageAllowed === "boolean" ? limits.ordinaryUsageAllowed : null,
    limitReached: asString(rate?.rateLimitReachedType),
    credits: credits
      ? {
          hasCredits: credits.hasCredits === true,
          unlimited: credits.unlimited === true,
          balance: asString(credits.balance),
        }
      : null,
  };
}

async function probeClaude(
  credential: RuntimeCredentialRecord,
  deps: RuntimeCredentialLiveDeps,
  env: Record<string, string | undefined>,
  now: () => number,
  timeoutMs: number,
): Promise<RuntimeCredentialLiveStatus> {
  const envBinding = credential.bindings.find(
    (binding) => binding.targetKind === "env" && binding.sourceKind === "env" && binding.secretRef.startsWith("env:"),
  );
  if (!envBinding) {
    return errorStatus(
      credential,
      now(),
      "unsupported",
      "only Claude credentials bound to an environment token can be read live; a local login profile cannot",
      false,
    );
  }
  const token = env[envBinding.secretRef.slice("env:".length)]?.trim();
  if (!token) {
    return errorStatus(
      credential,
      now(),
      "secret_unavailable",
      "the environment variable this credential points to is not set in the process running the command",
      false,
    );
  }
  if (classifyAnthropicSecretShape(token) !== "oauth") {
    return errorStatus(
      credential,
      now(),
      "unsupported",
      "only subscription (OAuth) tokens have a usage window; an API key is billed per use",
      false,
    );
  }
  const fetcher = deps.fetchClaudeUsage ?? fetchClaudeUsageFromApi;
  const response = await fetcher({ token, timeoutMs });
  return mapClaudeUsage(credential, response, now());
}

export function mapClaudeUsage(
  credential: RuntimeCredentialRecord,
  response: ProviderHttpResult,
  checkedAt: number,
): RuntimeCredentialLiveStatus {
  if (response.status === 429) {
    const retryAfterMs = response.retryAfterSeconds !== null ? response.retryAfterSeconds * 1000 : null;
    return errorStatus(
      credential,
      checkedAt,
      "provider_rate_limited",
      "the provider is limiting usage queries for this account; try again later",
      true,
      retryAfterMs,
    );
  }
  if (response.status === 403 && claudeErrorCode(response.body) === "oauth_scope_insufficient") {
    // Long-lived tokens from `claude setup-token` carry only the inference scope;
    // the usage endpoint needs the profile scope. Not a broken token: the account
    // simply cannot be read this way, so the pool's last reset time is all we have.
    return errorStatus(
      credential,
      checkedAt,
      "unsupported",
      "this token only allows inference and cannot read account usage; the pool's last recorded reset is the only source",
      false,
    );
  }
  if (response.status === 401 || response.status === 403) {
    return errorStatus(credential, checkedAt, "provider_auth_rejected", "the provider rejected the token", false);
  }
  const body = asRecord(response.body);
  if (response.status !== 200 || !body) {
    return errorStatus(
      credential,
      checkedAt,
      "provider_error",
      `the provider answered with status ${response.status}`,
      response.status >= 500,
    );
  }
  const windows: RuntimeCredentialLiveWindow[] = [];
  const windowMinutes: Record<string, number> = { five_hour: 300, seven_day: 10_080 };
  for (const [name, raw] of Object.entries(body)) {
    const window = asRecord(raw);
    if (!window || !("utilization" in window || "resets_at" in window)) continue;
    windows.push({
      name,
      usedPercent: asNumber(window.utilization),
      windowMinutes: windowMinutes[name] ?? (name.startsWith("seven_day") ? 10_080 : null),
      resetAt: parseIsoMs(asString(window.resets_at)),
    });
  }
  const exhausted = windows.some((window) => (window.usedPercent ?? 0) >= 100);
  return {
    ...baseStatus(credential, checkedAt),
    windows,
    usageAllowed: windows.length ? !exhausted : null,
    limitReached: exhausted ? "rate_limit_reached" : null,
  };
}

function claudeErrorCode(body: unknown): string | null {
  const error = asRecord(asRecord(body)?.error);
  return asString(asRecord(error?.details)?.error_code);
}

async function fetchClaudeUsageFromApi(input: { token: string; timeoutMs: number }): Promise<ProviderHttpResult> {
  const response = await fetch(CLAUDE_USAGE_URL, {
    headers: {
      authorization: `Bearer ${input.token}`,
      "anthropic-beta": "oauth-2025-04-20",
    },
    signal: AbortSignal.timeout(input.timeoutMs),
  });
  const retryAfter = Number(response.headers.get("retry-after"));
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    // no-cause: a non-JSON body is reported through the HTTP status that mapClaudeUsage turns into an error state.
    body = null;
  }
  return { status: response.status, body, retryAfterSeconds: Number.isFinite(retryAfter) ? retryAfter : null };
}

async function readCodexAccountFromAppServer(input: {
  env: Record<string, string>;
  timeoutMs: number;
}): Promise<CodexAccountSnapshot> {
  const child: ChildProcess = spawnProviderProcess("codex", "codex", ["app-server"], {
    env: input.env,
    stdio: ["pipe", "pipe", "ignore"],
  });
  const pending = new Map<number, (message: Record<string, unknown>) => void>();
  const lines = createInterface({ input: child.stdout! });
  lines.on("line", (line) => {
    let message: Record<string, unknown> | null = null;
    try {
      message = asRecord(JSON.parse(line));
    } catch {
      // no-cause: the app-server also prints non-JSON log lines; skipping one is not an error.
      return;
    }
    const id = typeof message?.id === "number" ? message.id : null;
    if (id !== null && pending.has(id)) {
      pending.get(id)!(message!);
      pending.delete(id);
    }
  });
  let nextId = 1;
  const request = (method: string, params?: unknown) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const id = nextId++;
      pending.set(id, resolve);
      child.stdin!.write(
        `${JSON.stringify(params === undefined ? { id, method } : { id, method, params })}\n`,
        (err) => {
          if (err) reject(err);
        },
      );
    });
  try {
    await request("initialize", { clientInfo: { name: "ravi-credentials-status", version: "1" } });
    child.stdin!.write(`${JSON.stringify({ method: "initialized" })}\n`);
    const account = await request("account/read", {});
    const rateLimits = await request("account/rateLimits/read");
    return { account: account.result, rateLimits: rateLimits.result };
  } finally {
    lines.close();
    child.kill("SIGTERM");
  }
}

function baseStatus(credential: RuntimeCredentialRecord, checkedAt: number): RuntimeCredentialLiveStatus {
  return {
    credentialId: credential.id,
    label: credential.label,
    provider: credential.runtimeProvider,
    source: "provider-live",
    checkedAt,
    account: null,
    plan: null,
    windows: [],
    usageAllowed: null,
    limitReached: null,
    credits: null,
    error: null,
  };
}

function errorStatus(
  credential: RuntimeCredentialRecord,
  checkedAt: number,
  code: RuntimeCredentialLiveErrorCode,
  message: string,
  retryable: boolean,
  retryAfterMs: number | null = null,
): RuntimeCredentialLiveStatus {
  return { ...baseStatus(credential, checkedAt), error: { code, message, retryable, retryAfterMs } };
}

async function withTimeout<T>(promise: Promise<T>, ms: number, onTimeout: () => T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(onTimeout()), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Keeps the first two characters of the local part and the whole domain. */
export function maskEmail(value: string | null): string | null {
  if (!value) return null;
  const at = value.indexOf("@");
  if (at <= 0) return "***";
  return `${value.slice(0, Math.min(2, at))}***${value.slice(at)}`;
}

function describeError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/sk-[A-Za-z0-9_-]{8,}/g, "[redacted]").slice(0, 300);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function secondsToMs(value: number | null): number | null {
  return value === null ? null : value * 1000;
}

function parseIsoMs(value: string | null): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}
