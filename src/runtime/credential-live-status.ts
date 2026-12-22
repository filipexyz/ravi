/**
 * Live account usage for pool credentials (`ravi runtime credentials usage`).
 *
 * The pool only knows what the runtime learned from its own failures (a 429
 * stamps `resetAt`, nothing else). This module asks the provider itself, on
 * demand, how much of each usage window is spent and when it resets. Today
 * only Claude subscription tokens are read (a fixed HTTPS endpoint); Codex
 * answers `unsupported` until its reader is rebuilt (see the backlog).
 *
 * Rules this module keeps:
 * - It never starts a turn, never spends model quota and never changes pool
 *   state. It does use the stored credential against the provider's account
 *   endpoint, which is why the command that calls it is declared high risk.
 * - A read that failed, or whose answer has a shape this module does not know,
 *   is an error state. It is never reported as zero usage and never as healthy.
 * - No secret leaves it. Tokens are read from the same place the resolver reads
 *   them (`env:` bindings) and only sent to the provider's own account endpoint.
 * - Never on the turn dispatch path: the only caller is an operator command.
 *   Results are cached briefly and a provider rate limit is honored by caching
 *   the error until the provider says to retry.
 */

import { z } from "zod";
import { classifyAnthropicSecretShape } from "./credential-secret-shape.js";
import type { RuntimeCredentialRecord } from "./credential-types.js";

export type RuntimeCredentialLiveErrorCode =
  | "unsupported"
  | "disabled"
  | "secret_unavailable"
  | "provider_rate_limited"
  | "provider_auth_rejected"
  | "provider_error"
  | "unknown_shape"
  | "timeout";

export interface RuntimeCredentialLiveWindow {
  /** Provider's window name, e.g. `five_hour`, `seven_day`. */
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
  /** Whether the provider currently allows ordinary use; null when it did not say or a window is unknown. */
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

export type ProviderHttpResult = { status: number; body: unknown; retryAfterSeconds: number | null };

export interface RuntimeCredentialLiveDeps {
  env?: Record<string, string | undefined>;
  now?: () => number;
  timeoutMs?: number;
  /** Epoch ms after which credentials not yet probed are reported as `timeout` without a call. */
  deadlineAt?: number;
  fetchClaudeUsage?: (input: { token: string; timeoutMs: number; signal: AbortSignal }) => Promise<ProviderHttpResult>;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const CACHE_TTL_MS = 60_000;
const MAX_RATE_LIMIT_CACHE_MS = 60 * 60_000;
const CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
/** Largest epoch milliseconds a JavaScript Date can hold (±100 million days). */
const MAX_DATE_MS = 8.64e15;

const ISO_INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/;

/**
 * An ISO 8601 instant with an explicit offset and a real calendar date: other
 * strings the JavaScript parser accepts ("March 1, 2027", "2027-02-30") are not
 * reset times.
 */
export function parseIsoInstantMs(value: string): number | null {
  const match = ISO_INSTANT.exec(value);
  if (!match) return null;
  const [, y, mo, d, h, mi, sec] = match;
  const year = Number(y);
  const month = Number(mo);
  const day = Number(d);
  if (month < 1 || month > 12 || Number(h) > 23 || Number(mi) > 59 || Number(sec ?? "0") > 59) return null;
  const calendar = new Date(0);
  // setUTCFullYear keeps years 0–99 as written (Date.UTC would move them to 1900–1999).
  calendar.setUTCFullYear(year, month - 1, day);
  if (calendar.getUTCFullYear() !== year || calendar.getUTCMonth() !== month - 1 || calendar.getUTCDate() !== day) {
    return null;
  }
  const ms = Date.parse(value);
  return Number.isFinite(ms) && Math.abs(ms) <= MAX_DATE_MS ? ms : null;
}

// ============================================================
// Provider answer schemas: the ONE validation of each answer.
//
// Every provider answer is parsed against a strict schema (allowlist: an
// unknown key, a missing required key, a wrong type or a value out of range
// fails the whole answer) BEFORE any field is read. The mappers below read only
// the parsed object; an answer that does not match is `unknown_shape` with no
// windows, no credits and no permission. Fields this reader never reads are
// declared too (as "any JSON" when the provider gives them no fixed form), so
// the allowlist stays exact.
// ============================================================

const percentSchema = z.number().min(0).max(100);

// Claude usage endpoint (undocumented): the window keys Claude Code itself knows.
const CLAUDE_WINDOWS = [
  ["five_hour", 300],
  ["seven_day", 10_080],
  ["seven_day_oauth_apps", 10_080],
  ["seven_day_opus", 10_080],
  ["seven_day_sonnet", 10_080],
  ["seven_day_overage_included", 10_080],
  ["seven_day_omelette", 10_080],
  ["seven_day_cowork", 10_080],
] as const;
const isoInstantSchema = z.string().refine((value) => parseIsoInstantMs(value) !== null);
const claudeWindowSchema = z
  .strictObject({ utilization: percentSchema.nullable(), resets_at: isoInstantSchema.nullable().optional() })
  // No utilization is only valid for a window the account has not started (no reset either).
  .refine((window) => window.utilization !== null || window.resets_at == null);
const claudeUsageSchema = z.strictObject({
  ...Object.fromEntries(CLAUDE_WINDOWS.map(([name]) => [name, claudeWindowSchema.nullable().optional()])),
  // Never read: the extra-usage (overage) block.
  extra_usage: z.unknown().optional(),
}) as z.ZodType<Partial<Record<(typeof CLAUDE_WINDOWS)[number][0], z.infer<typeof claudeWindowSchema> | null>>>;

/**
 * Names where an answer left its schema: the issue kind and the field path.
 * The schema is a strict allowlist with fixed keys, so a path holds only
 * declared names; an undeclared key is reported without its name.
 */
function describeShapeIssue(error: z.ZodError): string {
  const issue = error.issues[0];
  if (!issue) return "unknown";
  const path = issue.path.map((segment) => (typeof segment === "number" ? `[${segment}]` : String(segment))).join(".");
  const what = issue.code === "unrecognized_keys" ? "an undeclared key" : issue.code.replaceAll("_", " ");
  return path ? `${what} at ${path}` : what;
}

/**
 * Error states decided before any provider call (no reader, wrong secret shape,
 * unset variable): cheap to recompute and never cached, so fixing the cause
 * shows at once. An error the provider itself returned is cached like any answer.
 */
const decidedLocally = new WeakSet<RuntimeCredentialLiveStatus>();

const cache = new Map<string, { value: RuntimeCredentialLiveStatus; expiresAt: number }>();

export function clearRuntimeCredentialLiveStatusCache(): void {
  cache.clear();
}

/** The cache entry follows the secret source, not only the id: rebinding a credential reads it again. */
function cacheKey(credential: RuntimeCredentialRecord): string {
  const bindings = credential.bindings
    .map((binding) => `${binding.targetKind}:${binding.targetName}=${binding.secretRef}`)
    .sort()
    .join(",");
  return [credential.id, credential.fingerprint ?? "", credential.authProfileRef ?? "", bindings].join("|");
}

export async function readRuntimeCredentialLiveStatus(
  credential: RuntimeCredentialRecord,
  deps: RuntimeCredentialLiveDeps = {},
): Promise<RuntimeCredentialLiveStatus> {
  const now = deps.now ?? Date.now;
  if (!credential.enabled) {
    return errorStatus(credential, now(), "disabled", "the credential is disabled; it was not probed", false);
  }
  const key = cacheKey(credential);
  const cached = cache.get(key);
  if (cached && cached.expiresAt > now()) return cached.value;

  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  let value: RuntimeCredentialLiveStatus;
  try {
    value = await withTimeout(probe(credential, deps, now, timeoutMs, controller.signal), timeoutMs, () => {
      controller.abort();
      return errorStatus(credential, now(), "timeout", `the provider did not answer within ${timeoutMs} ms`, true);
    });
  } catch (error) {
    // The fetch carries its own timer too: when that one fires first the
    // read still ran out of time, which is a `timeout`, not a provider error.
    value = isTimeoutError(error)
      ? errorStatus(credential, now(), "timeout", `the provider did not answer within ${timeoutMs} ms`, true)
      : errorStatus(credential, now(), "provider_error", describeError(error), true);
  } finally {
    // A probe that finished first still releases whatever it left running.
    controller.abort();
  }

  if (decidedLocally.has(value)) return value;
  const ttl =
    value.error?.code === "provider_rate_limited" && value.error.retryAfterMs
      ? Math.min(Math.max(value.error.retryAfterMs, CACHE_TTL_MS), MAX_RATE_LIMIT_CACHE_MS)
      : CACHE_TTL_MS;
  cache.set(key, { value, expiresAt: now() + ttl });
  return value;
}

export async function readRuntimeCredentialLiveStatuses(
  credentials: RuntimeCredentialRecord[],
  deps: RuntimeCredentialLiveDeps = {},
): Promise<RuntimeCredentialLiveStatus[]> {
  const now = deps.now ?? Date.now;
  const results: RuntimeCredentialLiveStatus[] = [];
  const concurrency = 4;
  for (let i = 0; i < credentials.length; i += concurrency) {
    const batch = credentials.slice(i, i + concurrency);
    if (deps.deadlineAt !== undefined && now() >= deps.deadlineAt) {
      // Out of time for the whole command: say so per credential instead of answering late.
      for (const credential of batch) {
        results.push(
          credential.enabled
            ? errorStatus(
                credential,
                now(),
                "timeout",
                "not probed: the command ran out of time before reaching this credential",
                true,
              )
            : await readRuntimeCredentialLiveStatus(credential, deps),
        );
      }
      continue;
    }
    results.push(...(await Promise.all(batch.map((credential) => readRuntimeCredentialLiveStatus(credential, deps)))));
  }
  return results;
}

async function probe(
  credential: RuntimeCredentialRecord,
  deps: RuntimeCredentialLiveDeps,
  now: () => number,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<RuntimeCredentialLiveStatus> {
  const env = deps.env ?? process.env;
  if (credential.runtimeProvider === "codex") {
    // The Codex reader (JSON-RPC to a local app-server) was taken out of this
    // command until it can be rebuilt with one request per connection.
    return localErrorStatus(
      credential,
      now(),
      "unsupported",
      "a leitura de uso do Codex ainda não está disponível",
      false,
    );
  }
  if (credential.runtimeProvider === "claude") return probeClaude(credential, deps, env, now, timeoutMs, signal);
  return localErrorStatus(
    credential,
    now(),
    "unsupported",
    `no live account reader for provider ${credential.runtimeProvider}`,
    false,
  );
}

/** The binding the Claude runtime reads its token from; another env binding only when that one is absent. */
function claudeTokenBinding(credential: RuntimeCredentialRecord) {
  const envBindings = credential.bindings.filter(
    (binding) => binding.targetKind === "env" && binding.sourceKind === "env" && binding.secretRef.startsWith("env:"),
  );
  return envBindings.find((binding) => binding.targetName === "CLAUDE_CODE_OAUTH_TOKEN") ?? envBindings[0] ?? null;
}

async function probeClaude(
  credential: RuntimeCredentialRecord,
  deps: RuntimeCredentialLiveDeps,
  env: Record<string, string | undefined>,
  now: () => number,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<RuntimeCredentialLiveStatus> {
  const envBinding = claudeTokenBinding(credential);
  if (!envBinding) {
    return localErrorStatus(
      credential,
      now(),
      "unsupported",
      "only Claude credentials bound to an environment token can be read live; a local login profile cannot",
      false,
    );
  }
  const token = env[envBinding.secretRef.slice("env:".length)]?.trim();
  if (!token) {
    return localErrorStatus(
      credential,
      now(),
      "secret_unavailable",
      "the environment variable this credential points to is not set in the process running the command",
      false,
    );
  }
  if (classifyAnthropicSecretShape(token) !== "oauth") {
    return localErrorStatus(
      credential,
      now(),
      "unsupported",
      "only subscription (OAuth) tokens have a usage window; an API key is billed per use",
      false,
    );
  }
  const fetcher = deps.fetchClaudeUsage ?? fetchClaudeUsageFromApi;
  const response = await fetcher({ token, timeoutMs, signal });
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
  if (response.status >= 300 && response.status < 400) {
    return errorStatus(
      credential,
      checkedAt,
      "provider_error",
      `o provedor pediu um redirecionamento (status ${response.status}); a leitura não o seguiu e o token não foi enviado a outro endereço`,
      false,
    );
  }
  if (response.status !== 200) {
    return errorStatus(
      credential,
      checkedAt,
      "provider_error",
      `the provider answered with status ${response.status}`,
      response.status >= 500,
    );
  }
  // Zod drops an own `__proto__` key before it checks for undeclared keys (zod
  // 4.4.3, schemas.js:769 and :1496), so the allowlist would not see it: any
  // such key anywhere in the answer fails it first.
  if (hasReservedKey(response.body)) {
    return errorStatus(
      credential,
      checkedAt,
      "unknown_shape",
      "the provider answered usage in a shape this reader does not know (a reserved key)",
      false,
    );
  }
  const parsed = claudeUsageSchema.safeParse(response.body);
  if (!parsed.success) {
    return errorStatus(
      credential,
      checkedAt,
      "unknown_shape",
      `the provider answered usage in a shape this reader does not know (${describeShapeIssue(parsed.error)})`,
      false,
    );
  }
  // From here on only the parsed object is read, in the fixed window order.
  const windows: RuntimeCredentialLiveWindow[] = [];
  for (const [name, minutes] of CLAUDE_WINDOWS) {
    const window = parsed.data[name];
    // A window the account has not started (no utilization, no reset) carries no usage.
    if (!window || window.utilization === null) continue;
    const resetAt = window.resets_at == null ? null : parseIsoInstantMs(window.resets_at);
    windows.push({ name, usedPercent: window.utilization, windowMinutes: minutes, resetAt });
  }
  if (windows.length === 0) {
    // An empty object or only windows not started: not an answer, and certainly not "nothing used".
    return errorStatus(
      credential,
      checkedAt,
      "unknown_shape",
      "the provider answered without a usage window this reader knows",
      false,
    );
  }
  const exhausted = windows.some((window) => window.usedPercent !== null && window.usedPercent >= 100);
  return {
    ...baseStatus(credential, checkedAt),
    windows,
    // Claude does not say whether use is allowed: this is derived from the windows,
    // every one of which was read. One exhausted window blocks use.
    usageAllowed: !exhausted,
    limitReached: exhausted ? "rate_limit_reached" : null,
  };
}

/** The only field of a 403 body this reader uses: the error code that tells an inference-only token apart. */
const claudeScopeErrorSchema = z.object({ error: z.object({ details: z.object({ error_code: z.string() }) }) });

function claudeErrorCode(body: unknown): string | null {
  if (hasReservedKey(body)) return null;
  const parsed = claudeScopeErrorSchema.safeParse(body);
  return parsed.success ? parsed.data.error.details.error_code : null;
}

/** Deepest object the reserved-key guard inspects; an answer nested deeper is refused whole. */
const MAX_ANSWER_DEPTH = 32;

/**
 * True when an own `__proto__` key appears anywhere in the answer (JSON.parse
 * keeps it as an own property), or when an object sits deeper than
 * MAX_ANSWER_DEPTH (the root is depth 0): what the guard cannot inspect is
 * treated as reserved, never as clean.
 */
function hasReservedKey(value: unknown, depth = 0): boolean {
  if (value === null || typeof value !== "object") return false;
  if (depth > MAX_ANSWER_DEPTH) return true;
  if (Object.hasOwn(value, "__proto__")) return true;
  for (const child of Object.values(value)) {
    if (hasReservedKey(child, depth + 1)) return true;
  }
  return false;
}

/**
 * The only request that carries the token. A redirect is never followed
 * (`redirect: "manual"`): the token goes to the fixed usage URL and nowhere
 * else, and a 3xx answer comes back as a provider error. `url` exists for
 * tests only; production always uses CLAUDE_USAGE_URL.
 */
export async function fetchClaudeUsageFromApi(input: {
  token: string;
  timeoutMs: number;
  signal: AbortSignal;
  url?: string;
}): Promise<ProviderHttpResult> {
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(input.timeoutMs)]);
  const response = await fetch(input.url ?? CLAUDE_USAGE_URL, {
    headers: {
      authorization: `Bearer ${input.token}`,
      "anthropic-beta": "oauth-2025-04-20",
    },
    redirect: "manual",
    signal,
  });
  if (response.status >= 300 && response.status < 400) {
    // Not followed and not read: the body of a redirect is not a usage answer.
    await response.body?.cancel();
    return { status: response.status, body: null, retryAfterSeconds: null };
  }
  const retryAfterSeconds = parseRetryAfterSeconds(response.headers.get("retry-after"));
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    // no-cause: a non-JSON body maps to an error state (status or unknown_shape) in mapClaudeUsage;
    // a body cut by the deadline is a timeout instead, so the abort is rethrown first.
    signal.throwIfAborted();
    body = null;
  }
  return { status: response.status, body, retryAfterSeconds };
}

/**
 * `Retry-After` in seconds, or null when the header is missing, empty or not a
 * number of seconds (an HTTP date is left to the default cache). A missing
 * header must not read as "retry now".
 */
export function parseRetryAfterSeconds(header: string | null): number | null {
  const value = header?.trim();
  if (!value || !/^\d+$/.test(value)) return null;
  const seconds = Number(value);
  // A wait whose milliseconds are not a safe integer is unusable (and would print as Infinity).
  return Number.isSafeInteger(seconds * 1000) ? seconds : null;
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

function localErrorStatus(
  credential: RuntimeCredentialRecord,
  checkedAt: number,
  code: RuntimeCredentialLiveErrorCode,
  message: string,
  retryable: boolean,
): RuntimeCredentialLiveStatus {
  const status = errorStatus(credential, checkedAt, code, message, retryable);
  decidedLocally.add(status);
  return status;
}

function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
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

/**
 * Removes anything shaped like a credential from text that leaves this module:
 * provider keys (`sk-…`), bearer values, JWTs and long opaque tokens.
 */
export function redact(message: string): string {
  return message
    .replace(/\bBearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, "[redacted]")
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, "[redacted]")
    .replace(/\b[A-Za-z0-9_\-+/=]{40,}/g, "[redacted]")
    .slice(0, 300);
}

function describeError(error: unknown): string {
  return redact(error instanceof Error ? error.message : String(error));
}
