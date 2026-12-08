import {
  createDecipheriv,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
} from "node:crypto";
import type { KeyObject } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { readActorBindingForActiveLogin } from "../cloud-auth/actor-bindings.js";
import { ConsoleApiClient, getMeWithAutoRefresh } from "../cloud-auth/client.js";
import { CloudAuthError } from "../cloud-auth/errors.js";
import { writeUserOnlyFile } from "../cloud-auth/secret-backends.js";
import { deleteCloudCredentials, readCloudCredentials, writeCloudCredentials } from "../cloud-auth/storage.js";
import type { CloudCredentials } from "../cloud-auth/types.js";
import { getRaviStateDir } from "../utils/paths.js";
import {
  claimLinkIntakeRequest,
  completeIntakeRequest,
  getIntakeRequest,
  IntakeError,
  normalizeIntakeTarget,
  storeIntakeSecret,
  type IntakeRequest,
} from "./intake.js";

/**
 * Link delivery of a credential request.
 *
 * The installation creates a fresh P-256 key pair per request and sends only
 * the public key to the Console. The Console page, opened by the verified
 * recipient, encrypts the value in the browser (ECDH + HKDF-SHA256 +
 * AES-256-GCM, bound to the request id) and the Console keeps only that
 * envelope. The installation fetches it once, decrypts it here and writes it
 * through the same store as the Slack modal. The Console never holds the
 * value in clear; the agent only ever sees the request id, the link and the
 * outcome.
 */
export const CONSOLE_CREDENTIAL_INTAKES_PATH = "/api/cli/credential-intakes";
export const LINK_INTAKE_HKDF_INFO = "ravi-credential-intake-v1";

/** Named fields per provider; one opaque field otherwise. */
const PROVIDER_FIELDS: Record<string, Array<{ name: string; label: string }>> = {
  omie: [
    { name: "app_key", label: "App Key" },
    { name: "app_secret", label: "App Secret" },
  ],
};
const DEFAULT_FIELDS = [{ name: "value", label: "Valor" }];

export function linkIntakeFields(target: string): Array<{ name: string; label: string }> {
  const parsed = normalizeIntakeTarget(target);
  return parsed.kind === "connection" ? (PROVIDER_FIELDS[parsed.provider] ?? DEFAULT_FIELDS) : DEFAULT_FIELDS;
}

export interface LinkIntakeEnvelope {
  epk: string;
  iv: string;
  ct: string;
}

export interface LinkIntakeConsole {
  create(input: {
    requestId: string;
    target: string;
    label?: string;
    reason: string;
    fields: Array<{ name: string; label: string }>;
    publicKey: string;
    recipientConsoleUserId: string;
    expiresAt: string;
  }): Promise<{ url: string; expiresAt: string }>;
  fetch(requestId: string): Promise<{
    status: "open" | "submitted" | "expired" | "consumed";
    envelope?: LinkIntakeEnvelope;
    submittedByConsoleUserId?: string;
  }>;
  complete(requestId: string, result: { status: "stored" | "failed"; code?: string }): Promise<void>;
}

export interface LinkIntakeDeps {
  console?: LinkIntakeConsole;
  consoleUserForContact?: (contactId: string) => string | null;
  keyPath?: (requestId: string) => string;
  store?: typeof storeIntakeSecret;
  claim?: typeof claimLinkIntakeRequest;
  get?: typeof getIntakeRequest;
  now?: () => number;
}

export function linkIntakeKeyPath(requestId: string, env: NodeJS.ProcessEnv = process.env): string {
  if (!/^[a-f0-9-]{36}$/.test(requestId)) throw new IntakeError("INTAKE_NOT_AVAILABLE");
  return join(getRaviStateDir(env), "credential-intakes", `${requestId}.key`);
}

function defaultConsoleUserForContact(contactId: string): string | null {
  return readActorBindingForActiveLogin(contactId)?.consoleUserId ?? null;
}

function base64url(buffer: Buffer): string {
  return buffer.toString("base64url");
}

function fromBase64url(value: unknown, expectedLength?: number): Buffer {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value)) throw new IntakeError("INTAKE_SECRET_INVALID");
  const buffer = Buffer.from(value, "base64url");
  if (expectedLength !== undefined && buffer.length !== expectedLength) throw new IntakeError("INTAKE_SECRET_INVALID");
  return buffer;
}

/** Uncompressed P-256 point (0x04 || x || y), the form WebCrypto imports as "raw". */
function rawPublicKey(publicKey: KeyObject): Buffer {
  const jwk = publicKey.export({ format: "jwk" });
  if (!jwk.x || !jwk.y) throw new IntakeError("INTAKE_STORE_FAILED");
  return Buffer.concat([Buffer.from([0x04]), Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url")]);
}

function publicKeyFromRaw(raw: Buffer): KeyObject {
  if (raw.length !== 65 || raw[0] !== 0x04) throw new IntakeError("INTAKE_SECRET_INVALID");
  return createPublicKey({
    key: { kty: "EC", crv: "P-256", x: base64url(raw.subarray(1, 33)), y: base64url(raw.subarray(33, 65)) },
    format: "jwk",
  });
}

/** Decrypt an envelope with this request's private key. The plaintext never leaves this function's caller. */
export function openLinkEnvelope(requestId: string, privateKeyPem: string, envelope: LinkIntakeEnvelope): string {
  try {
    const privateKey = createPrivateKey(privateKeyPem);
    const epk = publicKeyFromRaw(fromBase64url(envelope.epk, 65));
    const shared = diffieHellman({ privateKey, publicKey: epk });
    const key = Buffer.from(
      hkdfSync("sha256", shared, Buffer.from(requestId, "utf8"), Buffer.from(LINK_INTAKE_HKDF_INFO, "utf8"), 32),
    );
    const iv = fromBase64url(envelope.iv, 12);
    const sealed = fromBase64url(envelope.ct);
    if (sealed.length <= 16) throw new IntakeError("INTAKE_SECRET_INVALID");
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(Buffer.from(requestId, "utf8"));
    decipher.setAuthTag(sealed.subarray(sealed.length - 16));
    return Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - 16)), decipher.final()]).toString("utf8");
  } catch {
    // no-cause: crypto diagnostics may carry envelope bytes; expose only the fixed intake code.
    throw new IntakeError("INTAKE_SECRET_INVALID");
  }
}

/** Turn the page's named fields into the value the store expects. */
export function linkSecretFromPlaintext(target: string, plaintext: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(plaintext);
  } catch {
    // no-cause: the parser error would quote the secret.
    throw new IntakeError("INTAKE_SECRET_INVALID");
  }
  const fields = linkIntakeFields(target);
  const values = (parsed as { fields?: Record<string, unknown> } | null)?.fields;
  if (!values || typeof values !== "object") throw new IntakeError("INTAKE_SECRET_INVALID");
  const out: Record<string, string> = {};
  for (const field of fields) {
    const value = values[field.name];
    if (typeof value !== "string" || !value.trim()) throw new IntakeError("INTAKE_SECRET_INVALID");
    out[field.name] = value.trim();
  }
  if (Object.keys(values).length !== fields.length) throw new IntakeError("INTAKE_SECRET_INVALID");
  return fields.length === 1 ? out[fields[0]!.name]! : JSON.stringify(out);
}

/**
 * Register the link on the Console for an already created request. The
 * private key is written 0600 before the Console call and removed if the
 * Console refuses, so no key outlives a request that never existed remotely.
 */
export async function openLinkIntake(
  request: IntakeRequest,
  deps: LinkIntakeDeps = {},
): Promise<{ url: string; expiresAt: string }> {
  if (request.delivery !== "link" || !request.recipientContactId) throw new IntakeError("INTAKE_METADATA_INVALID");
  const consoleUserId = (deps.consoleUserForContact ?? defaultConsoleUserForContact)(request.recipientContactId);
  if (!consoleUserId) throw new IntakeError("INTAKE_RECIPIENT_UNLINKED");
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const keyPath = (deps.keyPath ?? linkIntakeKeyPath)(request.id);
  writeUserOnlyFile(keyPath, privateKey.export({ format: "pem", type: "pkcs8" }).toString());
  try {
    return await (deps.console ?? defaultLinkIntakeConsole()).create({
      requestId: request.id,
      target: request.target,
      ...(request.label ? { label: request.label } : {}),
      reason: request.reason,
      fields: linkIntakeFields(request.target),
      publicKey: base64url(rawPublicKey(publicKey)),
      recipientConsoleUserId: consoleUserId,
      expiresAt: new Date(request.expiresAt).toISOString(),
    });
  } catch (error) {
    // no-cause: a Console 404 only says it has no credential intake; its body is not forwarded to the agent.
    rmSync(keyPath, { force: true });
    if (error instanceof IntakeError) throw error;
    if (error instanceof CloudAuthError && (error.code === "NOT_FOUND" || error.status === 404)) {
      throw new IntakeError("INTAKE_LINK_UNAVAILABLE");
    }
    throw error;
  }
}

export type LinkIntakeStatus = "open" | "stored" | "failed" | "expired";

/**
 * Fetch the envelope once and store the value. Idempotent on the local
 * state: a stored or failed request is answered from the database.
 */
export async function reconcileLinkIntake(
  requestId: string,
  deps: LinkIntakeDeps = {},
): Promise<{ status: LinkIntakeStatus; fingerprint?: string }> {
  const get = deps.get ?? getIntakeRequest;
  const now = (deps.now ?? Date.now)();
  const request = get(requestId);
  if (!request || request.delivery !== "link" || !request.recipientContactId) {
    throw new IntakeError("INTAKE_NOT_AVAILABLE");
  }
  const keyPath = (deps.keyPath ?? linkIntakeKeyPath)(request.id);
  if (request.status === "stored")
    return { status: "stored", ...(request.fingerprint ? { fingerprint: request.fingerprint } : {}) };
  if (request.status === "failed" || request.status === "cancelled") return { status: "failed" };
  if (request.status === "pending") throw new IntakeError("INTAKE_RECONCILIATION_REQUIRED");
  const consoleClient = deps.console ?? defaultLinkIntakeConsole();
  const remote = await consoleClient.fetch(request.id);
  if (remote.status === "open") {
    if (request.expiresAt <= now) {
      rmSync(keyPath, { force: true });
      return { status: "expired" };
    }
    return { status: "open" };
  }
  if (remote.status !== "submitted" || !remote.envelope) {
    rmSync(keyPath, { force: true });
    return { status: remote.status === "expired" ? "expired" : "failed" };
  }
  // The Console says who submitted; it must be the recipient's own account.
  const expectedUser = (deps.consoleUserForContact ?? defaultConsoleUserForContact)(request.recipientContactId);
  if (!expectedUser || remote.submittedByConsoleUserId !== expectedUser) {
    rmSync(keyPath, { force: true });
    await consoleClient.complete(request.id, { status: "failed", code: "INTAKE_BINDING_MISMATCH" });
    throw new IntakeError("INTAKE_BINDING_MISMATCH");
  }
  if (!existsSync(keyPath)) throw new IntakeError("INTAKE_NOT_AVAILABLE");
  const claimed = (deps.claim ?? claimLinkIntakeRequest)(request.id, request.recipientContactId, { now });
  try {
    const plaintext = openLinkEnvelope(request.id, readFileSync(keyPath, "utf8"), remote.envelope);
    const secret = linkSecretFromPlaintext(request.target, plaintext);
    const receipt = await (deps.store ?? storeIntakeSecret)(claimed, secret);
    await consoleClient.complete(request.id, { status: "stored" });
    return { status: "stored", fingerprint: receipt.fingerprint };
  } catch (error) {
    if (error instanceof IntakeError && error.code === "INTAKE_SECRET_INVALID") {
      completeIntakeRequest(request.id, { status: "failed", errorCode: "INTAKE_SECRET_INVALID" });
      await consoleClient.complete(request.id, { status: "failed", code: "INTAKE_SECRET_INVALID" });
    }
    throw error;
  } finally {
    rmSync(keyPath, { force: true });
  }
}

interface ConsoleSession {
  client: ConsoleApiClient;
  accessToken: string;
}

async function consoleSession(): Promise<ConsoleSession> {
  const credentials = readCloudCredentials();
  if (!credentials) throw new IntakeError("INTAKE_LINK_UNAVAILABLE");
  const client = new ConsoleApiClient({ consoleUrl: credentials.consoleUrl });
  const { credentials: fresh } = await getMeWithAutoRefresh({
    client,
    credentials,
    write: (c: CloudCredentials) => writeCloudCredentials(c),
    delete: () => deleteCloudCredentials(),
  });
  return { client, accessToken: fresh.accessToken };
}

function stringField(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

export function defaultLinkIntakeConsole(): LinkIntakeConsole {
  return {
    async create(input) {
      const session = await consoleSession();
      const answer = (await session.client.requestJson<unknown>(
        "POST",
        CONSOLE_CREDENTIAL_INTAKES_PATH,
        input,
        session.accessToken,
      )) as Record<string, unknown> | null;
      const url = stringField(answer?.url);
      const expiresAt = stringField(answer?.expiresAt);
      if (!url || !expiresAt || !/^https:\/\//.test(url)) throw new IntakeError("INTAKE_LINK_UNAVAILABLE");
      return { url, expiresAt };
    },
    async fetch(requestId) {
      const session = await consoleSession();
      const answer = (await session.client.requestJson<unknown>(
        "GET",
        `${CONSOLE_CREDENTIAL_INTAKES_PATH}/${encodeURIComponent(requestId)}`,
        undefined,
        session.accessToken,
      )) as Record<string, unknown> | null;
      const status = answer?.status;
      if (status !== "open" && status !== "submitted" && status !== "expired" && status !== "consumed") {
        throw new IntakeError("INTAKE_LINK_UNAVAILABLE");
      }
      const envelope = answer?.envelope as Record<string, unknown> | undefined;
      return {
        status,
        ...(envelope
          ? {
              envelope: {
                epk: String(envelope.epk ?? ""),
                iv: String(envelope.iv ?? ""),
                ct: String(envelope.ct ?? ""),
              },
            }
          : {}),
        ...(stringField(answer?.submittedByConsoleUserId)
          ? { submittedByConsoleUserId: stringField(answer?.submittedByConsoleUserId) }
          : {}),
      };
    },
    async complete(requestId, result) {
      const session = await consoleSession();
      await session.client.requestJson<unknown>(
        "POST",
        `${CONSOLE_CREDENTIAL_INTAKES_PATH}/${encodeURIComponent(requestId)}/complete`,
        result,
        session.accessToken,
      );
    },
  };
}
