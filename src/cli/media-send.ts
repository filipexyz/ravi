import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve, basename, extname } from "node:path";
import { getContext } from "./context.js";
import { configStore } from "../config-store.js";
import { sendSlackMedia, type SlackMediaSendInput, type SlackNativeMediaDelivery } from "../channels/slack/media.js";
import { buildOmniCliAuthEnv, materializeOmniCliAuthConfig, resolveOmniConnection } from "../omni-config.js";
import type { ChannelMediaKind } from "../channels/outbound-media-staging.js";
import { STICKER_MIME_TYPE } from "../channels/outbound-sticker.js";
import {
  type EnqueueNativeMediaDependencies,
  MEDIA_SEND_SESSION_NAME,
  OutboundMediaRouteError,
  enqueueNativeMedia,
  routeOutboundMedia,
} from "../channels/outbound-media-router.js";
import {
  type ChannelOutboundOutcomeWatch,
  type WaitForOutboundOutcomeDependencies,
  watchChannelOutboundOutcome,
} from "../channels/outbound-outcome-wait.js";
import { isOmniCliAuthFailure, MediaSendAuthError } from "./media-send-auth.js";
import { NativeMediaSendError } from "./media-send-native-error.js";
import { omniChildPath, omniNotFoundMessage, resolveOmniExecutable } from "./omni-executable.js";
import { assertMediaTargetIsTurnChat } from "./media-send-turn-chat.js";

const MIME_MAP: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".avi": "video/x-msvideo",
  ".mkv": "video/x-matroska",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".opus": "audio/opus",
  ".pdf": "application/pdf",
};

export type MediaType = "image" | "video" | "audio" | "document";

export interface MediaSendTargetInput {
  channel?: string;
  accountId?: string;
  chatId?: string;
  threadId?: string;
}

export interface ResolvedMediaSendTarget {
  channel?: string;
  accountId: string;
  instanceId: string;
  chatId: string;
  threadId?: string;
}

export interface OmniSendExecution {
  transport: "omni-send";
  args: string[];
  success: true;
  message?: string;
  messageId?: string;
  status?: string;
  raw?: unknown;
}

/**
 * A file handed to the channel runner of a native account (`CHANNEL_OUTBOUND`). `delivered` means the runner reported
 * the send; `queued` means the job is saved and nothing final came back in time (the runner may be down or retrying).
 */
export interface NativeMediaDelivery {
  transport: "channel-outbound";
  provider: string;
  success: true;
  status: "delivered" | "queued";
  jobId: string;
  requestId: string;
  idempotencyKey: string;
  messageId?: string;
  /** The job is saved but its publication is still pending (the queue was unavailable). */
  publishPending?: boolean;
  /** What the sender should know: a caption that the kind of media cannot show. */
  warnings: string[];
  note?: string;
}

export type MediaSendExecution = OmniSendExecution | SlackNativeMediaDelivery | NativeMediaDelivery;

export interface MediaSendDependencies {
  sendSlackMedia?: (input: SlackMediaSendInput) => Promise<SlackNativeMediaDelivery>;
  routeMedia?: typeof routeOutboundMedia;
  enqueueMedia?: typeof enqueueNativeMedia;
  enqueueDependencies?: EnqueueNativeMediaDependencies;
  /** Opens the outcome watch; it is opened BEFORE the job is published so a fast final failure is not missed. */
  watchOutcome?: typeof watchChannelOutboundOutcome;
  outcomeDependencies?: WaitForOutboundOutcomeDependencies;
  /** How long the command waits for the channel runner to report the send. */
  outcomeTimeoutMs?: number;
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function extractErrorMessage(json: Record<string, unknown> | null, fallback: string): string {
  if (!json) return fallback;
  const error = json.error;
  if (typeof error === "string" && error.trim()) return error;
  if (error && typeof error === "object") {
    const detail = error as Record<string, unknown>;
    if (typeof detail.message === "string" && detail.message.trim()) return detail.message;
    if (typeof detail.code === "string" && detail.code.trim()) return `Omni rejected media: ${detail.code}`;
  }
  const message = json.message;
  if (typeof message === "string" && message.trim()) return message;
  return fallback;
}

function normalizeOutboundChatId(chatId: string): string {
  if (chatId.startsWith("group:")) {
    return `${chatId.slice("group:".length)}@g.us`;
  }
  return chatId;
}

export function inferMediaMimeType(filePath: string): string {
  return MIME_MAP[extname(filePath).toLowerCase()] ?? "application/octet-stream";
}

export function inferMediaType(mime: string): MediaType {
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  return "document";
}

export function resolveMediaSendTarget(input: MediaSendTargetInput = {}): ResolvedMediaSendTarget {
  const source = getContext()?.source;
  const accountId = input.accountId ?? source?.accountId;
  const chatId = input.chatId ?? source?.chatId;
  const channel = input.channel ?? source?.channel;
  const threadId = input.threadId ?? source?.threadId;

  if (!accountId || !chatId) {
    throw new Error("No target context available — use --account and --to, or run from a chat session.");
  }

  const instanceId = channel?.toLowerCase() === "slack" ? accountId : configStore.resolveInstanceId(accountId);
  if (!instanceId) {
    throw new Error(`No omni instance mapped for account "${accountId}".`);
  }

  return {
    ...(channel ? { channel } : {}),
    accountId,
    instanceId,
    chatId: normalizeOutboundChatId(chatId),
    ...(threadId ? { threadId } : {}),
  };
}

export async function sendMediaWithOmniCli(
  args: {
    filePath: string;
    caption?: string;
    type?: MediaType;
    filename?: string;
    voiceNote?: boolean;
    target?: MediaSendTargetInput;
  },
  dependencies: MediaSendDependencies = {},
): Promise<{
  filePath: string;
  filename: string;
  mimeType: string;
  type: MediaType;
  target: ResolvedMediaSendTarget;
  delivery: MediaSendExecution;
}> {
  // A person's turn keeps its files in its own chat: checked before the file is read, routed or staged.
  assertMediaTargetIsTurnChat(args.target ?? {});
  const absPath = resolve(args.filePath);
  if (!existsSync(absPath)) {
    throw new Error(`File not found: ${absPath}`);
  }

  const mimeType = inferMediaMimeType(absPath);
  const type = args.type ?? inferMediaType(mimeType);
  const filename = args.filename ?? basename(absPath);

  const source = getContext()?.source;
  const channelHint = args.target?.channel ?? source?.channel;
  const accountHint = args.target?.accountId ?? source?.accountId;
  if (accountHint && channelHint?.toLowerCase() !== "slack") {
    const route = (dependencies.routeMedia ?? routeOutboundMedia)(accountHint, {
      ...(channelHint ? { channel: channelHint } : {}),
    });
    if (route.kind === "native") {
      return sendNativeMedia({ args, absPath, filename, mimeType, type, route, source, dependencies });
    }
  }

  const target = resolveMediaSendTarget(args.target);

  if (target.channel?.toLowerCase() === "slack") {
    const deliver =
      dependencies.sendSlackMedia ??
      ((input: SlackMediaSendInput) => sendSlackMedia(input, { authority: { kind: "local-operator" } }));
    const delivery = await deliver({
      accountId: target.accountId,
      chatId: target.chatId,
      filePath: absPath,
      filename,
      ...(args.caption ? { caption: args.caption } : {}),
      ...(target.threadId ? { threadId: target.threadId } : {}),
    });
    return {
      filePath: absPath,
      filename,
      mimeType,
      type,
      target,
      delivery,
    };
  }

  const omniArgs = ["send", "--instance", target.instanceId, "--to", target.chatId, "--media", absPath];

  if (args.caption) {
    omniArgs.push("--caption", args.caption);
  }
  if (args.voiceNote === true && type === "audio") {
    omniArgs.push("--voice");
  }
  if (target.threadId) {
    omniArgs.push("--thread-id", target.threadId);
  }

  // Before the auth dir exists: a missing binary leaves nothing to clean up.
  const omni = resolveOmniExecutable();
  if (!omni.found) throw new Error(omniNotFoundMessage(omni.searched));

  const connection = resolveOmniConnection();
  const authDir = connection ? mkdtempSync(join(tmpdir(), "ravi-omni-cli-auth-")) : undefined;
  try {
    if (connection && authDir) {
      materializeOmniCliAuthConfig(connection, authDir);
    }

    const execution = await new Promise<OmniSendExecution>((resolveExecution, rejectExecution) => {
      const childPath = omniChildPath(omni, process.env.PATH);
      const child = spawn(omni.path, omniArgs, {
        env: {
          ...process.env,
          ...(childPath !== undefined ? { PATH: childPath } : {}),
          OMNI_FORMAT: "json",
          ...(connection && authDir ? buildOmniCliAuthEnv(connection, authDir) : {}),
        },
        stdio: ["ignore", "pipe", "pipe"],
      });

      let stdout = "";
      let stderr = "";

      child.stdout.on("data", (chunk) => {
        stdout += chunk.toString();
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk.toString();
      });
      child.on("error", (error) => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          // The binary was there a moment ago, so what is missing is what it runs on: the interpreter in its shebang.
          rejectExecution(
            new Error(
              `omni CLI at ${omni.path} could not be executed (ENOENT). Its interpreter (bun, by the shebang of a global install) may not be on PATH.`,
              { cause: error },
            ),
          );
          return;
        }
        rejectExecution(error);
      });
      child.on("close", (code) => {
        const stdoutJson = parseJsonObject(stdout);
        const stderrJson = parseJsonObject(stderr);

        if (code !== 0) {
          const fallback = stderr.trim() || stdout.trim() || `omni send failed with exit code ${code ?? "unknown"}.`;
          const response = stderrJson ?? stdoutJson;
          const message = extractErrorMessage(response, fallback);
          const detail =
            response?.error && typeof response.error === "object"
              ? (response.error as Record<string, unknown>)
              : response;
          const status = detail?.status ?? detail?.statusCode ?? response?.status;
          const providerError = Object.assign(new Error(message, { cause: detail?.cause }), {
            ...(typeof detail?.code === "string" ? { code: detail.code } : {}),
            ...(typeof status === "number" ? { status } : {}),
            context: { operation: "media send", provider: "omni" },
          });
          if (isOmniCliAuthFailure(stderr, stdout, message)) {
            rejectExecution(new MediaSendAuthError(providerError));
            return;
          }
          rejectExecution(providerError);
          return;
        }

        if (!stdoutJson) {
          rejectExecution(new Error(`omni send returned non-JSON stdout: ${stdout.trim() || "<empty>"}`));
          return;
        }

        const data = stdoutJson.data;
        const raw = data && typeof data === "object" ? (data as Record<string, unknown>) : undefined;
        resolveExecution({
          transport: "omni-send",
          args: omniArgs,
          success: true,
          ...(typeof stdoutJson.message === "string" ? { message: stdoutJson.message } : {}),
          ...(raw && typeof raw.messageId === "string" ? { messageId: raw.messageId } : {}),
          ...(raw && typeof raw.status === "string" ? { status: raw.status } : {}),
          ...(raw ? { raw } : {}),
        });
      });
    });

    return {
      filePath: absPath,
      filename,
      mimeType,
      type,
      target,
      delivery: execution,
    };
  } finally {
    if (authDir) {
      rmSync(authDir, { recursive: true, force: true });
    }
  }
}

export interface NativeStickerSendInput {
  filePath: string;
  filename?: string;
  target: { channel?: string; accountId: string; chatId: string; threadId?: string };
}

/**
 * A sticker for an account a native channel owns, through the same route as `ravi media send`: the file is copied into
 * the outbound media area, a `media` job of kind `sticker` is published and the command waits (up to the outcome
 * timeout) for the runner to say `delivered` or `failed`. Returns `null` for an account that is not owned by a native
 * channel (an Omni account, an unknown one, Slack): the caller keeps the event path it always had for those, with the
 * same arguments, so nothing changes for them.
 */
export async function sendStickerThroughNativeChannel(
  input: NativeStickerSendInput,
  dependencies: MediaSendDependencies = {},
) {
  assertMediaTargetIsTurnChat(input.target);
  const route = (dependencies.routeMedia ?? routeOutboundMedia)(input.target.accountId, {
    ...(input.target.channel ? { channel: input.target.channel } : {}),
  });
  if (route.kind !== "native" || route.provider === "slack") return null;
  const absPath = resolve(input.filePath);
  if (!existsSync(absPath)) throw new Error(`File not found: ${absPath}`);
  return sendNativeMedia({
    args: { filePath: absPath, target: input.target },
    absPath,
    filename: input.filename ?? basename(absPath),
    mimeType: STICKER_MIME_TYPE,
    type: "sticker",
    route,
    source: getContext()?.source,
    dependencies,
  });
}

async function sendNativeMedia<T extends ChannelMediaKind>(input: {
  args: Parameters<typeof sendMediaWithOmniCli>[0];
  absPath: string;
  filename: string;
  mimeType: string;
  type: T;
  route: Extract<ReturnType<typeof routeOutboundMedia>, { kind: "native" }>;
  source: NonNullable<ReturnType<typeof getContext>>["source"];
  dependencies: MediaSendDependencies;
}): Promise<{
  filePath: string;
  filename: string;
  mimeType: string;
  type: T;
  target: ResolvedMediaSendTarget;
  delivery: MediaSendExecution;
}> {
  const { args, absPath, filename, mimeType, type, route, source, dependencies } = input;
  const chatId = args.target?.chatId ?? source?.chatId;
  if (!chatId) {
    throw new Error("No target context available — use --account and --to, or run from a chat session.");
  }
  const threadId = args.target?.threadId ?? source?.threadId;
  const context = getContext();
  const sessionName = context?.sessionName ?? context?.sessionKey;
  const target: ResolvedMediaSendTarget = {
    channel: route.provider,
    accountId: route.accountId,
    instanceId: route.instanceId,
    chatId,
    ...(threadId ? { threadId } : {}),
  };

  const enqueue = dependencies.enqueueMedia ?? enqueueNativeMedia;
  // The job id is chosen here so the watch can be open before the job exists.
  const requestId = `media:${randomUUID()}`;
  const watch = (dependencies.watchOutcome ?? watchChannelOutboundOutcome)(
    { sessionName: sessionName?.trim() || MEDIA_SEND_SESSION_NAME, jobId: requestId },
    dependencies.outcomeDependencies,
  );
  let queued: Awaited<ReturnType<typeof enqueueNativeMedia>>;
  let outcome: Awaited<ReturnType<ChannelOutboundOutcomeWatch["wait"]>>;
  try {
    try {
      queued = await enqueue(
        {
          ...(sessionName ? { sessionName } : {}),
          target: {
            channel: route.provider,
            accountId: route.accountId,
            instanceId: route.instanceId,
            chatId,
            ...(threadId ? { threadId } : {}),
          },
          filePath: absPath,
          kind: type,
          filename,
          mimeType,
          requestId,
          ...(args.caption ? { caption: args.caption } : {}),
          ...(args.voiceNote === true ? { voiceNote: true } : {}),
        },
        dependencies.enqueueDependencies,
      );
    } catch (error) {
      if (error instanceof OutboundMediaRouteError) {
        throw new NativeMediaSendError(error.code, error.message, error.retryable, { cause: error });
      }
      throw error;
    }

    const base = {
      transport: "channel-outbound" as const,
      provider: route.provider,
      success: true as const,
      jobId: queued.job.jobId,
      requestId: queued.job.request.requestId,
      idempotencyKey: queued.job.request.idempotencyKey,
      warnings: [...queued.warnings],
    };
    const publishPending = !queued.publish.ok;
    if (queued.publish.ok && queued.publish.disposition === "suppressed") {
      throw new NativeMediaSendError(
        "delivery_failed",
        `The media was not sent: ${queued.publish.record.suppressionReason ?? "outbound policy"}.`,
        false,
      );
    }

    outcome = await watch.wait({
      idempotencyKey: queued.job.request.idempotencyKey,
      ...(dependencies.outcomeTimeoutMs !== undefined ? { timeoutMs: dependencies.outcomeTimeoutMs } : {}),
    });
    return finishNativeMediaSend({ outcome, base, publishPending, absPath, filename, mimeType, type, target });
  } finally {
    watch.cancel();
  }
}

function finishNativeMediaSend<T extends ChannelMediaKind>(input: {
  outcome: Awaited<ReturnType<ChannelOutboundOutcomeWatch["wait"]>>;
  base: Omit<NativeMediaDelivery, "status">;
  publishPending: boolean;
  absPath: string;
  filename: string;
  mimeType: string;
  type: T;
  target: ResolvedMediaSendTarget;
}) {
  const { outcome, base, publishPending, absPath, filename, mimeType, type, target } = input;
  if (outcome.status === "failed") {
    throw new NativeMediaSendError(
      "delivery_failed",
      `The channel could not send the media${outcome.reason ? ` (${outcome.reason})` : ""}${outcome.error ? `: ${outcome.error}` : ""}.`,
      false,
    );
  }
  const delivery: NativeMediaDelivery =
    outcome.status === "delivered"
      ? {
          ...base,
          status: "delivered",
          ...(outcome.messageId ? { messageId: outcome.messageId } : {}),
        }
      : {
          ...base,
          status: "queued",
          ...(publishPending ? { publishPending: true } : {}),
          note: "The media is saved and waiting for the channel runner; delivery was not confirmed in time.",
        };
  return { filePath: absPath, filename, mimeType, type, target, delivery };
}
