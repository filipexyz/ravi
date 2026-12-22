import { dbGetSetting, dbSetSetting } from "../router/router-db.js";
import { pickLensReviewerRuntime, pickReviewerRuntime, type ReviewLens } from "./review-dispatch.js";

/**
 * Which runtime reviews a PR. The default stays Claude; a provider such as Codex is opt-in through settings and
 * is only chosen while its last smoke or last review finished. A review that never answers does not block the
 * flow: `review-liveness.ts` reopens it on the fallback runtime chosen here.
 */
export const REVIEW_PROVIDER_SETTING = "handoffs.review.provider";
export const REVIEW_MODEL_SETTING = "handoffs.review.model";
export const REVIEW_LIVENESS_MINUTES_SETTING = "handoffs.review.livenessMinutes";
export const REVIEW_HEALTH_SETTING_PREFIX = "handoffs.review.health.";

export const DEFAULT_REVIEW_LIVENESS_MINUTES = 8;
/** A provider's last finished review or smoke stops counting as proof of health after this long. */
export const REVIEW_HEALTH_MAX_AGE_MS = 24 * 60 * 60_000;

export interface ReviewRuntimeConfig {
  provider: string | null;
  model: string | null;
}

export interface ReviewHealth {
  ok: boolean;
  at: number;
  source: string;
}

export interface ReviewerRuntime {
  provider: string;
  model: string;
  effort: "high";
}

export function readReviewRuntimeConfig(read: (key: string) => string | null = dbGetSetting): ReviewRuntimeConfig {
  const provider = read(REVIEW_PROVIDER_SETTING)?.trim().toLowerCase() || null;
  const model = read(REVIEW_MODEL_SETTING)?.trim() || null;
  return { provider, model };
}

export function readReviewLivenessMinutes(read: (key: string) => string | null = dbGetSetting): number {
  const parsed = Number(read(REVIEW_LIVENESS_MINUTES_SETTING)?.trim());
  return Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : DEFAULT_REVIEW_LIVENESS_MINUTES;
}

export function parseReviewHealth(raw: string | null): ReviewHealth | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<ReviewHealth>;
    if (typeof value.ok !== "boolean" || typeof value.at !== "number") return null;
    return { ok: value.ok, at: value.at, source: typeof value.source === "string" ? value.source : "unknown" };
  } catch {
    // no-cause: a health record that does not parse is no proof of health; the provider counts as unproven.
    return null;
  }
}

export function readReviewHealth(provider: string, read: (key: string) => string | null = dbGetSetting) {
  return parseReviewHealth(read(`${REVIEW_HEALTH_SETTING_PREFIX}${provider}`));
}

export function recordReviewHealth(
  provider: string,
  ok: boolean,
  source: string,
  now: number,
  write: (key: string, value: string) => void = dbSetSetting,
): void {
  write(`${REVIEW_HEALTH_SETTING_PREFIX}${provider}`, JSON.stringify({ ok, at: now, source } satisfies ReviewHealth));
}

/** A non-Claude provider is chosen only while its last smoke or review finished, and recently. */
export function reviewProviderHealthy(health: ReviewHealth | null, now: number): boolean {
  return health !== null && health.ok && now - health.at <= REVIEW_HEALTH_MAX_AGE_MS;
}

function sameModel(a: string | null | undefined, b: string | null | undefined): boolean {
  return !!a && !!b && a.trim().toLowerCase() === b.trim().toLowerCase();
}

export interface PickedReviewer extends ReviewerRuntime {
  /** Set when the configured provider was not used, and why. */
  reason?: string;
}

/**
 * The reviewer runtime: the configured one when it is usable, otherwise the Claude default. The reviewer is never
 * the author's model. Without the author's model that rule cannot be kept and nothing is chosen.
 */
export function pickConfiguredReviewerRuntime(input: {
  author: { provider?: string | null; model?: string | null };
  lens?: ReviewLens;
  config: ReviewRuntimeConfig;
  health: ReviewHealth | null;
  now: number;
}): PickedReviewer | null {
  const base = input.lens ? pickLensReviewerRuntime(input.author, input.lens) : pickReviewerRuntime(input.author);
  if (!base) return null;
  const { provider, model } = input.config;
  if (!provider) return base;
  if (!model) return { ...base, reason: `${REVIEW_PROVIDER_SETTING} is set without ${REVIEW_MODEL_SETTING}` };

  if (provider === "claude") {
    // The security lens is always Opus: a configured Claude model does not lower it (a configured provider may).
    if (input.lens === "security") return base;
    const wanted = model.toLowerCase();
    if (wanted !== "opus" && wanted !== "sonnet")
      return { ...base, reason: `${REVIEW_MODEL_SETTING}=${model} is not opus or sonnet for claude` };
    const authorModel = (input.author.model ?? "").toLowerCase();
    // The reviewer is never the author's model: an author on the configured one gets the other.
    const picked = authorModel.includes(wanted) ? (wanted === "opus" ? "sonnet" : "opus") : wanted;
    return { provider: "claude", model: picked, effort: "high" };
  }

  if (sameModel(input.author.model, model))
    return { ...base, reason: `the author already runs ${model}; the reviewer must be another model` };
  if (!reviewProviderHealthy(input.health, input.now))
    return {
      ...base,
      reason: input.health
        ? `${provider} is not proven healthy (last ${input.health.source}: ${input.health.ok ? "ok" : "failed"})`
        : `${provider} has no smoke or review on record`,
    };
  return { provider, model, effort: "high" };
}

/**
 * The runtime of a review reopened because the first reviewer never answered or died without a verdict. Claude
 * Sonnet for a common review, Opus for the security lens, and never the author's model.
 */
export function pickFallbackReviewerRuntime(
  author: { provider?: string | null; model?: string | null },
  lens: ReviewLens | null,
): ReviewerRuntime | null {
  if (!author.model?.trim()) return null;
  if (lens === "security") return { provider: "claude", model: "opus", effort: "high" };
  const authorIsSonnet = author.model.toLowerCase().includes("sonnet");
  return { provider: "claude", model: authorIsSonnet ? "opus" : "sonnet", effort: "high" };
}
