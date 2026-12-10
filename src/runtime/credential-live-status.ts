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
import { z } from "zod";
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
/** A JSON-RPC failure: the error code, or `malformed` when the response itself is not valid JSON-RPC. */
export interface CodexRpcError {
  code: number | null;
  malformed?: boolean;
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

/** Strings that reach the output (limit ids, window names) are short identifiers: no spaces, no line breaks. */
const PROVIDER_TOKEN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const CREDIT_BALANCE = /^-?\d{1,15}(?:\.\d{1,10})?$/;
/** No spaces, no control characters, one `@`. */
const ACCOUNT_EMAIL = /^[^\s@\p{Cc}]{1,64}@[A-Za-z0-9.-]{1,253}$/u;

const percentSchema = z.number().min(0).max(100);
const tokenSchema = z.string().regex(PROVIDER_TOKEN);
const shortTextSchema = z.string().max(200);

// Codex app-server protocol v2 (`codex app-server generate-ts`, codex-cli 0.174.0).
const codexPlanTypeSchema = z.enum([
  "free",
  "go",
  "plus",
  "pro",
  "prolite",
  "promax",
  "team",
  "self_serve_business_prolite",
  "self_serve_business_usage_based",
  "business",
  "ent26",
  "enterprise_cbp_automation",
  "enterprise_cbp_usage_based",
  "enterprise",
  "edu",
  "edu_plus",
  "edu_pro",
  "sci",
  "sci_plus",
  "unknown",
]);
const codexReachedTypeSchema = z.enum([
  "rate_limit_reached",
  "workspace_owner_credits_depleted",
  "workspace_member_credits_depleted",
  "workspace_owner_usage_limit_reached",
  "workspace_member_usage_limit_reached",
]);
const codexWindowSchema = z.strictObject({
  usedPercent: percentSchema,
  windowDurationMins: z.number().positive().nullable().optional(),
  // Epoch seconds whose milliseconds a Date can hold.
  resetsAt: z
    .number()
    .positive()
    .max(MAX_DATE_MS / 1000)
    .nullable()
    .optional(),
});
const codexCreditsSchema = z.strictObject({
  hasCredits: z.boolean(),
  unlimited: z.boolean(),
  balance: z.string().regex(CREDIT_BALANCE).nullable().optional(),
});
const codexSpendLimitSchema = z.strictObject({
  limit: shortTextSchema,
  used: shortTextSchema,
  remainingPercent: z.number(),
  resetsAt: z.number(),
});
const codexSnapshotSchema = z.strictObject({
  limitId: tokenSchema.nullable().optional(),
  limitName: shortTextSchema.nullable().optional(),
  normalModelSlug: shortTextSchema.nullable().optional(),
  primary: codexWindowSchema.nullable().optional(),
  secondary: codexWindowSchema.nullable().optional(),
  credits: codexCreditsSchema.nullable().optional(),
  individualLimit: codexSpendLimitSchema.nullable().optional(),
  spendControlReached: z.boolean().nullable().optional(),
  planType: codexPlanTypeSchema.nullable().optional(),
  rateLimitReachedType: codexReachedTypeSchema.nullable().optional(),
});
const codexRateLimitsSchema = z.strictObject({
  ordinaryUsageAllowed: z.boolean().nullable().optional(),
  rateLimits: codexSnapshotSchema,
  // A bucket key becomes a window name when the bucket has no limitId, so it is a token too.
  rateLimitsByLimitId: z.record(tokenSchema, codexSnapshotSchema).nullable().optional(),
  // Never read: reset-credit details and the backend's banner.
  rateLimitResetCredits: z.unknown().optional(),
  accountId: shortTextSchema.nullable().optional(),
  rateLimitUpsell: z.unknown().optional(),
});
const codexAccountSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("apiKey") }),
  z.strictObject({
    type: z.literal("chatgpt"),
    email: z.string().regex(ACCOUNT_EMAIL).nullable().optional(),
    planType: codexPlanTypeSchema,
    workspaceName: shortTextSchema.nullable().optional(),
  }),
  z.strictObject({ type: z.literal("amazonBedrock"), usesCodexManagedCredentials: z.boolean() }),
  z.strictObject({ type: z.literal("gcp") }),
]);
const codexAccountResponseSchema = z.strictObject({
  account: codexAccountSchema.nullable(),
  userId: shortTextSchema.nullable().optional(),
  requiresOpenaiAuth: z.boolean().optional(),
});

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

/** Field names this module's schemas declare; any other path segment is a provider key and is not echoed. */
const DECLARED_FIELDS = new Set<string>([
  ...Object.keys(codexWindowSchema.shape),
  ...Object.keys(codexCreditsSchema.shape),
  ...Object.keys(codexSpendLimitSchema.shape),
  ...Object.keys(codexSnapshotSchema.shape),
  ...Object.keys(codexRateLimitsSchema.shape),
  "account",
  "type",
  "email",
  "planType",
  "workspaceName",
  "usesCodexManagedCredentials",
  "userId",
  "requiresOpenaiAuth",
  ...CLAUDE_WINDOWS.map(([name]) => name),
  "utilization",
  "resets_at",
  "extra_usage",
]);

/**
 * Names where an answer left its schema by field path only: declared field
 * names and positions, never a key, id or text the provider chose (provider
 * keys show as `*`).
 */
function describeShapeIssue(error: z.ZodError): string {
  const issue = error.issues[0];
  if (!issue) return "unknown";
  const path = issue.path
    .map((segment) =>
      typeof segment === "number" ? `[${segment}]` : DECLARED_FIELDS.has(String(segment)) ? String(segment) : "*",
    )
    .join(".");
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
  // The account answer is parsed once; an account in an unknown shape is never shown.
  // `undefined` means the account was not part of this snapshot (the real reader always
  // sets either the result or an error); any value present is parsed.
  const accountParse =
    snapshot.accountError || snapshot.account === undefined
      ? null
      : codexAccountResponseSchema.safeParse(snapshot.account);
  const account = accountParse?.success ? accountParse.data.account : null;
  const maskedAccount = account
    ? { type: account.type, email: account.type === "chatgpt" ? maskEmail(account.email ?? null) : null }
    : null;
  const accountPlan = account?.type === "chatgpt" ? account.planType : null;
  const withAccount = (status: RuntimeCredentialLiveStatus): RuntimeCredentialLiveStatus => ({
    ...status,
    account: maskedAccount,
    plan: accountPlan,
  });

  if (snapshot.rateLimitsError) {
    return withAccount(
      errorStatus(credential, checkedAt, "provider_error", describeRpcFailure("usage", snapshot.rateLimitsError), true),
    );
  }
  if (snapshot.accountError) {
    // A refused or malformed account answer is a failed read even when the rate limits came back.
    return errorStatus(
      credential,
      checkedAt,
      "provider_error",
      describeRpcFailure("account", snapshot.accountError),
      true,
    );
  }
  if (accountParse && !accountParse.success) {
    return errorStatus(
      credential,
      checkedAt,
      "unknown_shape",
      `the Codex app-server answered the account read in a shape this reader does not know (${describeShapeIssue(accountParse.error)})`,
      false,
    );
  }
  const limitsParse = codexRateLimitsSchema.safeParse(snapshot.rateLimits);
  if (!limitsParse.success) {
    return withAccount(
      errorStatus(
        credential,
        checkedAt,
        "unknown_shape",
        `the Codex app-server answered the usage read in a shape this reader does not know (${describeShapeIssue(limitsParse.error)})`,
        false,
      ),
    );
  }
  // From here on only the parsed object is read.
  const limits = limitsParse.data;
  const main = limits.rateLimits;
  const mainLimitId = main.limitId ?? "codex";
  const windows = codexWindows(mainLimitId, main);
  for (const [key, bucket] of Object.entries(limits.rateLimitsByLimitId ?? {})) {
    const name = bucket.limitId ?? key;
    if (name === mainLimitId) continue;
    windows.push(...codexWindows(name, bucket));
  }
  const credits = main.credits ?? null;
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
  const limitReached =
    main.rateLimitReachedType ?? (main.spendControlReached === true ? "spend_control_reached" : null);
  return {
    ...baseStatus(credential, checkedAt),
    account: maskedAccount,
    plan: main.planType ?? accountPlan,
    windows,
    // The backend's own permission. Null means it did not say; it is never inferred from percentages.
    usageAllowed: limits.ordinaryUsageAllowed ?? null,
    limitReached,
    credits: credits
      ? { hasCredits: credits.hasCredits, unlimited: credits.unlimited, balance: credits.balance ?? null }
      : null,
  };
}

function codexWindows(limitName: string, snapshot: z.infer<typeof codexSnapshotSchema>): RuntimeCredentialLiveWindow[] {
  const windows: RuntimeCredentialLiveWindow[] = [];
  for (const [window, suffix] of [
    [snapshot.primary, ""],
    [snapshot.secondary, ":secondary"],
  ] as const) {
    if (!window) continue;
    windows.push({
      name: `${limitName}${suffix}`,
      usedPercent: window.usedPercent,
      windowMinutes: window.windowDurationMins ?? null,
      resetAt: window.resetsAt == null ? null : window.resetsAt * 1000,
    });
  }
  return windows;
}

/** The code only: the provider's error text is never copied into the answer. */
function describeRpcFailure(read: "account" | "usage", failure: CodexRpcError): string {
  if (failure.malformed) return `the Codex app-server answered the ${read} read with a malformed JSON-RPC response`;
  return `the Codex app-server refused the ${read} read${failure.code !== null ? ` (code ${failure.code})` : ""}`;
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
  const seconds = Number(value);
  // A wait whose milliseconds are not a safe integer is unusable (and would print as Infinity).
  return Number.isSafeInteger(seconds * 1000) ? seconds : null;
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
    if (!message || !("id" in message) || "method" in message) return; // notifications and server requests
    const id = typeof message.id === "number" ? message.id : null;
    const entry = id !== null ? pending.get(id) : undefined;
    if (id === null || !entry) {
      // A response to an id this reader never sent (or a non-numeric id) is a broken conversation.
      failAll(new Error("the Codex app-server answered a request id this reader did not send"));
      return;
    }
    pending.delete(id);
    entry.resolve(message);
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
    const init = readRpcResponse(
      await request("initialize", { clientInfo: { name: "ravi-credentials-usage", version: "1" } }),
    );
    if (init.error) {
      return { accountError: init.error, rateLimitsError: init.error };
    }
    child.stdin!.write(`${JSON.stringify({ method: "initialized" })}\n`);
    const account = readRpcResponse(await request("account/read", {}));
    const rateLimits = readRpcResponse(await request("account/rateLimits/read"));
    return {
      account: account.result,
      accountError: account.error,
      rateLimits: rateLimits.result,
      rateLimitsError: rateLimits.error,
    };
  } finally {
    input.signal.removeEventListener("abort", onAbort);
    lines.close();
    killProcessGroup(child, input.killGraceMs ?? KILL_GRACE_MS);
  }
}

const rpcErrorObjectSchema = z.strictObject({
  code: z.number().int(),
  message: z.string().optional(),
  data: z.unknown().optional(),
});
const rpcResponseSchema = z.union([
  // A missing key fails even for z.unknown(): `{id}` alone is malformed.
  z.strictObject({ jsonrpc: z.literal("2.0").optional(), id: z.number(), result: z.unknown() }),
  z.strictObject({ jsonrpc: z.literal("2.0").optional(), id: z.number(), error: rpcErrorObjectSchema }),
]);

/**
 * Validates the JSON-RPC envelope before its result is read: exactly one of
 * `result` or an `error` object with an integer code. Anything else (an `error`
 * that is a string or null, `error` beside `result`, no `result`) is a malformed
 * response, which fails the read; it is never taken as "no error".
 */
function readRpcResponse(message: Record<string, unknown>): { result: unknown; error: CodexRpcError | null } {
  const parsed = rpcResponseSchema.safeParse(message);
  if (!parsed.success) return { result: undefined, error: { code: null, malformed: true } };
  if ("error" in parsed.data) return { result: undefined, error: { code: parsed.data.error.code } };
  return { result: parsed.data.result, error: null };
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
