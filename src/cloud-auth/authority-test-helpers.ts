// Test helpers: sign authority documents exactly as the Console does (ravi-console, src/server/console/authority).

import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";

export const TEST_INSTALLATION = "11111111-1111-4111-8111-111111111111";
export const TEST_ORGANIZATION = "22222222-2222-4222-8222-222222222222";

export type TestSigner = { kid: string; jwk: JWK; privateKey: CryptoKey };

export async function testSigner(kid: string): Promise<TestSigner> {
  const { publicKey, privateKey } = await generateKeyPair("EdDSA", { crv: "Ed25519", extractable: true });
  const jwk = await exportJWK(publicKey);
  return { kid, jwk: { kty: jwk.kty, crv: jwk.crv, x: jwk.x, kid, alg: "EdDSA", use: "sig" }, privateKey };
}

export function testContent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    typ: "ravi.authority",
    v: 1,
    installationId: TEST_INSTALLATION,
    organizationId: TEST_ORGANIZATION,
    people: [
      {
        contactId: "contact-1",
        consoleUserId: "user-1",
        platformIdentities: { slack: "U1" },
        actions: ["ravi.exec", "ravi.admin"],
      },
    ],
    agents: [],
    surfaces: [],
    ...overrides,
  };
}

/** Seconds, like the JWT claims. */
export function seconds(ms: number): number {
  return Math.floor(ms / 1000);
}

export async function signTestDocument(
  signer: TestSigner,
  input: {
    version?: number;
    epoch?: number;
    issuedAt: number;
    expiresAt?: number;
    content?: Record<string, unknown>;
    audience?: string;
    issuer?: string;
    typ?: string;
    claims?: Record<string, unknown>;
  },
): Promise<string> {
  return new SignJWT({
    ver: input.version ?? 1,
    epoch: input.epoch ?? 1,
    doc: input.content ?? testContent(),
    ...(input.claims ?? {}),
  })
    .setProtectedHeader({ alg: "EdDSA", kid: signer.kid, typ: input.typ ?? "ravi-authority+jws" })
    .setIssuer(input.issuer ?? "ravi-console")
    .setAudience(input.audience ?? TEST_INSTALLATION)
    .setIssuedAt(input.issuedAt)
    .setExpirationTime(input.expiresAt ?? input.issuedAt + 3600)
    .sign(signer.privateKey);
}
