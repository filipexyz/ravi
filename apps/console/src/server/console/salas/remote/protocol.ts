// Wire protocol between the Console (request-scoped) and the Salas room host (long-running, on the media VM).
//
// - Console -> host: short orders signed with the Console's Salas-only Ed25519 key. The host holds only the public
//   key, so it can verify orders but never issue one.
// - host -> Console: re-checks signed with the host's own Ed25519 key (its pilot identity). The Console holds only
//   that public key.
// - Each check handed to the host is an opaque reference sealed with a key only the Console has (AES-256-GCM). It
//   carries the session id and stored token hash the check needs; the host cannot read or alter it.
//
// No database credential, Pages cookie, Pages session key or Console-wide token ever reaches the host.
import { createCipheriv, createDecipheriv, createHash, createPrivateKey, createPublicKey, randomBytes, randomUUID,
  sign, verify, type KeyObject } from "node:crypto";
import { z } from "zod";

export const ORDER_HEADER = "x-ravi-salas-order";
export const ORDER_TTL_MS = 30_000;
const SKEW_MS = 5_000;

export type Party = "console" | "room-host";

const b64url = (buf: Buffer) => buf.toString("base64url");

function digest(body: string) {
  return createHash("sha256").update(body).digest("base64url");
}

function material(from: Party, to: Party, path: string, iat: number, exp: number, jti: string, body: string) {
  return Buffer.from(["ravi-salas-order/v1", from, to, path, iat, exp, jti, digest(body)].join("\n"));
}

/** Signs one order for `path`. The signature covers sender, audience, path, time window, id and body digest. */
export function signOrder(privateKey: KeyObject, from: Party, to: Party, path: string, body: string, now = Date.now()) {
  const iat = now, exp = now + ORDER_TTL_MS, jti = randomUUID();
  const sig = sign(null, material(from, to, path, iat, exp, jti, body), privateKey);
  return `v1.${iat}.${exp}.${jti}.${b64url(sig)}`;
}

/** Verifies an order and returns its id (for single use), or null. */
export function verifyOrder(publicKey: KeyObject, from: Party, to: Party, path: string, body: string,
  header: string | null, now = Date.now()): { jti: string; exp: number } | null {
  const match = header?.match(/^v1\.(\d{13})\.(\d{13})\.([0-9a-f-]{36})\.([A-Za-z0-9_-]{86})$/);
  if (!match) return null;
  const iat = Number(match[1]), exp = Number(match[2]), jti = match[3]!;
  if (exp <= iat || exp - iat > ORDER_TTL_MS || now < iat - SKEW_MS || now > exp) return null;
  const ok = verify(null, material(from, to, path, iat, exp, jti, body), publicKey, Buffer.from(match[4]!, "base64url"));
  return ok ? { jti, exp } : null;
}

/** Remembers order ids until they expire, so each order acts once. */
export function replayGuard(now = () => Date.now(), capacity = 100_000) {
  const seen = new Map<string, number>();
  return (order: { jti: string; exp: number }) => {
    const t = now();
    for (const [id, exp] of seen) if (exp < t) seen.delete(id);
    if (seen.has(order.jti)) return false;
    // Full of live ids: refuse (fail closed) rather than forget one that could be replayed.
    if (seen.size >= capacity) return false;
    seen.set(order.jti, order.exp);
    return true;
  };
}

export function privateKeyFrom(value: string | undefined): KeyObject | null {
  if (!value?.trim()) return null;
  try {
    const key = createPrivateKey(Buffer.from(value.trim(), "base64").toString("utf8"));
    return key.asymmetricKeyType === "ed25519" ? key : null;
  } catch {
    return null;
  }
}

export function publicKeyFrom(value: string | undefined): KeyObject | null {
  if (!value?.trim()) return null;
  try {
    const key = createPublicKey(Buffer.from(value.trim(), "base64").toString("utf8"));
    return key.asymmetricKeyType === "ed25519" ? key : null;
  } catch {
    return null;
  }
}

/** What the Console needs to re-run one #202 room check later. Sealed: only the Console reads it. */
export const checkRefBody = z.strictObject({
  entryId: z.enum(["ravi.salas.rooms.enter", "ravi.salas.rooms.conduct", "ravi.salas.rooms.end"]),
  purpose: z.enum(["action", "ownership"]),
  sessionId: z.string().min(1).max(128),
  userId: z.string().min(1).max(128),
  host: z.string().min(1).max(253),
  tokenHash: z.string().min(1).max(256),
  initialReleaseId: z.string().max(128).nullable(),
  organizationId: z.string().min(1).max(128),
  projectId: z.string().min(1).max(128),
  pageSiteId: z.string().min(1).max(128),
  requestId: z.string().min(1).max(128),
  exp: z.number().int(),
});
export type CheckRefBody = z.infer<typeof checkRefBody>;
export const REF_TTL_MS = 12 * 60 * 60 * 1000;

export function refKeyFrom(value: string | undefined): Buffer | null {
  if (!value?.trim()) return null;
  const key = Buffer.from(value.trim(), "base64");
  return key.length === 32 ? key : null;
}

export function sealRef(key: Buffer, body: CheckRefBody): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from("ravi-salas-ref/v1"));
  const data = Buffer.concat([cipher.update(JSON.stringify(body), "utf8"), cipher.final()]);
  return `r1.${b64url(iv)}.${b64url(data)}.${b64url(cipher.getAuthTag())}`;
}

export function openRef(key: Buffer, sealed: unknown, now = Date.now()): CheckRefBody | null {
  if (typeof sealed !== "string" || sealed.length > 4096) return null;
  const match = sealed.match(/^r1\.([A-Za-z0-9_-]{16})\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{22})$/);
  if (!match) return null;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(match[1]!, "base64url"));
    decipher.setAAD(Buffer.from("ravi-salas-ref/v1"));
    decipher.setAuthTag(Buffer.from(match[3]!, "base64url"));
    const text = Buffer.concat([decipher.update(Buffer.from(match[2]!, "base64url")), decipher.final()]).toString("utf8");
    const body = checkRefBody.parse(JSON.parse(text));
    return body.exp > now ? body : null;
  } catch {
    return null;
  }
}

export const salasCaller = z.strictObject({
  organizationId: z.string().min(1),
  projectId: z.string().min(1),
  userId: z.string().min(1),
  surface: z.literal("page"),
  requestId: z.string().min(1).max(128),
  pageSiteId: z.string().min(1),
  pagesSessionId: z.string().min(1),
});

/** Errors the host may name; anything else is `unavailable`. */
export const ROOM_HOST_ERRORS = new Set(["not_found", "idempotency_conflict", "limit_exceeded", "close_unconfirmed"]);

/** Console configuration. Off unless every value is present; on only for the listed Pages hosts. */
export function consoleRoomHostConfig(env: NodeJS.ProcessEnv = process.env) {
  const url = env.RAVI_SALAS_ROOM_HOST_URL?.trim();
  const orderKey = privateKeyFrom(env.RAVI_SALAS_ORDER_PRIVATE_KEY);
  const hostKey = publicKeyFrom(env.RAVI_SALAS_HOST_PUBLIC_KEY);
  const refKey = refKeyFrom(env.RAVI_SALAS_REF_KEY);
  const sites = new Set((env.RAVI_SALAS_ROOM_HOST_SITES ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean));
  const mediaUrl = env.RAVI_SALAS_MEDIA_URL?.trim();
  const capacity = Number(env.RAVI_SALAS_ROOM_HOST_CAPACITY ?? "3");
  if (!url || !orderKey || !hostKey || !refKey || sites.size === 0 || !mediaUrl) return null;
  let host: string, media: string;
  try {
    const parsed = new URL(url), parsedMedia = new URL(mediaUrl);
    if (parsed.protocol !== "https:" || parsedMedia.protocol !== "wss:" || parsedMedia.origin !== mediaUrl) return null;
    host = parsed.origin;
    media = parsedMedia.origin;
  } catch {
    return null;
  }
  if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > 50) return null;
  /** `host` identifies the room host in durable reservations; `mediaUrl` is the only signaling origin a ticket may name. */
  return { url, orderKey, hostKey, refKey, sites, host, mediaUrl: media, capacity };
}

export function roomHostEnabledFor(host: string, env: NodeJS.ProcessEnv = process.env) {
  const config = consoleRoomHostConfig(env);
  return config && config.sites.has(host.trim().toLowerCase()) ? config : null;
}
