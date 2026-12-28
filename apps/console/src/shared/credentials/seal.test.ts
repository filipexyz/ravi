import { describe, expect, test } from "bun:test";
import { createDecipheriv, createPublicKey, diffieHellman, generateKeyPairSync, hkdfSync, type KeyObject } from "node:crypto";

import { CREDENTIAL_INTAKE_HKDF_INFO, sealCredential } from "./seal";

// The installation side, written independently of seal.ts with node:crypto,
// exactly as ravi.bot's src/credentials/link-intake.ts opens an envelope.
function rawPublicKey(publicKey: KeyObject): string {
  const jwk = publicKey.export({ format: "jwk" });
  return Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, "base64url"), Buffer.from(jwk.y!, "base64url")]).toString(
    "base64url",
  );
}

function open(requestId: string, privateKey: KeyObject, envelope: { epk: string; iv: string; ct: string }): string {
  const raw = Buffer.from(envelope.epk, "base64url");
  const epk = createPublicKey({
    key: { kty: "EC", crv: "P-256", x: raw.subarray(1, 33).toString("base64url"), y: raw.subarray(33, 65).toString("base64url") },
    format: "jwk",
  });
  const shared = diffieHellman({ privateKey, publicKey: epk });
  const key = Buffer.from(hkdfSync("sha256", shared, Buffer.from(requestId), Buffer.from(CREDENTIAL_INTAKE_HKDF_INFO), 32));
  const sealed = Buffer.from(envelope.ct, "base64url");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(envelope.iv, "base64url"));
  decipher.setAAD(Buffer.from(requestId));
  decipher.setAuthTag(sealed.subarray(sealed.length - 16));
  return Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - 16)), decipher.final()]).toString("utf8");
}

describe("sealCredential", () => {
  const requestId = "0f4a6b1e-2c3d-4e5f-8a9b-0c1d2e3f4a5b";

  test("the installation opens what the page sealed, and only the named fields travel", async () => {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const envelope = await sealCredential({
      requestId,
      publicKey: rawPublicKey(publicKey),
      fields: { app_key: "k-123", app_secret: "s-456" },
    });
    expect(envelope.epk).toHaveLength(87);
    expect(envelope.iv).toHaveLength(16);
    expect(JSON.stringify(envelope)).not.toContain("s-456");
    expect(JSON.parse(open(requestId, privateKey, envelope))).toEqual({ fields: { app_key: "k-123", app_secret: "s-456" } });
  });

  test("an envelope is bound to its request id", async () => {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const envelope = await sealCredential({ requestId, publicKey: rawPublicKey(publicKey), fields: { value: "v" } });
    expect(() => open("11111111-2222-4333-8444-5a5a5a5a5a5a", privateKey, envelope)).toThrow();
  });

  test("another installation's key cannot open it", async () => {
    const recipient = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const stranger = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const envelope = await sealCredential({ requestId, publicKey: rawPublicKey(recipient.publicKey), fields: { value: "v" } });
    expect(() => open(requestId, stranger.privateKey, envelope)).toThrow();
  });
});
