// The upload link of an MCP `ravi.pages.ship` preview in files mode: one short
// URL that answers the upload session's PUT URLs, so an agent sends a build's
// bytes with curl instead of typing them into a tool call. `PUT <link>/<path>`
// relays one file through the Console, for agents whose network reaches the
// Console but not the storage host. The link only
// stages files; nothing is published until the person confirms the preview.
// It is signed with a key derived from the MCP Worker HMAC keys and expires
// with the preview. See `.ravi/specs/console/operations/SPEC.md` (rule 12).

import { createHash, createHmac, timingSafeEqual } from "node:crypto";

import { consoleLinkBase } from "@/lib/console-origin-config";
import { ConsoleApiError } from "@/server/console/api-error";
import { getMcpHmacConfig } from "@/server/mcp/internal-hmac";

import { pageUploadSessionPolicy, type PageObjectStorage, type PagePublishRepository } from "./publish";

export const PAGES_UPLOAD_LINK_PATH = "/api/public/pages/mcp-uploads";

const TOKEN_PREFIX = "rpu1";
const KEY_CONTEXT = "ravi.mcp.console.pages-upload-link.v1";
const MAX_TOKEN_CHARS = 1024;

/** Largest file the relay takes: Vercel functions accept request bodies up to 4.5 MB. */
export const UPLOAD_RELAY_MAX_BYTES = 4 * 1024 * 1024;

export type UploadLinkKeys = {
  current: { id: string; key: string };
  previous?: { id: string; key: string };
};

type UploadLinkPayload = { v: 1; kid: string; sid: string; org: string; uid: string; exp: number };

export function uploadLinkKeysFromEnv(env: NodeJS.ProcessEnv = process.env): UploadLinkKeys | null {
  const config = getMcpHmacConfig(env);
  if (!config) return null;
  return {
    current: { id: config.currentId, key: config.currentKey },
    previous: config.previousId && config.previousKey ? { id: config.previousId, key: config.previousKey } : undefined,
  };
}

export function signUploadLinkToken(
  input: { uploadSessionId: string; organizationId: string; userId: string; expiresAtMs: number },
  keys: UploadLinkKeys,
): string {
  const payload: UploadLinkPayload = {
    v: 1,
    kid: keys.current.id,
    sid: input.uploadSessionId,
    org: input.organizationId,
    uid: input.userId,
    exp: Math.floor(input.expiresAtMs / 1000),
  };
  const signingInput = `${TOKEN_PREFIX}.${Buffer.from(JSON.stringify(payload)).toString("base64url")}`;
  return `${signingInput}.${signature(keys.current.key, signingInput)}`;
}

export function verifyUploadLinkToken(
  token: string,
  keys: UploadLinkKeys,
  nowMs: number,
): { ok: true; uploadSessionId: string; organizationId: string; userId: string } | { ok: false; error: "upload_link_invalid" | "upload_link_expired" } {
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== TOKEN_PREFIX || token.length > MAX_TOKEN_CHARS) {
    return { ok: false, error: "upload_link_invalid" };
  }
  let payload: UploadLinkPayload;
  try {
    payload = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as UploadLinkPayload;
  } catch {
    return { ok: false, error: "upload_link_invalid" };
  }
  const key =
    payload.kid === keys.current.id
      ? keys.current.key
      : keys.previous && payload.kid === keys.previous.id
        ? keys.previous.key
        : null;
  if (!key || !safeEqual(signature(key, `${parts[0]}.${parts[1]}`), parts[2]!)) return { ok: false, error: "upload_link_invalid" };
  if (payload.v !== 1 || typeof payload.sid !== "string" || typeof payload.org !== "string" || typeof payload.uid !== "string") {
    return { ok: false, error: "upload_link_invalid" };
  }
  if (typeof payload.exp !== "number" || payload.exp * 1000 <= nowMs) return { ok: false, error: "upload_link_expired" };
  return { ok: true, uploadSessionId: payload.sid, organizationId: payload.org, userId: payload.uid };
}

export function uploadLinkUrl(token: string, env: NodeJS.ProcessEnv = process.env): string {
  return `${consoleLinkBase(env)}${PAGES_UPLOAD_LINK_PATH}/${token}`;
}

export type UploadLinkFile = {
  path: string;
  method: string;
  url: string | null;
  headers: Record<string, string>;
  /** `PUT` the bytes here instead, with no headers, when the storage host is out of reach (files up to 4 MiB). */
  relayUrl?: string;
};

type UploadLinkDeps = {
  keys?: UploadLinkKeys | null;
  now?: number;
  repository?: PagePublishRepository;
  storage?: PageObjectStorage;
};

/** What `GET <upload link>` answers: one PUT per file, with the headers each PUT must send. */
export async function resolveUploadLink(
  token: string,
  deps: UploadLinkDeps & { relayBase?: string } = {},
): Promise<{ expiresAt: string; files: UploadLinkFile[] }> {
  const keys = deps.keys === undefined ? uploadLinkKeysFromEnv() : deps.keys;
  if (!keys) throw new ConsoleApiError(503, { error: "upload_link_unavailable" });
  const verified = verifyUploadLinkToken(token, keys, deps.now ?? Date.now());
  if (!verified.ok) throw new ConsoleApiError(verified.error === "upload_link_expired" ? 410 : 404, { error: verified.error });
  const { uploadPolicy } = await pageUploadSessionPolicy({
    context: { actorId: verified.userId, actorType: "user", organizationId: verified.organizationId },
    uploadSessionId: verified.uploadSessionId,
    repository: deps.repository,
    storage: deps.storage,
  });
  const files = (Array.isArray(uploadPolicy.files) ? uploadPolicy.files : []).flatMap((file): UploadLinkFile[] => {
    if (!file || typeof file !== "object") return [];
    const entry = file as Record<string, unknown>;
    if (typeof entry.path !== "string") return [];
    const headers =
      entry.headers && typeof entry.headers === "object" && !Array.isArray(entry.headers)
        ? Object.fromEntries(
            Object.entries(entry.headers as Record<string, unknown>).filter((pair): pair is [string, string] => typeof pair[1] === "string"),
          )
        : {};
    return [
      {
        path: entry.path,
        method: typeof entry.method === "string" ? entry.method : "PUT",
        url: typeof entry.url === "string" ? entry.url : null,
        headers,
        ...(deps.relayBase ? { relayUrl: `${deps.relayBase}/${entry.path.split("/").map(encodeURIComponent).join("/")}` } : {}),
      },
    ];
  });
  return {
    expiresAt: typeof uploadPolicy.expiresAt === "string" ? uploadPolicy.expiresAt : new Date((deps.now ?? Date.now()) + 60_000).toISOString(),
    files,
  };
}

/**
 * `PUT <link>/<path>`: stores one listed file through the Console. The bytes
 * must match the size and sha256 the preview listed; nothing is published.
 */
export async function relayUpload(
  token: string,
  path: string,
  body: Uint8Array,
  deps: UploadLinkDeps & { fetch?: typeof fetch } = {},
): Promise<{ path: string; sizeBytes: number }> {
  if (body.byteLength > UPLOAD_RELAY_MAX_BYTES) throw new ConsoleApiError(413, { error: "upload_too_large_for_relay" });
  const { files } = await resolveUploadLink(token, deps);
  const file = files.find((candidate) => candidate.path === path);
  if (!file) throw new ConsoleApiError(404, { error: "upload_path_unknown" });
  const expectedSize = file.headers["x-amz-meta-ravi-size-bytes"];
  const expectedSha = file.headers["x-amz-meta-ravi-sha256"];
  if (expectedSize !== undefined && Number(expectedSize) !== body.byteLength) {
    throw new ConsoleApiError(400, { error: "upload_size_mismatch" });
  }
  if (expectedSha !== undefined && createHash("sha256").update(body).digest("hex") !== expectedSha) {
    throw new ConsoleApiError(400, { error: "upload_sha256_mismatch" });
  }
  // The metadata-only driver (local development) keeps no bytes.
  if (!file.url) return { path, sizeBytes: body.byteLength };
  const response = await (deps.fetch ?? fetch)(file.url, { method: file.method, headers: file.headers, body: Buffer.from(body) });
  if (!response.ok) throw new ConsoleApiError(502, { error: "upload_storage_failed" });
  return { path, sizeBytes: body.byteLength };
}

function signature(key: string, signingInput: string) {
  const derived = createHmac("sha256", key).update(KEY_CONTEXT).digest();
  return createHmac("sha256", derived).update(signingInput).digest("base64url");
}

function safeEqual(a: string, b: string) {
  const aBuffer = Buffer.from(a);
  const bBuffer = Buffer.from(b);
  return aBuffer.byteLength === bBuffer.byteLength && timingSafeEqual(aBuffer, bBuffer);
}
