// The signed authority document of an installation (spec cloud/authority).
//
// The Console is the only source of who may make this installation act and with which Ravi actions. It signs one
// document per installation (JWS EdDSA, one hour) and the daemon only verifies it here: signature against the
// Console's published keys, the installation it was issued for, its expiry, and that it is not older than the copy the
// daemon already holds. Nothing in this file decides a turn or a command.

import { createHash } from "node:crypto";
import { compactVerify, createLocalJWKSet, type JWK } from "jose";
import { z } from "zod";

export const AUTHORITY_DOCUMENT_TYPE = "ravi.authority";
export const AUTHORITY_DOCUMENT_FORMAT = 1;
export const AUTHORITY_JWS_TYPE = "ravi-authority+jws";
export const AUTHORITY_ISSUER = "ravi-console";
/** The Console signs for one hour; a document valid for longer is refused. */
export const AUTHORITY_MAX_VALIDITY_SECONDS = 60 * 60;
/** How far the Console's clock may be ahead of this daemon's. */
export const AUTHORITY_CLOCK_SKEW_SECONDS = 5 * 60;

const personSchema = z
  .object({
    contactId: z.string().min(1),
    consoleUserId: z.string().min(1),
    platformIdentities: z.record(z.string(), z.unknown()),
    actions: z.array(z.string()),
  })
  .strict();

/**
 * The content of format 1. Unknown fields are refused: a field the daemon does not understand could be one that
 * takes power away, and ignoring it would grant more than the Console meant.
 */
const contentSchema = z
  .object({
    typ: z.literal(AUTHORITY_DOCUMENT_TYPE),
    v: z.literal(AUTHORITY_DOCUMENT_FORMAT),
    installationId: z.string().min(1),
    organizationId: z.string().min(1),
    people: z.array(personSchema),
    agents: z.array(z.object({ agentId: z.string().min(1), actions: z.array(z.string()) }).strict()),
    surfaces: z.array(z.record(z.string(), z.unknown())),
  })
  .strict();

export type AuthorityContent = z.infer<typeof contentSchema>;

export type AuthorityDocument = {
  jws: string;
  /** Key id of the Console key that signed it. */
  kid: string;
  installationId: string;
  organizationId: string;
  version: number;
  epoch: number;
  /** Seconds since the epoch (JWT convention). */
  issuedAt: number;
  expiresAt: number;
  /** sha256 of the content with sorted keys: the same version always carries the same content. */
  contentHash: string;
  content: AuthorityContent;
};

export type AuthorityRefusal =
  /** Not a compact JWS, or a header or claim of the wrong shape. */
  | "malformed"
  /** Signed by a key the Console does not publish (or a JWS of another type of key). */
  | "unknown_key"
  | "bad_signature"
  | "wrong_type"
  | "wrong_issuer"
  /** Issued for another installation. */
  | "wrong_installation"
  | "expired"
  | "validity_too_long"
  /** Issued more than the allowed clock skew ahead of this daemon's clock. */
  | "issued_in_future"
  /** A document issued to one person's `ravi login` session: it holds only that person's entries. */
  | "subject_document"
  | "bad_content"
  /** Older than the document already held (see `compareWithHeld`). */
  | "older_version"
  | "version_reused";

export class AuthorityDocumentRefused extends Error {
  constructor(
    readonly reason: AuthorityRefusal,
    message: string,
  ) {
    super(message);
    this.name = "AuthorityDocumentRefused";
  }
}

/**
 * Verify a document the Console served. Throws `AuthorityDocumentRefused` for every refusal; returns the document only
 * when all of it holds. `allowExpired` is for reading the version floor of a copy kept on disk, never for using it.
 */
export async function verifyAuthorityDocument(input: {
  jws: string;
  keys: readonly JWK[];
  installationId: string;
  now: number;
  allowExpired?: boolean;
}): Promise<AuthorityDocument> {
  let verified: Awaited<ReturnType<typeof compactVerify>>;
  try {
    verified = await compactVerify(input.jws, createLocalJWKSet({ keys: [...input.keys] }), {
      algorithms: ["EdDSA"],
    });
  } catch (error) {
    throw refusalFromJose(error);
  }

  const header = verified.protectedHeader;
  if (header.typ !== AUTHORITY_JWS_TYPE) {
    throw new AuthorityDocumentRefused("wrong_type", `The document type is ${String(header.typ)}.`);
  }
  if (typeof header.kid !== "string" || !header.kid) {
    throw new AuthorityDocumentRefused("malformed", "The document names no key.");
  }

  const claims = parseJson(verified.payload);
  if (claims.iss !== AUTHORITY_ISSUER) {
    throw new AuthorityDocumentRefused("wrong_issuer", "The document was not issued by the Console.");
  }
  if (typeof claims.aud !== "string" || claims.aud !== input.installationId) {
    throw new AuthorityDocumentRefused("wrong_installation", "The document was issued for another installation.");
  }
  const issuedAt = positiveInteger(claims.iat, "iat");
  const nowSeconds = Math.floor(input.now / 1000);
  // Defence in depth against a Console clock gone wrong or a signing key out of its hands: a document is never issued
  // ahead of this daemon's clock beyond the skew. With `exp` at most an hour after `iat` (below), no document is valid
  // for more than an hour and the skew from now.
  if (issuedAt > nowSeconds + AUTHORITY_CLOCK_SKEW_SECONDS) {
    throw new AuthorityDocumentRefused(
      "issued_in_future",
      `The document was issued ${issuedAt - nowSeconds} s ahead of this machine's clock (at most ${AUTHORITY_CLOCK_SKEW_SECONDS} s allowed): check this machine's clock.`,
    );
  }
  const expiresAt = positiveInteger(claims.exp, "exp");
  if (expiresAt <= issuedAt)
    throw new AuthorityDocumentRefused("malformed", "The document expires before it was issued.");
  if (expiresAt - issuedAt > AUTHORITY_MAX_VALIDITY_SECONDS) {
    throw new AuthorityDocumentRefused("validity_too_long", "The document is valid for more than one hour.");
  }
  if (!input.allowExpired && nowSeconds >= expiresAt) {
    throw new AuthorityDocumentRefused("expired", "The document has expired.");
  }
  const version = positiveInteger(claims.ver, "ver");
  const epoch = positiveInteger(claims.epoch, "epoch");

  const doc = claims.doc;
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    throw new AuthorityDocumentRefused("bad_content", "The document has no content.");
  }
  // Checked before the shape, so this refusal says what it is: a per-person document is never the installation's.
  if (Object.hasOwn(doc, "subject")) {
    throw new AuthorityDocumentRefused(
      "subject_document",
      "The document holds one person's entries only: the ravi login session reads the installation's document only with ravi.admin.",
    );
  }
  const parsed = contentSchema.safeParse(doc);
  if (!parsed.success) {
    throw new AuthorityDocumentRefused("bad_content", "The document content has an unexpected shape.");
  }
  if (parsed.data.installationId !== input.installationId) {
    throw new AuthorityDocumentRefused("wrong_installation", "The document content names another installation.");
  }

  return {
    jws: input.jws,
    kid: header.kid,
    installationId: parsed.data.installationId,
    organizationId: parsed.data.organizationId,
    version,
    epoch,
    issuedAt,
    expiresAt,
    contentHash: createHash("sha256").update(sortedJson(parsed.data)).digest("hex"),
    content: parsed.data,
  };
}

/**
 * What to do with a verified document, given the newest one held for the same installation.
 * - `replace`: it is newer (a higher epoch, or the same epoch and a higher version), or the same version re-signed
 *   with a later expiry;
 * - `keep`: the same version and content, expiring no later than the one held;
 * - `older_version`: a lower epoch, or the same epoch and a lower version. A restore from backup raises the epoch, so
 *   a lower version is accepted only together with a higher epoch;
 * - `version_reused`: the same epoch and version with different content. The Console moves the version whenever the
 *   content changes, so this is never a newer document.
 */
export function compareWithHeld(
  held: AuthorityDocument | null,
  next: AuthorityDocument,
): "replace" | "keep" | "older_version" | "version_reused" {
  if (!held || held.installationId !== next.installationId) return "replace";
  if (next.epoch !== held.epoch) return next.epoch > held.epoch ? "replace" : "older_version";
  if (next.version !== held.version) return next.version > held.version ? "replace" : "older_version";
  if (next.contentHash !== held.contentHash) return "version_reused";
  return next.expiresAt > held.expiresAt ? "replace" : "keep";
}

/** Only Ed25519 public keys with a key id; anything else the Console publishes is ignored. */
export function publicVerificationKeys(value: unknown): JWK[] {
  const keys = (value as { keys?: unknown } | null)?.keys;
  if (!Array.isArray(keys)) return [];
  return keys.flatMap((key): JWK[] => {
    if (!key || typeof key !== "object") return [];
    const candidate = key as Record<string, unknown>;
    if (candidate.kty !== "OKP" || candidate.crv !== "Ed25519") return [];
    if (typeof candidate.x !== "string" || typeof candidate.kid !== "string" || !candidate.kid) return [];
    return [{ kty: "OKP", crv: "Ed25519", x: candidate.x, kid: candidate.kid, alg: "EdDSA", use: "sig" }];
  });
}

function refusalFromJose(error: unknown): AuthorityDocumentRefused {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === "ERR_JWKS_NO_MATCHING_KEY" || code === "ERR_JWKS_MULTIPLE_MATCHING_KEYS") {
    return new AuthorityDocumentRefused(
      "unknown_key",
      "The document was signed by a key the Console does not publish.",
    );
  }
  if (code === "ERR_JWS_SIGNATURE_VERIFICATION_FAILED") {
    return new AuthorityDocumentRefused("bad_signature", "The document signature does not verify.");
  }
  return new AuthorityDocumentRefused("malformed", "The document is not a valid signed document.");
}

function parseJson(payload: Uint8Array): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(new TextDecoder().decode(payload));
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // no-cause: the refusal below is the answer; the parse error says nothing more about a signed payload.
  }
  throw new AuthorityDocumentRefused("malformed", "The document claims are not a JSON object.");
}

function positiveInteger(value: unknown, claim: string): number {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 1) return value;
  throw new AuthorityDocumentRefused("malformed", `The document claim ${claim} is not a positive integer.`);
}

function sortedJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
        .map(([key, entry]) => [key, sortKeys(entry)]),
    );
  }
  return value;
}
