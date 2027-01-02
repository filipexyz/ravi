import { configStore } from "../../config-store.js";
import type { CredentialBrokerAuthority } from "../../credentials/broker.js";
import type { ChannelConfig } from "../../router/router-db.js";
import { readRegularFileSync } from "../../fs/safe-realpath.js";
import { guardedSessionForChatStrict, guardTextForGuardedSession } from "../../knowledge/egress/guard.js";
import { assertUploadablePath } from "../../security/sensitive-upload-path.js";
import { findNativeChannelAccount } from "../account-resolution.js";
import { resolveSlackCredentialConfigFromEnv, type SlackCredentialResolver } from "./credentials.js";

const DEFAULT_SLACK_API_BASE_URL = "https://slack.com/api";
const SLACK_UPLOAD_TIMEOUT_MS = 120_000;

interface SlackApiResponse {
  readonly ok?: boolean;
  readonly error?: string;
  readonly [key: string]: unknown;
}

interface SlackUploadUrlResponse extends SlackApiResponse {
  readonly upload_url?: string;
  readonly file_id?: string;
}

interface SlackCompleteUploadResponse extends SlackApiResponse {
  readonly files?: readonly unknown[];
}

export interface SlackMediaSendInput {
  readonly accountId: string;
  readonly chatId: string;
  readonly filePath: string;
  /** Internal automatic delivery: bytes verified against a frozen terminal. Never reopen filePath when supplied. */
  readonly fileBytes?: Buffer;
  readonly filename: string;
  readonly caption?: string;
  readonly threadId?: string;
}

export interface SlackMediaSendDependencies {
  readonly channels?: Record<string, ChannelConfig>;
  readonly resolveSecret?: SlackCredentialResolver;
  readonly authority?: CredentialBrokerAuthority;
  readonly fetchImpl?: typeof fetch;
  readonly apiBaseUrl?: string;
}

export interface SlackNativeMediaDelivery {
  readonly transport: "slack-native";
  readonly provider: "slack";
  readonly success: true;
  readonly status: "sent";
  readonly fileId: string;
  readonly messageId?: string;
  readonly raw: Record<string, unknown>;
}

export function resolveSlackMediaChannel(
  channels: Record<string, ChannelConfig>,
  accountId: string,
): ChannelConfig | undefined {
  return findNativeChannelAccount(channels, accountId, { provider: "slack" });
}

/**
 * Resolves the configured Slack account and performs the external-upload
 * ticket, byte upload and completion sequence for the requested chat/thread.
 * Supplied fileBytes are used directly without reopening filePath; their
 * integrity must already have been checked by the automatic-delivery caller.
 * Otherwise the file is read once. Successful completion returns a file id
 * and, when Slack includes share metadata, a message timestamp.
 *
 * A caption bound for a Knowledge-guarded chat passes the egress guard here, at the one place every Slack upload goes
 * through; a guard that cannot be read rejects before any byte leaves.
 *
 * Configuration, file and provider errors reject. An error after an external
 * request may leave accepted remote work: this helper has no receipt ledger,
 * retry/idempotency guarantee or local-file cleanup.
 */
export async function sendSlackMedia(
  input: SlackMediaSendInput,
  dependencies: SlackMediaSendDependencies = {},
): Promise<SlackNativeMediaDelivery> {
  // Refused before credentials or any byte is read: the state directory,
  // credentials directories and files, secrets by name and hard links never
  // leave as an upload (src/security/sensitive-upload-path.ts). Supplied
  // fileBytes were read by the automatic-delivery caller, which applies the
  // same refusal at its read (readSlackAutomaticTerminalMediaBytes).
  const source = input.fileBytes ? undefined : assertUploadablePath(input.filePath);
  let caption = input.caption;
  if (caption) {
    const guarded = guardedSessionForChatStrict("slack", input.chatId);
    if (guarded) caption = guardTextForGuardedSession(caption, guarded).text;
  }
  const channels = dependencies.channels ?? configStore.getConfig().channels ?? {};
  const channel = resolveSlackMediaChannel(channels, input.accountId);
  if (!channel) {
    throw new Error(`Slack channel not configured for account "${input.accountId}".`);
  }

  const credentials = await resolveSlackCredentialConfigFromEnv(process.env, {
    action: "files.getUploadURLExternal",
    channel,
    channels,
    resolveSecret: dependencies.resolveSecret,
    authority: dependencies.authority,
  });
  if (!credentials) {
    throw new Error(`Slack credentials not configured for channel "${channel.name}".`);
  }

  const bytes = input.fileBytes ?? readRegularFileSync(source ?? input.filePath);
  const fetchImpl = dependencies.fetchImpl ?? fetch;
  const apiBaseUrl = (dependencies.apiBaseUrl ?? credentials.apiBaseUrl ?? DEFAULT_SLACK_API_BASE_URL).replace(
    /\/+$/,
    "",
  );

  const uploadTicket = await slackFormRequest<SlackUploadUrlResponse>({
    fetchImpl,
    apiBaseUrl,
    method: "files.getUploadURLExternal",
    botToken: credentials.botToken,
    defaultHeaders: credentials.requestHeaders,
    body: {
      filename: input.filename,
      length: String(bytes.byteLength),
    },
  });
  const uploadUrl = uploadTicket.upload_url;
  const ticketFileId = uploadTicket.file_id;
  if (!uploadUrl || !ticketFileId) {
    throw new Error("Slack files.getUploadURLExternal did not return upload_url and file_id.");
  }

  const uploadResponse = await fetchImpl(uploadUrl, {
    method: "POST",
    headers: {
      "content-type": "application/octet-stream",
    },
    body: bytes,
    signal: AbortSignal.timeout(SLACK_UPLOAD_TIMEOUT_MS),
  });
  if (!uploadResponse.ok) {
    throw new Error(`Slack file content upload failed: ${uploadResponse.status} ${uploadResponse.statusText}`.trim());
  }

  const completion = await slackFormRequest<SlackCompleteUploadResponse>({
    fetchImpl,
    apiBaseUrl,
    method: "files.completeUploadExternal",
    botToken: credentials.botToken,
    defaultHeaders: credentials.requestHeaders,
    body: {
      files: JSON.stringify([{ id: ticketFileId, title: input.filename }]),
      channel_id: input.chatId,
      ...(caption ? { initial_comment: caption } : {}),
      ...(input.threadId ? { thread_ts: input.threadId } : {}),
    },
  });
  const completedFile = firstRecord(completion.files);
  const fileId = firstString(completedFile?.id) ?? ticketFileId;
  const messageId = findSlackFileShareTs(completedFile, input.chatId);

  return {
    transport: "slack-native",
    provider: "slack",
    success: true,
    status: "sent",
    fileId,
    ...(messageId ? { messageId } : {}),
    raw: completion,
  };
}

async function slackFormRequest<T extends SlackApiResponse>(input: {
  readonly fetchImpl: typeof fetch;
  readonly apiBaseUrl: string;
  readonly method: string;
  readonly botToken: string;
  readonly defaultHeaders?: Readonly<Record<string, string>>;
  readonly body: Record<string, string>;
}): Promise<T> {
  const response = await input.fetchImpl(`${input.apiBaseUrl}/${input.method}`, {
    method: "POST",
    headers: {
      ...input.defaultHeaders,
      authorization: `Bearer ${input.botToken}`,
      "content-type": "application/x-www-form-urlencoded; charset=utf-8",
    },
    body: new URLSearchParams(input.body).toString(),
    signal: AbortSignal.timeout(SLACK_UPLOAD_TIMEOUT_MS),
  });
  const text = await response.text();
  let payload: T;
  try {
    payload = JSON.parse(text) as T;
  } catch {
    throw new Error(`Slack ${input.method} returned a non-JSON response.`);
  }

  if (!response.ok) {
    throw new Error(`Slack ${input.method} failed: ${response.status} ${response.statusText}`.trim());
  }
  if (payload.ok !== true) {
    throw new Error(`Slack ${input.method} failed: ${payload.error || "unknown_error"}`);
  }
  return payload;
}

function firstRecord(values: readonly unknown[] | undefined): Record<string, unknown> | undefined {
  const first = values?.[0];
  return first && typeof first === "object" && !Array.isArray(first) ? (first as Record<string, unknown>) : undefined;
}

function firstString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function findSlackFileShareTs(file: Record<string, unknown> | undefined, chatId: string): string | undefined {
  const shares = file?.shares;
  if (!shares || typeof shares !== "object" || Array.isArray(shares)) return undefined;

  for (const scope of Object.values(shares as Record<string, unknown>)) {
    if (!scope || typeof scope !== "object" || Array.isArray(scope)) continue;
    const entries = (scope as Record<string, unknown>)[chatId];
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const ts = firstString((entry as Record<string, unknown>).ts);
      if (ts) return ts;
    }
  }
  return undefined;
}
