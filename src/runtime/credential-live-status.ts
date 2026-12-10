/**
 * Live account usage for pool credentials (`ravi runtime credentials usage`).
 *
 * The pool only knows what the runtime learned from its own failures (a 429
 * stamps `resetAt`, nothing else). This module asks the provider itself, on
 * demand, what the account behind a credential looks like: which account and
 * plan, how much of each usage window is spent and when it resets.
 *
 * Rules this module keeps:
 * - It never starts a turn, never spends model quota and never changes pool
 *   state. It does use the stored credential against the provider's account
 *   endpoint, which is why the command that calls it is declared high risk.
 * - A read that failed, or whose answer has a shape this module does not know,
 *   is an error state. It is never reported as zero usage and never as healthy.
 * - No secret leaves it. Tokens are read from the same place the resolver reads
 *   them (`env:` bindings) and only sent to the provider's own account endpoint.
 *   E-mail addresses are masked before they are returned.
 * - Never on the turn dispatch path: the only caller is an operator command.
 *   Results are cached briefly and a provider rate limit is honored by caching
 *   the error until the provider says to retry.
 * - A probe that runs out of time kills what it started: the Codex app-server
 *   child and its process group get SIGTERM and then SIGKILL.
 */

import { createInterface } from "node:readline";
import type { ChildProcess } from "node:child_process";
import { buildRuntimeCredentialProfileEnv } from "./credential-profile-env.js";
import { classifyAnthropicSecretShape } from "./credential-secret-shape.js";
import { spawnProviderProcess } from "./provider-unavailable.js";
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

/** A JSON-RPC error the app-server returned instead of a result. */
export interface CodexRpcError {
  code: number | null;
  message: string;
}

export interface CodexAccountSnapshot {
  account?: unknown;
  rateLimits?: unknown;
  accountError?: CodexRpcError | null;
  rateLimitsError?: CodexRpcError | null;
}

export type ProviderHttpResult = { status: number; body: unknown; retryAfterSeconds: number | null };

export interface CodexAppServerInput {
  env: Record<string, string>;
  timeoutMs: number;
  /** Aborted when the probe runs out of time; the reader must stop and kill its child. */
  signal: AbortSignal;
}

export interface RuntimeCredentialLiveDeps {
  env?: Record<string, string | undefined>;
  now?: () => number;
  timeoutMs?: number;
  /** Epoch ms after which credentials not yet probed are reported as `timeout` without a call. */
  deadlineAt?: number;
  readCodexAccount?: (input: CodexAppServerInput) => Promise<CodexAccountSnapshot>;
  fetchClaudeUsage?: (input: { token: string; timeoutMs: number; signal: AbortSignal }) => Promise<ProviderHttpResult>;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const CACHE_TTL_MS = 60_000;
const MAX_RATE_LIMIT_CACHE_MS = 60 * 60_000;
const KILL_GRACE_MS = 2_000;
const CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
/**
 * Claude usage windows this reader knows, plus the `seven_day_*` family. Any
 * other key in the answer is ignored, never counted. A Map, not an object
 * literal: an inherited name such as `toString` must not look like a window.
 */
const CLAUDE_WINDOW_MINUTES = new Map<string, number>([
  ["five_hour", 300],
  ["seven_day", 10_080],
]);

/** `seven_day_*` keys are shown as window names, so only a short lowercase suffix counts; any other key is ignored. */
const SEVEN_DAY_FAMILY = /^seven_day_[a-z0-9_]{1,40}$/;

function claudeWindowMinutes(name: string): number | null {
  return CLAUDE_WINDOW_MINUTES.get(name) ?? (SEVEN_DAY_FAMILY.test(name) ? 10_080 : null);
}

/**
 * Marks an answer that carries usage fields in a shape this reader does not
 * know. One such field makes the whole read `unknown_shape`: a half-read answer
 * would let the operator trust a percentage or a permission that was guessed.
 */
interface ShapeCheck {
  invalid: string | null;
}

function rejectShape(check: ShapeCheck, reason: string): null {
  check.invalid ??= reason;
  return null;
}

/** A used percentage the provider sent: a finite number from 0 to 100. Anything else is an unknown shape. */
function readPercent(value: unknown, field: string, check: ShapeCheck): number | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 100) {
    return rejectShape(check, `${field} is not a percentage from 0 to 100`);
  }
  return value;
}

/** An optional positive number (minutes, epoch seconds). Absent or null is null; any other value is an unknown shape. */
function readOptionalPositive(value: unknown, field: string, check: ShapeCheck): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return rejectShape(check, `${field} is not a positive number`);
  }
  return value;
}

/** Largest epoch milliseconds a JavaScript Date can hold (±100 million days). */
const MAX_DATE_MS = 8.64e15;

/**
 * A reset time in epoch seconds. Absent or null is null; otherwise it must be a
 * positive number whose milliseconds a Date can hold, or the answer is an unknown
 * shape (a value like 1e20 would otherwise pass as a reading and break the text output).
 */
function readOptionalEpochSeconds(value: unknown, field: string, check: ShapeCheck): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0 || value * 1000 > MAX_DATE_MS) {
    return rejectShape(check, `${field} is not a time in epoch seconds`);
  }
  return value * 1000;
}

const ISO_INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/;

/**
 * An ISO 8601 instant with an explicit offset and a real calendar date: other
 * strings the JavaScript parser accepts ("March 1, 2027", "2027-02-30") are an
 * unknown shape, not a reset time.
 */
export function parseIsoInstantMs(value: string): number | null {
  const match = ISO_INSTANT.exec(value);
  if (!match) return null;
  const [, y, mo, d, h, mi, sec] = match;
  const year = Number(y);
  const month = Number(mo);
  const day = Number(d);
  if (month < 1 || month > 12 || Number(h) > 23 || Number(mi) > 59 || Number(sec ?? "0") > 59) return null;
  const calendar = new Date(Date.UTC(year, month - 1, day));
  if (calendar.getUTCFullYear() !== year || calendar.getUTCMonth() !== month - 1 || calendar.getUTCDate() !== day) {
    return null;
  }
  const ms = Date.parse(value);
  return Number.isFinite(ms) && Math.abs(ms) <= MAX_DATE_MS ? ms : null;
}

function readOptionalBoolean(value: unknown, field: string, check: ShapeCheck): boolean | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "boolean") return rejectShape(check, `${field} is not a boolean`);
  return value;
}

/**
 * Provider strings that reach the output (limit ids, plan, limit-reached type,
 * account type) are short identifiers: no spaces, no line breaks, no free text.
 * Anything else is an unknown shape, so a crafted value cannot fake lines in the
 * text output or carry free text into it.
 */
const PROVIDER_TOKEN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const CREDIT_BALANCE = /^-?\d{1,15}(?:\.\d{1,10})?$/;
const ACCOUNT_EMAIL = /^[^\s@]{1,64}@[A-Za-z0-9.-]{1,253}$/;

function readOptionalToken(value: unknown, field: string, check: ShapeCheck): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !PROVIDER_TOKEN.test(value)) {
    return rejectShape(check, `${field} is not a short identifier`);
  }
  return value;
}

function readOptionalMatching(value: unknown, pattern: RegExp, field: string, check: ShapeCheck): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !pattern.test(value))
    return rejectShape(check, `${field} is not in the expected form`);
  return value;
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
    value = errorStatus(credential, now(), "provider_error", describeError(error), true);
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
  if (credential.runtimeProvider === "codex") return probeCodex(credential, deps, env, now, timeoutMs, signal);
  if (credential.runtimeProvider === "claude") return probeClaude(credential, deps, env, now, timeoutMs, signal);
  return localErrorStatus(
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
  signal: AbortSignal,
): Promise<RuntimeCredentialLiveStatus> {
  const profileEnv = buildRuntimeCredentialProfileEnv("codex", credential);
  if (!profileEnv?.CODEX_HOME) {
    return localErrorStatus(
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
  const snapshot = await reader({ env: childEnv, timeoutMs, signal });
  return mapCodexSnapshot(credential, snapshot, now());
}

export function mapCodexSnapshot(
  credential: RuntimeCredentialRecord,
  snapshot: CodexAccountSnapshot,
  checkedAt: number,
): RuntimeCredentialLiveStatus {
  // The account identity is validated like any usage field. An identity in an
  // unknown shape is dropped from error answers and makes a read unknown_shape.
  const accountCheck: ShapeCheck = { invalid: null };
  const account = readCodexAccountIdentity(snapshot.account, accountCheck);
  const maskedAccount =
    account && !accountCheck.invalid ? { type: account.type, email: maskEmail(account.email) } : null;
  const accountPlan = accountCheck.invalid ? null : (account?.plan ?? null);
  const withAccount = (status: RuntimeCredentialLiveStatus): RuntimeCredentialLiveStatus => ({
    ...status,
    account: maskedAccount,
    plan: accountPlan,
  });

  if (snapshot.rateLimitsError) {
    const rpc = snapshot.rateLimitsError;
    return withAccount(
      errorStatus(
        credential,
        checkedAt,
        "provider_error",
        `the Codex app-server refused the usage read${rpc.code !== null ? ` (code ${rpc.code})` : ""}`,
        true,
      ),
    );
  }
  if (snapshot.accountError) {
    // A refused account read is a failed read even when the rate limits came back:
    // the answer would otherwise drop the code and show no account as if none existed.
    const rpc = snapshot.accountError;
    return errorStatus(
      credential,
      checkedAt,
      "provider_error",
      `the Codex app-server refused the account read${rpc.code !== null ? ` (code ${rpc.code})` : ""}`,
      true,
    );
  }
  const limits = asRecord(snapshot.rateLimits);
  const rate = asRecord(limits?.rateLimits);
  if (!rate) {
    return withAccount(
      errorStatus(
        credential,
        checkedAt,
        "unknown_shape",
        "the Codex app-server answered without the rate-limit snapshot this reader knows",
        false,
      ),
    );
  }

  // Every bucket is read in full (windows, credits, flags) before anything is
  // chosen for display: a bucket that is deduplicated or not shown still has to
  // be in a known shape, or the whole answer is unknown. Diagnostics name the
  // bucket by its role and position, never by a key the provider chose.
  const check: ShapeCheck = { invalid: null };
  const main = readCodexBucket(rate, "the main limit", check);
  const mainLimitId = main.limitId ?? "codex";
  const windows: RuntimeCredentialLiveWindow[] = codexWindows(mainLimitId, main);
  const rawByLimitId = limits?.rateLimitsByLimitId;
  const byLimitId = asRecord(rawByLimitId);
  if (rawByLimitId !== undefined && rawByLimitId !== null && !byLimitId) {
    rejectShape(check, "the per-limit buckets are not an object");
  }
  let position = 0;
  for (const [limitId, raw] of Object.entries(byLimitId ?? {})) {
    position += 1;
    if (raw === null || raw === undefined) continue;
    const role = `per-limit bucket ${position}`;
    const bucketRecord = asRecord(raw);
    if (!bucketRecord) {
      rejectShape(check, `${role} is not an object`);
      continue;
    }
    const bucket = readCodexBucket(bucketRecord, role, check);
    const name = bucket.limitId ?? limitId;
    if (name === mainLimitId) continue;
    windows.push(...codexWindows(name, bucket));
  }
  const credits = main.credits;
  const usageAllowed = readOptionalBoolean(limits?.ordinaryUsageAllowed, "the usage permission", check);
  const reachedType = main.reachedType;
  const spendControl = main.spendControl;
  const plan = main.plan;
  if (accountCheck.invalid) rejectShape(check, accountCheck.invalid);
  if (check.invalid) {
    return withAccount(
      errorStatus(
        credential,
        checkedAt,
        "unknown_shape",
        `the Codex app-server answered usage in a shape this reader does not know (${check.invalid})`,
        false,
      ),
    );
  }
  if (windows.length === 0 && !credits) {
    return withAccount(
      errorStatus(
        credential,
        checkedAt,
        "unknown_shape",
        "the Codex app-server answered without any usage window or credit balance",
        false,
      ),
    );
  }
  const limitReached = reachedType ?? (spendControl === true ? "spend_control_reached" : null);
  return {
    ...baseStatus(credential, checkedAt),
    account: maskedAccount,
    plan: plan ?? accountPlan,
    windows,
    // The backend's own permission. Null means it did not say; it is never inferred from percentages.
    usageAllowed,
    limitReached,
    credits,
  };
}

function readCodexAccountIdentity(
  raw: unknown,
  check: ShapeCheck,
): { type: string | null; email: string | null; plan: string | null } | null {
  if (raw === undefined || raw === null) return null;
  const root = asRecord(raw);
  if (!root) return rejectShape(check, "the account answer is not an object");
  const inner = root.account;
  if (inner === undefined || inner === null) return null;
  const account = asRecord(inner);
  if (!account) return rejectShape(check, "the account is not an object");
  return {
    type: readOptionalToken(account.type, "the account type", check),
    email: readOptionalMatching(account.email, ACCOUNT_EMAIL, "the account e-mail", check),
    plan: readOptionalToken(account.planType, "the account plan", check),
  };
}

interface CodexBucket {
  limitId: string | null;
  slots: Array<{ suffix: string; window: Omit<RuntimeCredentialLiveWindow, "name"> }>;
  credits: RuntimeCredentialLiveStatus["credits"];
  plan: string | null;
  reachedType: string | null;
  spendControl: boolean | null;
}

/** Validates every field this reader knows in one rate-limit snapshot (the main one or a per-limit bucket). */
function readCodexBucket(bucket: Record<string, unknown>, role: string, check: ShapeCheck): CodexBucket {
  const limitId = readOptionalToken(bucket.limitId, `${role}: limit id`, check);
  const slots: CodexBucket["slots"] = [];
  for (const [slot, suffix] of [
    ["primary", ""],
    ["secondary", ":secondary"],
  ] as const) {
    const raw = bucket[slot];
    if (raw === undefined || raw === null) continue;
    const window = asRecord(raw);
    const field = `${role}: ${slot} window`;
    if (!window) {
      rejectShape(check, `${field} is not an object`);
      continue;
    }
    const usedPercent = readPercent(window.usedPercent, `${field} used percent`, check);
    const windowMinutes = readOptionalPositive(window.windowDurationMins, `${field} length`, check);
    const resetAt = readOptionalEpochSeconds(window.resetsAt, `${field} reset time`, check);
    slots.push({ suffix, window: { usedPercent, windowMinutes, resetAt } });
  }
  return {
    limitId,
    slots,
    credits: readCodexCredits(bucket.credits, role, check),
    plan: readOptionalToken(bucket.planType, `${role}: plan`, check),
    reachedType: readOptionalToken(bucket.rateLimitReachedType, `${role}: limit-reached type`, check),
    spendControl: readOptionalBoolean(bucket.spendControlReached, `${role}: spend-control flag`, check),
  };
}

function codexWindows(limitName: string, bucket: CodexBucket): RuntimeCredentialLiveWindow[] {
  return bucket.slots.map(({ suffix, window }) => ({ name: `${limitName}${suffix}`, ...window }));
}

/**
 * The credit balance, only when both flags are booleans. An empty or renamed
 * object is an unknown shape: `hasCredits: false` must come from the provider,
 * never from a missing field.
 */
function readCodexCredits(raw: unknown, role: string, check: ShapeCheck): RuntimeCredentialLiveStatus["credits"] {
  if (raw === undefined || raw === null) return null;
  const credits = asRecord(raw);
  if (!credits) return rejectShape(check, `${role}: credits are not an object`);
  if (typeof credits.hasCredits !== "boolean" || typeof credits.unlimited !== "boolean") {
    return rejectShape(check, `${role}: credits have no hasCredits/unlimited booleans`);
  }
  const balance = readOptionalMatching(credits.balance, CREDIT_BALANCE, `${role}: credit balance`, check);
  return { hasCredits: credits.hasCredits, unlimited: credits.unlimited, balance };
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
  if (response.status !== 200) {
    return errorStatus(
      credential,
      checkedAt,
      "provider_error",
      `the provider answered with status ${response.status}`,
      response.status >= 500,
    );
  }
  const body = asRecord(response.body);
  const check: ShapeCheck = { invalid: null };
  const windows: RuntimeCredentialLiveWindow[] = [];
  let position = 0;
  for (const [name, raw] of Object.entries(body ?? {})) {
    const minutes = claudeWindowMinutes(name);
    if (minutes === null || raw === null || raw === undefined) continue;
    position += 1;
    // Named by position, never by the key: a `seven_day_*` suffix is chosen by the provider.
    const role = `known window ${position}`;
    const window = asRecord(raw);
    if (!window) {
      rejectShape(check, `${role} is not an object`);
      continue;
    }
    // A window the account has not started (no utilization and no reset) carries no usage.
    if (window.utilization === null && (window.resets_at === null || window.resets_at === undefined)) continue;
    const usedPercent = readPercent(window.utilization, `${role}: utilization`, check);
    const resetAt = readClaudeReset(window.resets_at, `${role}: reset time`, check);
    windows.push({ name, usedPercent, windowMinutes: minutes, resetAt });
  }
  if (check.invalid || windows.length === 0) {
    // An empty object, renamed fields, a utilization that is not a percentage or only
    // unknown keys: we cannot tell how much is used, so this is not an answer, and
    // certainly not "nothing used".
    return errorStatus(
      credential,
      checkedAt,
      "unknown_shape",
      check.invalid
        ? `the provider answered usage in a shape this reader does not know (${check.invalid})`
        : "the provider answered without a usage window this reader knows",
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

function readClaudeReset(value: unknown, field: string, check: ShapeCheck): number | null {
  if (value === undefined || value === null) return null;
  const parsed = typeof value === "string" ? parseIsoInstantMs(value) : null;
  if (parsed === null) return rejectShape(check, `${field} is not an ISO date`);
  return parsed;
}

function claudeErrorCode(body: unknown): string | null {
  const error = asRecord(asRecord(body)?.error);
  return asString(asRecord(error?.details)?.error_code);
}

async function fetchClaudeUsageFromApi(input: {
  token: string;
  timeoutMs: number;
  signal: AbortSignal;
}): Promise<ProviderHttpResult> {
  const response = await fetch(CLAUDE_USAGE_URL, {
    headers: {
      authorization: `Bearer ${input.token}`,
      "anthropic-beta": "oauth-2025-04-20",
    },
    signal: AbortSignal.any([input.signal, AbortSignal.timeout(input.timeoutMs)]),
  });
  const retryAfterSeconds = parseRetryAfterSeconds(response.headers.get("retry-after"));
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    // no-cause: a non-JSON body maps to an error state (status or unknown_shape) in mapClaudeUsage.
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
  return Number(value);
}

/**
 * Asks a short-lived `codex app-server` for the account and its rate limits.
 * The child runs in its own process group so that a timeout (the signal) or an
 * early answer kills it and anything it spawned: SIGTERM, then SIGKILL.
 */
export async function readCodexAccountFromAppServer(
  input: CodexAppServerInput & { killGraceMs?: number },
): Promise<CodexAccountSnapshot> {
  if (input.signal.aborted) throw new Error("the probe was cancelled before the Codex app-server started");
  const child: ChildProcess = spawnProviderProcess("codex", "codex", ["app-server"], {
    env: input.env,
    stdio: ["pipe", "pipe", "ignore"],
    detached: true,
  });
  const pending = new Map<
    number,
    { resolve: (message: Record<string, unknown>) => void; reject: (error: Error) => void }
  >();
  const failAll = (error: Error) => {
    for (const entry of pending.values()) entry.reject(error);
    pending.clear();
  };
  child.stdin?.on("error", () => {
    // no-cause: a closed stdin shows up as the child's exit, which rejects every pending request below.
  });
  child.once("exit", (code, signal) => {
    failAll(new Error(`the Codex app-server exited before answering (${signal ?? `exit ${code}`})`));
  });
  child.once("error", (error) => failAll(error instanceof Error ? error : new Error(String(error))));
  const onAbort = () => failAll(new Error("the probe ran out of time"));
  input.signal.addEventListener("abort", onAbort, { once: true });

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
    const entry = id !== null ? pending.get(id) : undefined;
    if (id !== null && entry) {
      pending.delete(id);
      entry.resolve(message!);
    }
  });
  let nextId = 1;
  const request = (method: string, params?: unknown) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      if (input.signal.aborted) return reject(new Error("the probe ran out of time"));
      const id = nextId++;
      pending.set(id, { resolve, reject });
      child.stdin!.write(`${JSON.stringify(params === undefined ? { id, method } : { id, method, params })}\n`);
    });
  try {
    const init = await request("initialize", { clientInfo: { name: "ravi-credentials-usage", version: "1" } });
    const initError = rpcError(init);
    if (initError) {
      return { accountError: initError, rateLimitsError: initError };
    }
    child.stdin!.write(`${JSON.stringify({ method: "initialized" })}\n`);
    const account = await request("account/read", {});
    const rateLimits = await request("account/rateLimits/read");
    return {
      account: account.result,
      accountError: rpcError(account),
      rateLimits: rateLimits.result,
      rateLimitsError: rpcError(rateLimits),
    };
  } finally {
    input.signal.removeEventListener("abort", onAbort);
    lines.close();
    killProcessGroup(child, input.killGraceMs ?? KILL_GRACE_MS);
  }
}

function rpcError(message: Record<string, unknown>): CodexRpcError | null {
  const error = asRecord(message.error);
  if (!error) return null;
  return { code: asNumber(error.code), message: asString(error.message) ?? "no message" };
}

/** SIGTERM to the child's process group, SIGKILL after a grace period if it is still there. */
export function killProcessGroup(child: ChildProcess, graceMs: number): void {
  const pid = child.pid;
  if (pid === undefined) return;
  const signalGroup = (signal: NodeJS.Signals) => {
    try {
      process.kill(-pid, signal);
    } catch {
      // no-cause: ESRCH means the group is already gone, which is the goal.
    }
  };
  signalGroup("SIGTERM");
  const timer = setTimeout(() => signalGroup("SIGKILL"), graceMs);
  // Not cleared when the leader exits: a grandchild that ignored SIGTERM still gets the SIGKILL.
  timer.unref?.();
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

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
