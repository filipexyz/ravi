/**
 * The owner claim code: twelve symbols of Crockford base32 (60 bits), shown as
 * `XXXX-XXXX-XXXX`. Only its SHA-256 is stored; the code itself is shown once,
 * to whoever issued it, and is never logged.
 */
import { createHash, randomInt } from "node:crypto";

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const OWNER_CLAIM_CODE_LENGTH = 12;

export function generateOwnerClaimCode(): string {
  let raw = "";
  for (let index = 0; index < OWNER_CLAIM_CODE_LENGTH; index += 1) raw += ALPHABET[randomInt(ALPHABET.length)];
  return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
}

/**
 * The canonical form of what a person typed: upper case, separators dropped,
 * the letters people confuse read the way Crockford reads them (O as 0, I and
 * L as 1). Null when it is not twelve symbols of the alphabet.
 */
export function normalizeOwnerClaimCode(value: string): string | null {
  const compact = value.toUpperCase().replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
  if (compact.length !== OWNER_CLAIM_CODE_LENGTH) return null;
  for (const char of compact) if (!ALPHABET.includes(char)) return null;
  return compact;
}

export function hashOwnerClaimCode(normalized: string): string {
  return createHash("sha256").update(`ravi-owner-claim:${normalized}`).digest("hex");
}

// A message that is only a code, with an optional word before it ("código 7KQ2-9XHM-...").
const CODE_MESSAGE =
  /^(?:c[oó]digo|codigo|code|claim)?\s*:?\s*([0-9a-z]{4}[\s-]?[0-9a-z]{4}[\s-]?[0-9a-z]{4})\s*[.!]?$/i;

/**
 * The code a person sent, when the message is just a code. A channel prompt
 * may carry a header line before the person's own text (`[Slack ... ] name: `);
 * only the last line counts, without that header.
 */
export function extractOwnerClaimCode(text: string): string | null {
  const lines = text.trim().split("\n");
  const last = (lines[lines.length - 1] ?? "").trim().replace(/^\[[^\]]*\]\s*[^:\n]{0,120}:\s*/, "");
  const match = CODE_MESSAGE.exec(last.trim());
  if (!match?.[1]) return null;
  return normalizeOwnerClaimCode(match[1]);
}
