// Fingerprint of a release trust anchor, for a human to compare with the value
// written on paper when the key was generated. One module for the signer (F1) and the client (F3):
// SHA-256 over the 32 raw bytes of the Ed25519 public key (`publicKey`, 64 hex),
// as 64 lowercase hex characters; for reading aloud or on paper, the same value in
// 8 groups of 8 separated by spaces (formatFingerprint).
// BUILTINS ONLY: the signing job imports this file without installing anything (release/signer/release-tools.ts).
// The client's reading of the operator's anchor file and R's notice live in anchor-notice.ts.
// Independent check for the operator (needs only jq, xxd and sha256sum/shasum):
//   jq -r .publicKey <anchor.json> | xxd -r -p | sha256sum
// Vector: public key bytes 00..1f -> 630dcd2966c4336691125448bbb25b4ff412a49c732db2c8abc1b8581bd710dd
import { createHash } from "node:crypto";

export function anchorFingerprint(anchor: { publicKey: string }): string {
  if (typeof anchor?.publicKey !== "string" || !/^[0-9a-f]{64}$/.test(anchor.publicKey)) {
    throw new Error("GitHub distribution refused: invalid trust anchor public key");
  }
  return createHash("sha256").update(Buffer.from(anchor.publicKey, "hex")).digest("hex");
}

export function formatFingerprint(fingerprint: string): string {
  if (!/^[0-9a-f]{64}$/.test(fingerprint)) throw new Error("invalid fingerprint");
  return fingerprint.match(/.{8}/g)!.join(" ");
}

/** The fingerprint of an Ed25519 public key given as 64 hex characters (the anchor's `publicKey`), both forms. */
export function publicKeyFingerprint(publicKey: string): { hex: string; grouped: string } {
  const hex = anchorFingerprint({ publicKey });
  return { hex, grouped: formatFingerprint(hex) };
}
