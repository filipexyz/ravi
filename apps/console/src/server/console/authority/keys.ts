// Signing keys of the authority document (spec console/authority, "Keys").
//
// The Console signs every installation's authority document with an Ed25519 key it keeps in its own configuration:
//
// - `RAVI_AUTHORITY_SIGNING_KEY`: the key that signs now.
// - `RAVI_AUTHORITY_SIGNING_KEY_NEXT` (optional): published in the JWKS before a rotation, so daemons already trust it
//   when it starts signing. A rotation moves NEXT to the active slot and the old active key to NEXT for a while.
//
// Each value is an Ed25519 private key, PKCS#8, as base64 DER (one line, what the standalone installer writes) or PEM.
// The key id is derived from the public key, so nothing else has to be configured. No other service is involved: the
// same code signs on Vercel and on a standalone host.

import { createHash, createPrivateKey, createPublicKey, type KeyObject } from "node:crypto";

import { exportJWK, type JWK } from "jose";

export const AUTHORITY_SIGNING_KEY_ENV = "RAVI_AUTHORITY_SIGNING_KEY";
export const AUTHORITY_SIGNING_KEY_NEXT_ENV = "RAVI_AUTHORITY_SIGNING_KEY_NEXT";

export type AuthoritySigningKey = {
  kid: string;
  privateKey: KeyObject;
  publicKey: KeyObject;
};

export type AuthorityKeys = {
  /** The key that signs. Null when the Console has no key configured: documents cannot be issued. */
  active: AuthoritySigningKey | null;
  /** Every key a daemon should trust: the active one first, then NEXT. */
  published: AuthoritySigningKey[];
};

export class AuthorityKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuthorityKeyError";
  }
}

let cached: { active: string; next: string; keys: AuthorityKeys } | null = null;

/** The configured keys. A malformed or non-Ed25519 value throws: a wrong key must not sign silently. */
export function loadAuthorityKeys(env: Readonly<Record<string, string | undefined>> = process.env): AuthorityKeys {
  const active = env[AUTHORITY_SIGNING_KEY_ENV]?.trim() ?? "";
  const next = env[AUTHORITY_SIGNING_KEY_NEXT_ENV]?.trim() ?? "";
  if (cached && cached.active === active && cached.next === next) return cached.keys;

  const activeKey = active ? parseSigningKey(active, AUTHORITY_SIGNING_KEY_ENV) : null;
  const nextKey = next ? parseSigningKey(next, AUTHORITY_SIGNING_KEY_NEXT_ENV) : null;
  const published = [activeKey, nextKey].filter((key): key is AuthoritySigningKey => key !== null);
  const unique = published.filter((key, index) => published.findIndex((other) => other.kid === key.kid) === index);
  const keys: AuthorityKeys = { active: activeKey, published: unique };
  cached = { active, next, keys };
  return keys;
}

/** The public half of every published key, as the JWKS daemons fetch. */
export async function authorityJwks(keys: AuthorityKeys): Promise<{ keys: JWK[] }> {
  const jwks: JWK[] = [];
  for (const key of keys.published) {
    const jwk = await exportJWK(key.publicKey);
    jwks.push({ kty: jwk.kty, crv: jwk.crv, x: jwk.x, kid: key.kid, alg: "EdDSA", use: "sig" });
  }
  return { keys: jwks };
}

function parseSigningKey(value: string, name: string): AuthoritySigningKey {
  let privateKey: KeyObject;
  try {
    privateKey = value.startsWith("-----BEGIN")
      ? createPrivateKey({ key: value, format: "pem" })
      : createPrivateKey({ key: Buffer.from(value, "base64"), format: "der", type: "pkcs8" });
  } catch {
    throw new AuthorityKeyError(`${name} is not a PKCS#8 private key (base64 DER or PEM).`);
  }
  if (privateKey.asymmetricKeyType !== "ed25519") {
    throw new AuthorityKeyError(`${name} must be an Ed25519 key.`);
  }
  const publicKey = createPublicKey(privateKey);
  const raw = publicKey.export({ format: "der", type: "spki" });
  const kid = createHash("sha256").update(raw).digest("base64url").slice(0, 16);
  return { kid, privateKey, publicKey };
}

/** Test seam: forget the parsed keys. */
export function resetAuthorityKeysForTests(): void {
  cached = null;
}
