import {
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
} from "node:crypto";
import type { KeyObject } from "node:crypto";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { readActorBindingForActiveLogin } from "../cloud-auth/actor-bindings.js";
import { ConsoleApiClient, getMeWithAutoRefresh } from "../cloud-auth/client.js";
import { CloudAuthError } from "../cloud-auth/errors.js";
import { writeUserOnlyFile } from "../cloud-auth/secret-backends.js";
import { deleteCloudCredentials, readCloudCredentials, writeCloudCredentials } from "../cloud-auth/storage.js";
import { logger } from "../utils/logger.js";
import { getRaviStateDir } from "../utils/paths.js";
import {
  claimLinkIntakeRequest,
  closeLinkIntakeRequest,
  getIntakeRequest,
  IntakeError,
  type IntakeErrorCode,
  normalizeIntakeTarget,
  storeIntakeSecret,
  type IntakeRequest,
} from "./intake.js";
import { authorizeIntakeHandoff, type authorizeIntakeSubject } from "./intake-authorization.js";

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
const log = logger.child("credentials:link-intake");

export const CONSOLE_CREDENTIAL_INTAKES_PATH = "/api/cli/credential-intakes";
export const LINK_INTAKE_HKDF_INFO = "ravi-credential-intake-v1";

/** Named fields per provider; one opaque field otherwise. */
const PROVIDER_FIELDS: Record<string, Array<{ name: string; label: string }>> = {
  omie: [
    { name: "app_key", label: "App Key" },
    { name: "app_secret", label: "App Secret" },
  ],
  // The JSON the page builds ({"app_token","bot_token"}) is what parseSlackSecretPayload reads.
  slack: [
    { name: "app_token", label: "App Token (xapp-)" },
    { name: "bot_token", label: "Bot Token (xoxb-)" },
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
    agentId?: string;
    expiresAt: string;
  }): Promise<{ url: string; expiresAt: string; keyFingerprint?: string }>;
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
  /** The Console account this installation is logged in as (`ravi login`). */
  installationOwner?: () => string | null;
  keyPath?: (requestId: string) => string;
  store?: typeof storeIntakeSecret;
  claim?: typeof claimLinkIntakeRequest;
  get?: typeof getIntakeRequest;
  /** Live authority of the issuing agent and the recipient (default: `authorizeIntakeHandoff`). */
  authorize?: (request: IntakeRequest) => boolean;
  now?: () => number;
}

export function linkIntakeKeyPath(requestId: string, env: NodeJS.ProcessEnv = process.env): string {
  if (!/^[a-f0-9-]{36}$/.test(requestId)) throw new IntakeError("INTAKE_NOT_AVAILABLE");
  return join(getRaviStateDir(env), "credential-intakes", `${requestId}.key`);
}

function defaultConsoleUserForContact(contactId: string): string | null {
  return readActorBindingForActiveLogin(contactId)?.consoleUserId ?? null;
}

function defaultInstallationOwner(): string | null {
  try {
    const id = readCloudCredentials()?.user?.id;
    return typeof id === "string" && id.trim() ? id.trim() : null;
  } catch {
    // no-cause: an unreadable login means there is no owner to receive the request; the caller refuses with a fixed code.
    return null;
  }
}

/** Same fingerprint the Console page shows: the first 16 hex of SHA-256 of the raw public key, in groups of 4. */
export function linkIntakeKeyFingerprint(publicKey: string): string {
  const hex = createHash("sha256").update(Buffer.from(publicKey, "base64url")).digest("hex").slice(0, 16);
  return hex.match(/.{4}/g)!.join(" ");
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
 * The recipient of a link is the owner of this installation, reached through
 * the contact's own `ravi link`. Checked before a request row exists, again
 * when the Console is asked, and again when the value is stored.
 */
export function linkIntakeRecipient(contactId: string, deps: LinkIntakeDeps = {}): string {
  const consoleUserId = (deps.consoleUserForContact ?? defaultConsoleUserForContact)(contactId);
  if (!consoleUserId) throw new IntakeError("INTAKE_RECIPIENT_UNLINKED");
  // Only the owner of this installation may receive its request: the Console
  // refuses anyone else too, so a member cannot collect another's credential.
  const owner = (deps.installationOwner ?? defaultInstallationOwner)();
  if (!owner || owner !== consoleUserId) throw new IntakeError("INTAKE_RECIPIENT_NOT_OWNER");
  return consoleUserId;
}

/**
 * Remove every private key whose request is no longer open: gone, claimed,
 * closed, or past its deadline. The read that holds the envelope removes its
 * own key before it claims the request, so a claimed row never needs one and
 * a process that dies after the claim leaves only the row. Best effort per
 * file: a key that cannot be removed is logged (request id and error code,
 * never the path's contents) and left for the next sweep. A directory that
 * cannot be listed is logged too (error code only), except a missing one,
 * which is the first operation. Neither failure throws, so a stuck file or
 * directory never hides another request's outcome; a failure to read a
 * request row still does.
 */
export function sweepLinkIntakeKeys(deps: LinkIntakeDeps = {}): void {
  const keyPath = deps.keyPath ?? linkIntakeKeyPath;
  const get = deps.get ?? getIntakeRequest;
  const now = (deps.now ?? Date.now)();
  const dir = dirname(keyPath("00000000-0000-0000-0000-000000000000"));
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (error) {
    // no-cause: maintenance only; a missing directory is the first operation, anything else is logged and retried by the next sweep.
    const code = (error as NodeJS.ErrnoException | null)?.code ?? "UNKNOWN";
    if (code !== "ENOENT") {
      log.error("Link intake key directory could not be listed; the next sweep retries it", {
        cause: `${code} on readdir`,
      });
    }
    return;
  }
  for (const name of names) {
    const id = name.endsWith(".key") ? name.slice(0, -4) : "";
    if (!/^[a-f0-9-]{36}$/.test(id)) continue;
    const request = get(id);
    if (!request || request.status !== "open" || request.expiresAt <= now) {
      try {
        rmSync(join(dir, name), { force: true });
      } catch (error) {
        // no-cause: maintenance only; the error code is logged and the next sweep retries this file.
        log.error("Link intake key could not be removed; the next sweep retries it", {
          requestId: id,
          cause: `${(error as NodeJS.ErrnoException | null)?.code ?? "UNKNOWN"} on rm`,
        });
      }
    }
  }
}

/** The page lives only on this installation's Console: same origin, `/credential/<token>`. */
export function linkIntakeUrl(url: string, consoleUrl: string): string {
  let page: URL;
  let consoleOrigin: string;
  try {
    page = new URL(url);
    consoleOrigin = new URL(consoleUrl).origin;
  } catch {
    // no-cause: a malformed URL from the Console is refused with a fixed code; its text is not forwarded.
    throw new IntakeError("INTAKE_LINK_UNAVAILABLE");
  }
  if (
    page.protocol !== "https:" ||
    page.origin !== consoleOrigin ||
    !/^\/credential\/[A-Za-z0-9_-]+$/.test(page.pathname) ||
    page.search ||
    page.hash ||
    // An empty "?" or "#" leaves search and hash empty but is not the canonical link.
    /[?#]/.test(url) ||
    page.username ||
    page.password
  ) {
    throw new IntakeError("INTAKE_LINK_UNAVAILABLE");
  }
  return page.toString();
}

/**
 * Register the link on the Console for an already created request. The
 * private key is written 0600 before the Console call and removed if the
 * Console refuses, so no key outlives a request that never existed remotely.
 */
export async function openLinkIntake(
  request: IntakeRequest,
  deps: LinkIntakeDeps = {},
): Promise<{ url: string; expiresAt: string; keyFingerprint: string }> {
  if (request.delivery !== "link" || !request.recipientContactId) throw new IntakeError("INTAKE_METADATA_INVALID");
  sweepLinkIntakeKeys(deps);
  const consoleUserId = linkIntakeRecipient(request.recipientContactId, deps);
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const keyPath = (deps.keyPath ?? linkIntakeKeyPath)(request.id);
  writeUserOnlyFile(keyPath, privateKey.export({ format: "pem", type: "pkcs8" }).toString());
  const publicKeyB64 = base64url(rawPublicKey(publicKey));
  const keyFingerprint = linkIntakeKeyFingerprint(publicKeyB64);
  try {
    const created = await (deps.console ?? defaultLinkIntakeConsole()).create({
      requestId: request.id,
      target: request.target,
      ...(request.label ? { label: request.label } : {}),
      reason: request.reason,
      fields: linkIntakeFields(request.target),
      publicKey: publicKeyB64,
      recipientConsoleUserId: consoleUserId,
      ...(request.issuerAgentId ? { agentId: request.issuerAgentId } : {}),
      expiresAt: new Date(request.expiresAt).toISOString(),
    });
    // The page shows the Console's fingerprint; it must name this key.
    if (created.keyFingerprint !== undefined && created.keyFingerprint !== keyFingerprint) {
      throw new IntakeError("INTAKE_LINK_UNAVAILABLE");
    }
    return { url: created.url, expiresAt: created.expiresAt, keyFingerprint };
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

/**
 * `pending`: the request was claimed and its write is not confirmed yet. It is
 * the persisted state, answered as is: either another read is storing the
 * value right now, or the store could not confirm the write and the target
 * stays blocked until an operator inspects it (RUNBOOK).
 */
export type LinkIntakeStatus = "open" | "pending" | "stored" | "failed" | "expired";
/** What a status read returns: the state only, never anything derived from the value. */
export interface LinkIntakeOutcome {
  status: LinkIntakeStatus;
}

/** The live check of a link request: its agent must exist and still ask; its recipient must still hold the secret. */
export function authorizeLinkIntake(request: IntakeRequest, check?: typeof authorizeIntakeSubject): boolean {
  return authorizeIntakeHandoff(request, request.recipientContactId, {
    issuerRequired: true,
    ...(check ? { check } : {}),
  });
}

/**
 * Fetch the envelope once and store the value. Idempotent on the local
 * state: a stored or failed request is answered from the database. The
 * clock is read again after the Console answers, so a read that crosses the
 * deadline is refused. When the Console says the envelope was already handed
 * over, another read of this request holds it: this read changes nothing and
 * answers the persisted state (`pending` while that read stores). The read that holds the
 * envelope claims the request before decrypting; from then on every outcome is
 * final (the key is removed, the row is closed and the Console is told), except
 * a write the store cannot confirm, which stays pending for reconciliation and
 * is never reported as failed.
 */
export async function reconcileLinkIntake(requestId: string, deps: LinkIntakeDeps = {}): Promise<LinkIntakeOutcome> {
  const get = deps.get ?? getIntakeRequest;
  const clock = deps.now ?? Date.now;
  const request = get(requestId);
  if (!request || request.delivery !== "link" || !request.recipientContactId) {
    throw new IntakeError("INTAKE_NOT_AVAILABLE");
  }
  sweepLinkIntakeKeys(deps);
  const keyPath = (deps.keyPath ?? linkIntakeKeyPath)(request.id);
  const persisted = persistedLinkOutcome(request);
  if (persisted) return persisted;
  const consoleClient = deps.console ?? defaultLinkIntakeConsole();
  const remote = await consoleClient.fetch(request.id);
  // The deadline is judged at the moment the answer is in hand, not before the request.
  const now = clock();
  if (remote.status === "open") {
    if (request.expiresAt <= now) {
      closeLinkIntakeRequest(request.id, { status: "failed", errorCode: "INTAKE_EXPIRED" }, { now, onlyOpen: true });
      const after = get(request.id);
      if (after?.status === "failed") rmSync(keyPath, { force: true });
      return persistedLinkOutcome(after) ?? { status: "expired" };
    }
    return { status: "open" };
  }
  if (remote.status !== "submitted" || !remote.envelope) {
    // Another read of this request may hold the envelope right now: this read
    // never removes the key nor closes a row that read is about to claim.
    const after = get(request.id);
    const outcome = persistedLinkOutcome(after);
    if (outcome) return outcome;
    if (remote.status === "expired" || request.expiresAt <= now) {
      closeLinkIntakeRequest(request.id, { status: "failed", errorCode: "INTAKE_EXPIRED" }, { now, onlyOpen: true });
      const closed = get(request.id);
      if (closed?.status === "failed") rmSync(keyPath, { force: true });
      return persistedLinkOutcome(closed) ?? { status: "expired" };
    }
    return { status: "pending" };
  }
  const fail = async (code: IntakeErrorCode): Promise<never> => {
    closeLinkIntakeRequest(request.id, { status: "failed", errorCode: code }, { now });
    try {
      await consoleClient.complete(request.id, { status: "failed", code });
    } catch {
      // no-cause: the local row is already closed with its code; a Console that cannot be told keeps its own deadline.
    }
    throw new IntakeError(code);
  };
  try {
    // The Console says who submitted; it must be the recipient's own account,
    // which is still the owner of this installation.
    let expectedUser: string;
    try {
      expectedUser = linkIntakeRecipient(request.recipientContactId, deps);
    } catch {
      // no-cause: an unlinked or replaced owner is reported as the same binding mismatch, without saying which.
      return await fail("INTAKE_BINDING_MISMATCH");
    }
    if (remote.submittedByConsoleUserId !== expectedUser) return await fail("INTAKE_BINDING_MISMATCH");
    if (request.expiresAt <= now) return await fail("INTAKE_EXPIRED");
    let privateKey: string;
    try {
      privateKey = readFileSync(keyPath, "utf8");
    } catch {
      // no-cause: a missing or unreadable key means this installation can no longer open the envelope.
      return await fail("INTAKE_NOT_AVAILABLE");
    }
    // The key now lives only in memory: the file goes before the claim, so a
    // process that dies after it leaves no private key on disk. A key that
    // cannot be removed stops the read before anything is claimed.
    try {
      rmSync(keyPath, { force: true });
    } catch {
      // no-cause: filesystem diagnostics carry paths only; the request closes with one fixed code.
      return await fail("INTAKE_STORE_FAILED");
    }
    // Live authority at the moment of storing, as the Slack modal and the
    // remote destination do: the agent that asked and the person who typed.
    if (!(deps.authorize ?? authorizeLinkIntake)(request)) return await fail("INTAKE_RECIPIENT_DENIED");
    // Claim before the secret is read: only one read of this request reaches the store.
    let claimed: IntakeRequest;
    try {
      claimed = (deps.claim ?? claimLinkIntakeRequest)(request.id, request.recipientContactId, { now });
    } catch (error) {
      // no-cause: a claim refusal is one fixed intake code.
      return await fail(error instanceof IntakeError ? error.code : "INTAKE_STORE_FAILED");
    }
    let secret: string;
    try {
      const plaintext = openLinkEnvelope(request.id, privateKey, remote.envelope);
      secret = linkSecretFromPlaintext(request.target, plaintext);
    } catch (error) {
      // no-cause: crypto and parser errors become one fixed intake code; their text may hold the value.
      return await fail(error instanceof IntakeError ? error.code : "INTAKE_SECRET_INVALID");
    }
    try {
      await (deps.store ?? storeIntakeSecret)(claimed, secret);
    } catch (error) {
      // no-cause: backend text is not forwarded; only the fixed intake code leaves.
      if (error instanceof IntakeError && error.code === "INTAKE_RECONCILIATION_REQUIRED") {
        // The store could not confirm whether the value was written: the row
        // stays pending (target blocked) for the operator, and the Console is
        // not told it failed.
        throw error;
      }
      return await fail(error instanceof IntakeError ? error.code : "INTAKE_STORE_FAILED");
    }
    try {
      await consoleClient.complete(request.id, { status: "stored" });
    } catch {
      // no-cause: the value is stored locally; the Console row expires on its own deadline.
    }
    return { status: "stored" };
  } finally {
    try {
      rmSync(keyPath, { force: true });
    } catch {
      // no-cause: the outcome is already decided and reported; a key left behind is removed by the next sweep.
    }
  }
}

/** The answer a status read gives from the database alone, or null when the request is still open. */
function persistedLinkOutcome(request: IntakeRequest | null | undefined): LinkIntakeOutcome | null {
  if (!request) return { status: "failed" };
  if (request.status === "stored") return { status: "stored" };
  if (request.status === "failed" || request.status === "cancelled") {
    return { status: request.errorCode === "INTAKE_EXPIRED" ? "expired" : "failed" };
  }
  if (request.status === "pending") return { status: "pending" };
  return null;
}

interface ConsoleSession {
  client: ConsoleApiClient;
  accessToken: string;
  consoleUrl: string;
}

async function consoleSession(): Promise<ConsoleSession> {
  const credentials = readCloudCredentials();
  if (!credentials) throw new IntakeError("INTAKE_LINK_UNAVAILABLE");
  const client = new ConsoleApiClient({ consoleUrl: credentials.consoleUrl });
  const { credentials: fresh } = await getMeWithAutoRefresh({
    client,
    credentials,
    // The store's own functions, as they are: the renewal check runs inside the store lock and a refusal removes only the
    // login it was about (the helper recognizes the store's `delete`).
    write: writeCloudCredentials,
    delete: deleteCloudCredentials,
  });
  return { client, accessToken: fresh.accessToken, consoleUrl: credentials.consoleUrl };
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
      if (!url || !expiresAt) throw new IntakeError("INTAKE_LINK_UNAVAILABLE");
      const keyFingerprint = stringField(answer?.keyFingerprint);
      return {
        url: linkIntakeUrl(url, session.consoleUrl),
        expiresAt,
        ...(keyFingerprint ? { keyFingerprint } : {}),
      };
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
