// Write confirmations of the Console MCP endpoint (`rmc2`). A write runs only after the person agreed to that exact call; the
// agreement travels as a signed token bound to the person, organization, bridge, OAuth client row, operation, stage and the
// sha256 of the canonical input. A token is single-use: `consumeConfirmation` inserts its `jti` into `mcp_confirmations` with
// `ON CONFLICT DO NOTHING` before the operation runs, so a replay, or two concurrent uses, run the operation once.
// The same token is the `requestState` of a 2026-07-28 elicitation: stage `confirm` for the confirmation form, `secret` for the
// link to a missing organization secret; an answered elicitation consumes it with outcome `used` or `declined`.
// No new secret exists: the signing key is derived from the Worker HMAC key. `rmc1` tokens are no longer minted or accepted.
// See `.ravi/specs/console/mcp-bridges/SPEC.md` (Writes: confirmation).

import { createHash, createHmac, timingSafeEqual } from "node:crypto";

import { and, eq, isNull } from "drizzle-orm";

import { ConsoleApiError } from "@/server/console/api-error";
import { db, schema } from "@/server/db";
import { getMcpHmacConfig } from "@/server/mcp/internal-hmac";

/** How long a write preview's confirmation token (stage `confirm`) stays valid. */
export const CONSOLE_MCP_CONFIRMATION_TTL_MS = 5 * 60_000;

/**
 * Lifetime of a token by stage: `confirm` 5 minutes, `secret` 15 minutes, `upload` 60 minutes (the hour a client keeps a
 * `requestState`). The upload session of a stage `upload` token lives longer (`UPLOAD_SESSION_TTL_MS`).
 */
export const CONFIRMATION_STAGE_TTL_MS = {
  confirm: CONSOLE_MCP_CONFIRMATION_TTL_MS,
  secret: 15 * 60_000,
  upload: 60 * 60_000,
} as const;

/**
 * Lifetime of the upload session (and its targets) a stage `upload` token opens for the files extension: 75 minutes, the
 * time a client needs for several files, and 15 minutes past the token. A retry that verifies in the token's last moment
 * still finds the session alive when its finalize runs (at once, or within a background task's lease), so a verified retry
 * is never refused for an expired session.
 */
export const UPLOAD_SESSION_TTL_MS = 75 * 60_000;

export type ConfirmationStage = keyof typeof CONFIRMATION_STAGE_TTL_MS;

/** Largest token accepted or minted. */
export const CONFIRMATION_TOKEN_MAX_CHARS = 4096;

const CONFIRMATION_TOKEN_PREFIX = "rmc2";
const CONFIRMATION_KEY_CONTEXT = "ravi.mcp.console.confirmation.v2";
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const STAGES: readonly string[] = Object.keys(CONFIRMATION_STAGE_TTL_MS);

export type ConsoleMcpConfirmationKeys = {
  current: { id: string; key: string };
  previous?: { id: string; key: string };
};

/** Who and what a token is for. Every field is compared on verify. */
export type ConfirmationBinding = {
  userId: string;
  organizationId: string;
  bridgeId: string;
  /** `mcp_oauth_tokens.oauth_client_id` of the caller's token; null when the Worker sent no token id. */
  oauthClientId: string | null;
  operationId: string;
  stage: ConfirmationStage;
};

type ConfirmationPayload = {
  v: 2;
  kid: string;
  jti: string;
  uid: string;
  org: string;
  bid: string;
  cid: string | null;
  op: string;
  ih: string;
  st: ConfirmationStage;
  exp: number;
  /** The input the confirmed call runs with, when the token carries it. */
  in?: Record<string, unknown>;
  /** Stage `upload` only: how the person confirmed the call before the upload (`token` or `elicitation`), for the run's audit. */
  cv?: ConfirmedVia;
  /**
   * Stage `confirm` only: the token of a preview with steps first, handed to a client that declared `elicitation.form`. It only
   * opens the form (and may be repeated next to the answer to that form); it never confirms a write on route 1.
   */
  fo?: true;
  /**
   * Stage `upload` only: `confirmationTokenDigest` of the token whose confirmed call (route 1) opened this upload, so the retry
   * that repeats that call's arguments, that token included, is accepted. Absent when the person confirmed in a form.
   */
  ot?: string;
};

/** The route by which a person confirmed a write, carried by a stage `upload` token to the run after the upload. */
export type ConfirmedVia = "token" | "elicitation";
const CONFIRMED_VIA: readonly string[] = ["token", "elicitation"];

export type VerifiedConfirmation = {
  ok: true;
  jti: string;
  expiresAtMs: number;
  /** The run input the token carries, if any. */
  input?: Record<string, unknown>;
  /** How the person confirmed, when the token says (stage `upload`). */
  confirmedVia?: ConfirmedVia;
  /** A stage `confirm` token that only opens a form (a preview with steps first for a form client). */
  formOnly?: true;
  /** Stage `upload`: the digest of the confirmation token whose call opened it, when the person confirmed with a token. */
  openedByDigest?: string;
};

export type ConfirmationRefusal = { ok: false; error: "confirmation_invalid" | "confirmation_expired" };

/** The Worker HMAC keys, never used directly: each derives a separate confirmation key. */
export function confirmationKeysFromEnv(env: NodeJS.ProcessEnv = process.env): ConsoleMcpConfirmationKeys | null {
  const config = getMcpHmacConfig(env);
  if (!config) return null;
  return {
    current: { id: config.currentId, key: config.currentKey },
    previous: config.previousId && config.previousKey ? { id: config.previousId, key: config.previousKey } : undefined,
  };
}

/**
 * sha256 (base64url) of a confirmation token as sent, so a later state can name the very token that opened it without carrying
 * it.
 */
export function confirmationTokenDigest(token: string): string {
  return createHash("sha256").update(token).digest("base64url");
}

const TOKEN_DIGEST_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** sha256 of the input with keys sorted at every level, so key order never changes the binding. */
export function canonicalInputHash(input: unknown): string {
  return createHash("sha256").update(canonicalJson(input)).digest("hex");
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item === undefined ? null : item)).join(",")}]`;
  if (value && typeof value === "object") {
    const objectValue = value as Record<string, unknown>;
    const keys = Object.keys(objectValue)
      .filter((key) => objectValue[key] !== undefined)
      .sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(objectValue[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * Signs a token for `binding`. `jti` must be a UUID (it is the `mcp_confirmations` key and the run's idempotency seed);
 * `inputHash` is the `canonicalInputHash` of the arguments the confirm call will send; `runInput` is carried in the token so
 * a confirm can send the token alone. A token that would exceed `CONFIRMATION_TOKEN_MAX_CHARS` is never issued.
 */
export function mintConfirmation(input: MintConfirmationInput, keys: ConsoleMcpConfirmationKeys): string {
  const token = signConfirmation(input, keys);
  if (token.length > CONFIRMATION_TOKEN_MAX_CHARS) {
    throw new ConsoleApiError(503, { error: "operation_unavailable", reason: "confirmation_too_large" });
  }
  return token;
}

/**
 * Like `mintConfirmation`, but `runInput` goes in the token only when the token still fits `CONFIRMATION_TOKEN_MAX_CHARS`
 * (measured on the encoded token, so multi-byte text counts as the bytes it takes); otherwise the token is minted without it
 * and its confirm call must send the arguments. `carriesInput` says which.
 */
export function mintConfirmationCarryingIfFits(
  input: MintConfirmationInput & { runInput: Record<string, unknown> },
  keys: ConsoleMcpConfirmationKeys,
): { token: string; carriesInput: boolean } {
  const carrying = signConfirmation(input, keys);
  if (carrying.length <= CONFIRMATION_TOKEN_MAX_CHARS) return { token: carrying, carriesInput: true };
  return { token: mintConfirmation({ ...input, runInput: undefined }, keys), carriesInput: false };
}

type MintConfirmationInput = ConfirmationBinding & {
  jti: string;
  inputHash: string;
  expiresAtMs: number;
  runInput?: Record<string, unknown>;
  confirmedVia?: ConfirmedVia;
  /** Stage `confirm` only: the token only opens a form (`fo`). */
  formOnly?: boolean;
  /** Stage `upload` only: the digest of the token whose call opened the upload (`ot`). */
  openedByDigest?: string;
};

function signConfirmation(input: MintConfirmationInput, keys: ConsoleMcpConfirmationKeys): string {
  if (!UUID_PATTERN.test(input.jti)) throw new Error("confirmation jti must be a lowercase UUID");
  if (input.formOnly && input.stage !== "confirm") throw new Error("only a stage confirm token opens a form");
  if (input.openedByDigest !== undefined && (input.stage !== "upload" || !TOKEN_DIGEST_PATTERN.test(input.openedByDigest))) {
    throw new Error("only a stage upload token names the token that opened it");
  }
  const payload: ConfirmationPayload = {
    v: 2,
    kid: keys.current.id,
    jti: input.jti,
    uid: input.userId,
    org: input.organizationId,
    bid: input.bridgeId,
    cid: input.oauthClientId,
    op: input.operationId,
    ih: input.inputHash,
    st: input.stage,
    exp: Math.floor(input.expiresAtMs / 1000),
    ...(input.runInput ? { in: input.runInput } : {}),
    ...(input.confirmedVia ? { cv: input.confirmedVia } : {}),
    ...(input.formOnly ? { fo: true as const } : {}),
    ...(input.openedByDigest !== undefined ? { ot: input.openedByDigest } : {}),
  };
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signingInput = `${CONFIRMATION_TOKEN_PREFIX}.${encoded}`;
  return `${signingInput}.${confirmationSignature(keys.current.key, signingInput)}`;
}

/**
 * Checks a token against the call as sent: signature (current or previous key id), version, person, organization, bridge,
 * OAuth client, operation, stage, input hash and expiry. `inputHash` null means the call sent the token alone, which only a
 * token that carries its input confirms. A forged, foreign or mismatched token is `confirmation_invalid`, an expired one
 * `confirmation_expired`. Verifying consumes nothing: call `consumeConfirmation` before running.
 */
export function verifyConfirmation(
  token: string,
  expected: ConfirmationBinding & { inputHash: string | null },
  keys: ConsoleMcpConfirmationKeys,
  nowMs: number,
): VerifiedConfirmation | ConfirmationRefusal {
  if (token.length > CONFIRMATION_TOKEN_MAX_CHARS) return { ok: false, error: "confirmation_invalid" };
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== CONFIRMATION_TOKEN_PREFIX) return { ok: false, error: "confirmation_invalid" };
  const key = keyFor(parts[1]!, keys);
  if (!key) return { ok: false, error: "confirmation_invalid" };
  const expectedSignature = confirmationSignature(key.key, `${parts[0]}.${parts[1]}`);
  if (!safeEqual(expectedSignature, parts[2]!)) return { ok: false, error: "confirmation_invalid" };
  const payload = key.payload;
  if (
    payload.v !== 2 ||
    typeof payload.jti !== "string" ||
    !UUID_PATTERN.test(payload.jti) ||
    payload.uid !== expected.userId ||
    payload.org !== expected.organizationId ||
    payload.bid !== expected.bridgeId ||
    // `cid` is always present: a string, or null for a token minted without a token id.
    !(payload.cid === null || typeof payload.cid === "string") ||
    payload.cid !== expected.oauthClientId ||
    payload.op !== expected.operationId ||
    typeof payload.st !== "string" ||
    !STAGES.includes(payload.st) ||
    payload.st !== expected.stage ||
    typeof payload.ih !== "string"
  ) {
    return { ok: false, error: "confirmation_invalid" };
  }
  const carried = payload.in && typeof payload.in === "object" && !Array.isArray(payload.in) ? payload.in : undefined;
  if (payload.in !== undefined && !carried) return { ok: false, error: "confirmation_invalid" };
  if (payload.cv !== undefined && !CONFIRMED_VIA.includes(payload.cv)) return { ok: false, error: "confirmation_invalid" };
  if (payload.fo !== undefined && (payload.fo !== true || payload.st !== "confirm")) return { ok: false, error: "confirmation_invalid" };
  if (payload.ot !== undefined && (typeof payload.ot !== "string" || !TOKEN_DIGEST_PATTERN.test(payload.ot) || payload.st !== "upload")) {
    return { ok: false, error: "confirmation_invalid" };
  }
  // Arguments sent with the token must be the previewed ones; a token sent alone must carry them.
  if (expected.inputHash === null ? !carried : payload.ih !== expected.inputHash) {
    return { ok: false, error: "confirmation_invalid" };
  }
  if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp) || payload.exp * 1000 <= nowMs) {
    return { ok: false, error: "confirmation_expired" };
  }
  const verified: VerifiedConfirmation = { ok: true, jti: payload.jti, expiresAtMs: payload.exp * 1000 };
  if (carried) verified.input = carried;
  if (payload.cv !== undefined) verified.confirmedVia = payload.cv;
  if (payload.fo === true) verified.formOnly = true;
  if (payload.ot !== undefined) verified.openedByDigest = payload.ot;
  return verified;
}

/**
 * The stage a token names, read without verifying anything, or null for anything that is no readable `rmc2` token. It only
 * picks which binding a `requestState` is verified against (`verifyConfirmation` compares the stage again, under the
 * signature); never decide anything else on it.
 */
export function confirmationStage(token: string): ConfirmationStage | null {
  if (token.length > CONFIRMATION_TOKEN_MAX_CHARS) return null;
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== CONFIRMATION_TOKEN_PREFIX) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const stage = (parsed as { st?: unknown }).st;
    return typeof stage === "string" && STAGES.includes(stage) ? (stage as ConfirmationStage) : null;
  } catch {
    return null;
  }
}

export type ConsumeConfirmationInput = {
  jti: string;
  organizationId: string;
  bridgeId: string;
  userId: string;
  oauthClientId: string | null;
  operationId: string;
  stage: ConfirmationStage;
  outcome: "used" | "declined";
  expiresAtMs: number;
};

/**
 * Marks a verified token used, once: `INSERT ... ON CONFLICT (jti) DO NOTHING RETURNING jti`. True for the one caller whose
 * insert landed; false when the token was already consumed (`confirmation_used`). Must run before the operation.
 */
export async function consumeConfirmation(input: ConsumeConfirmationInput): Promise<boolean> {
  const rows = await db
    .insert(schema.mcpConfirmations)
    .values({
      jti: input.jti,
      organizationId: input.organizationId,
      bridgeId: input.bridgeId,
      subjectUserId: input.userId,
      oauthClientId: input.oauthClientId,
      operationId: input.operationId,
      stage: input.stage,
      outcome: input.outcome,
      expiresAt: new Date(input.expiresAtMs),
    })
    .onConflictDoNothing({ target: schema.mcpConfirmations.jti })
    .returning({ jti: schema.mcpConfirmations.jti });
  return rows.length === 1;
}

/**
 * The OAuth client row of the caller's access token (`mcp_oauth_tokens.oauth_client_id`), which a token is bound to. It does
 * not change when the client refreshes its token, and needs nothing from the Worker beyond the token id it already sends.
 * Null without a token id. A token id that names no live token of this person on this bridge is refused
 * (`403 mcp_access_revoked`), never read as "no client".
 */
export async function oauthClientIdForCaller(caller: {
  userId: string;
  bridgeId: string;
  tokenId?: string | null;
}): Promise<string | null> {
  if (caller.tokenId === undefined || caller.tokenId === null) return null;
  if (!UUID_PATTERN.test(caller.tokenId)) throw new ConsoleApiError(403, { error: "mcp_access_revoked" });
  const [row] = await db
    .select({ oauthClientId: schema.mcpOAuthTokens.oauthClientId })
    .from(schema.mcpOAuthTokens)
    .where(
      and(
        eq(schema.mcpOAuthTokens.id, caller.tokenId),
        eq(schema.mcpOAuthTokens.bridgeId, caller.bridgeId),
        eq(schema.mcpOAuthTokens.subjectUserId, caller.userId),
        isNull(schema.mcpOAuthTokens.revokedAt),
      ),
    )
    .limit(1);
  if (!row) throw new ConsoleApiError(403, { error: "mcp_access_revoked" });
  return row.oauthClientId;
}

/** Decodes the payload and picks the key its `kid` names; null for anything unreadable or an unknown key id. */
function keyFor(encodedPayload: string, keys: ConsoleMcpConfirmationKeys): { key: string; payload: ConfirmationPayload } | null {
  let payload: ConfirmationPayload;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    payload = parsed as ConfirmationPayload;
  } catch {
    return null;
  }
  if (payload.kid === keys.current.id) return { key: keys.current.key, payload };
  if (keys.previous && payload.kid === keys.previous.id) return { key: keys.previous.key, payload };
  return null;
}

function confirmationSignature(key: string, signingInput: string) {
  const derived = createHmac("sha256", key).update(CONFIRMATION_KEY_CONTEXT).digest();
  return createHmac("sha256", derived).update(signingInput).digest("base64url");
}

function safeEqual(a: string, b: string) {
  const aBuffer = Buffer.from(a);
  const bBuffer = Buffer.from(b);
  return aBuffer.byteLength === bBuffer.byteLength && timingSafeEqual(aBuffer, bBuffer);
}
