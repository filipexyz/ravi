/**
 * Encrypt a credential in the browser to the key of the installation that
 * asked for it. Must match `src/credentials/link-intake.ts` in ravi.bot:
 * ECDH P-256 with a fresh key per submission, HKDF-SHA256 (salt = request id,
 * info = "ravi-credential-intake-v1") and AES-256-GCM with the request id as
 * additional data. Only this envelope leaves the page.
 */

export const CREDENTIAL_INTAKE_HKDF_INFO = "ravi-credential-intake-v1";

export type SealedCredential = { epk: string; iv: string; ct: string };

function toBase64url(bytes: ArrayBuffer | Uint8Array): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = "";
  for (const byte of view) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64url(value: string): Uint8Array<ArrayBuffer> {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((value.length + 3) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

export async function sealCredential(input: {
  requestId: string;
  publicKey: string;
  fields: Record<string, string>;
  subtle?: SubtleCrypto;
  random?: (bytes: Uint8Array<ArrayBuffer>) => Uint8Array<ArrayBuffer>;
}): Promise<SealedCredential> {
  const subtle = input.subtle ?? globalThis.crypto.subtle;
  const random = input.random ?? ((bytes: Uint8Array<ArrayBuffer>) => globalThis.crypto.getRandomValues(bytes));
  const encoder = new TextEncoder();
  const recipient = await subtle.importKey("raw", fromBase64url(input.publicKey), { name: "ECDH", namedCurve: "P-256" }, false, []);
  const ephemeral = (await subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
  const shared = await subtle.deriveBits({ name: "ECDH", public: recipient }, ephemeral.privateKey, 256);
  const hkdf = await subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  const key = await subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: encoder.encode(input.requestId), info: encoder.encode(CREDENTIAL_INTAKE_HKDF_INFO) },
    hkdf,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt"],
  );
  const iv = random(new Uint8Array(new ArrayBuffer(12)));
  const plaintext = encoder.encode(JSON.stringify({ fields: input.fields }));
  const ct = await subtle.encrypt({ name: "AES-GCM", iv, additionalData: encoder.encode(input.requestId) }, key, plaintext);
  plaintext.fill(0);
  return {
    epk: toBase64url(await subtle.exportKey("raw", ephemeral.publicKey)),
    iv: toBase64url(iv),
    ct: toBase64url(ct),
  };
}
