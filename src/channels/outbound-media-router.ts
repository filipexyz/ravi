/**
 * The one place that decides where an agent's media file goes, for every producer of outbound media.
 *
 * Three producers send media: the `ravi media send` command, the `ravi.media.send` event and the media of a session
 * response. Each used to know only Omni and Slack, so a media file for an account the native channel owns either went
 * to the Omni (a second client on the same number, or a failure when its instance is inactive) or was dropped without a
 * word. They now ask `routeOutboundMedia`, which decides with the SAME rule that decides the text of the account
 * (`resolveOutboundAccount`: an `active` native row owns the account, everything else stays with the reference path),
 * and `enqueueNativeMedia` turns the file into a `media` job of `CHANNEL_OUTBOUND` for the channel runner.
 *
 * Nothing here names a channel: the job is the neutral contract of `outbound-stream.ts`, the file is copied into the
 * outbound media area (`outbound-media-staging.ts`) before the job exists, and the adapter that announces
 * `media_delivery` sends it. The producer never hands the runner a path of the agent's.
 */

import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { extname, resolve, sep } from "node:path";
import type { MessageTarget } from "../runtime/message-types.js";
import { getRaviStateDir } from "../utils/paths.js";
import {
  type OutboundAccountConfig,
  type OutboundAccountResolution,
  resolveOutboundAccount,
} from "./account-resolution.js";
import {
  type ChannelMediaDescriptor,
  type ChannelMediaKind,
  OutboundMediaStagingError,
  stageOutboundMedia,
} from "./outbound-media-staging.js";
import { publishChannelOutboundJobDurably } from "./outbound-publish-outbox.js";
import { type ChannelOutboundJob, buildChannelMediaOutboundJob } from "./outbound-stream.js";
import {
  STICKER_MAX_BYTES,
  STICKER_MIME_TYPE,
  STICKER_NOT_WEBP_MESSAGE,
  isWebpHeader,
  mediaTooLargeMessage,
  readFileHead,
} from "./outbound-sticker.js";

/** Session name of a media job that no session produced (the `ravi.media.send` event carries none). */
export const MEDIA_SEND_SESSION_NAME = "media-send";

/**
 * The strictest size limit among the adapters, per kind: a producer refuses a bigger file BEFORE copying it, so the
 * command fails fast. The adapter enforces its own limit again at delivery and is the source of truth.
 */
export const OUTBOUND_MEDIA_PRODUCER_LIMIT_BYTES: Readonly<Record<ChannelMediaKind, number>> = Object.freeze({
  image: 16 * 1024 * 1024,
  video: 16 * 1024 * 1024,
  audio: 16 * 1024 * 1024,
  document: 100 * 1024 * 1024,
  sticker: STICKER_MAX_BYTES,
});

/** Kinds whose caption most channels do not show; the producer says so instead of dropping it silently. */
const KINDS_WITHOUT_CAPTION: ReadonlySet<ChannelMediaKind> = new Set<ChannelMediaKind>(["audio", "sticker"]);

export type OutboundMediaRoute =
  | { readonly kind: "omni"; readonly accountId: string; readonly instanceId: string }
  | {
      readonly kind: "slack";
      readonly accountId: string;
      readonly instanceId: string;
      readonly credentialConfigured: boolean;
    }
  | {
      readonly kind: "native";
      readonly accountId: string;
      readonly instanceId: string;
      readonly provider: string;
      readonly channelName: string;
    }
  | { readonly kind: "unresolved"; readonly accountId: string; readonly reason: "empty" | "disabled" | "not_found" };

/**
 * Who sends a media file for this account. `omni` and `slack` keep the paths they had; `native` is an account an
 * `active` native channel row owns, delivered through the channel runner.
 */
export function routeOutboundMedia(
  accountId: string | undefined,
  options: { channel?: string; config?: OutboundAccountConfig } = {},
): OutboundMediaRoute {
  const resolved: OutboundAccountResolution = resolveOutboundAccount(accountId, {
    ...(options.channel ? { channel: options.channel } : {}),
    ...(options.config ? { config: options.config } : {}),
  });
  if (resolved.kind === "omni") return { kind: "omni", accountId: resolved.accountId, instanceId: resolved.instanceId };
  if (resolved.kind === "unresolved") {
    return { kind: "unresolved", accountId: resolved.accountId, reason: resolved.reason };
  }
  if (resolved.provider === "slack") {
    return {
      kind: "slack",
      accountId: resolved.accountId,
      instanceId: resolved.instanceId,
      credentialConfigured: resolved.credentialConfigured,
    };
  }
  return {
    kind: "native",
    accountId: resolved.accountId,
    instanceId: resolved.instanceId,
    provider: resolved.provider,
    channelName: resolved.channelName,
  };
}

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = Object.freeze({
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
  ".oga": "audio/ogg",
  ".opus": "audio/ogg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".pdf": "application/pdf",
  ".zip": "application/zip",
  ".txt": "text/plain",
  ".csv": "text/csv",
  ".json": "application/json",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
});

const MIME_TOKEN = "[a-z0-9][a-z0-9!#$&^_.+-]*";
const VALID_MIME = new RegExp(`^${MIME_TOKEN}/${MIME_TOKEN}$`, "i");

/**
 * The mime type the job carries: always `type/subtype`. A producer's value is used when it is valid (parameters such as
 * `; codecs=opus` are dropped); a missing or malformed one (`jpeg`, `image`) is replaced by the one the file name's
 * extension says, so an adapter that validates the field never sees a value it would refuse.
 */
export function normalizeOutboundMimeType(mimeType: string | undefined, filename: string): string {
  const essence = (mimeType?.split(";")[0] ?? "").trim().toLowerCase();
  if (essence && VALID_MIME.test(essence)) return essence;
  return MIME_BY_EXTENSION[extname(filename).toLowerCase()] ?? "application/octet-stream";
}

export type OutboundMediaRouteErrorCode = "invalid_media" | "queue_error";

/** A media file that cannot be queued. `invalid_media` is final for this file; `queue_error` can be tried again. */
export class OutboundMediaRouteError extends Error {
  constructor(
    readonly code: OutboundMediaRouteErrorCode,
    message: string,
    readonly retryable: boolean,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "OutboundMediaRouteError";
  }
}

/** Roots a producer never sends a file from: the state directory holds credentials, databases and keys. */
function protectedRoots(): string[] {
  const roots = new Set<string>();
  for (const candidate of [getRaviStateDir(), resolve(homedir(), ".ravi")]) {
    roots.add(resolve(candidate));
    try {
      roots.add(realpathSync(candidate));
    } catch {
      // no-cause: a root that does not exist holds no file to protect; the resolved path above still covers it.
    }
  }
  return [...roots];
}

/**
 * The real path of the file to send, or an `invalid_media` error. A file inside the Ravi state directory (state,
 * credentials, `.env`, `device.db`, the shadow key, any `*.key`, the outbound media area itself) is refused, and so is
 * a link that resolves into it: the real path is what is compared. Runtime-generated media lives in the temporary
 * directory, never here. *
 * Limit: `realpath` does not see a hard link, so a hard link to a protected file made outside the directory passes. This
 * guard is defence in depth against a mistaken path, not a security boundary: an agent that can create the link can read
 * the file directly.
 */
export function guardOutboundMediaSource(filePath: string): string {
  const absolute = resolve(filePath);
  if (!existsSync(absolute)) {
    throw new OutboundMediaRouteError("invalid_media", `File not found: ${absolute}`, false);
  }
  let real: string;
  try {
    real = realpathSync(absolute);
  } catch (error) {
    throw new OutboundMediaRouteError("invalid_media", "The media file cannot be resolved.", false, { cause: error });
  }
  for (const root of protectedRoots()) {
    if (real === root || real.startsWith(root.endsWith(sep) ? root : root + sep)) {
      throw new OutboundMediaRouteError(
        "invalid_media",
        "A file inside the Ravi state directory cannot be sent as media.",
        false,
      );
    }
  }
  return real;
}

/**
 * A sticker is refused BEFORE it is copied when it is over the limit or is not a WebP image, with the words the driver
 * uses at delivery (`outbound-sticker.ts`), so the agent hears the same thing from the command and from the runner.
 */
function assertStickerSource(realPath: string): void {
  let size: number;
  try {
    size = statSync(realPath).size;
  } catch (error) {
    throw new OutboundMediaRouteError("invalid_media", "The media file cannot be read.", false, { cause: error });
  }
  if (size > STICKER_MAX_BYTES) {
    throw new OutboundMediaRouteError("invalid_media", mediaTooLargeMessage("sticker", STICKER_MAX_BYTES), false);
  }
  const head = readFileHead(realPath);
  if (!head || !isWebpHeader(head)) {
    throw new OutboundMediaRouteError("invalid_media", STICKER_NOT_WEBP_MESSAGE, false);
  }
}

/** What happened to a published media job, for a log line or a message that must not say `queued` when it was not. */
export type NativeMediaPublishOutcome = "queued" | "pending" | "suppressed";

export function describeNativeMediaPublish(
  publish: Awaited<ReturnType<typeof publishChannelOutboundJobDurably>>,
): NativeMediaPublishOutcome {
  if (!publish.ok) return "pending";
  return publish.disposition === "suppressed" ? "suppressed" : "queued";
}

export interface EnqueueNativeMediaInput {
  readonly sessionName?: string;
  readonly target: MessageTarget;
  readonly filePath: string;
  readonly kind: ChannelMediaKind;
  readonly filename?: string;
  readonly mimeType?: string;
  readonly caption?: string;
  readonly voiceNote?: boolean;
  readonly requestId?: string;
  readonly idempotencyKey?: string;
  readonly emitId?: string;
  readonly responsePhase?: string;
}

export interface EnqueueNativeMediaDependencies {
  readonly stage?: typeof stageOutboundMedia;
  readonly publish?: typeof publishChannelOutboundJobDurably;
  readonly now?: () => number;
}

export interface EnqueuedNativeMedia {
  readonly job: ChannelOutboundJob;
  readonly media: ChannelMediaDescriptor;
  readonly publish: Awaited<ReturnType<typeof publishChannelOutboundJobDurably>>;
  /** What the sender should know and would not see otherwise (a caption an audio file cannot show). */
  readonly warnings: readonly string[];
}

/**
 * Copies the file into the outbound media area and publishes a `media` job for the native channel. The copy happens
 * BEFORE this returns, so the caller may delete its own file (a runtime-generated one) as soon as the call resolves.
 * The caller supplies the idempotency key when the request can be redelivered (a session response), so a repeated
 * request is one message; otherwise a fresh request id makes sending the same file twice on purpose two messages.
 */
export async function enqueueNativeMedia(
  input: EnqueueNativeMediaInput,
  dependencies: EnqueueNativeMediaDependencies = {},
): Promise<EnqueuedNativeMedia> {
  const stage = dependencies.stage ?? stageOutboundMedia;
  const publish = dependencies.publish ?? publishChannelOutboundJobDurably;
  const source = guardOutboundMediaSource(input.filePath);
  if (input.kind === "sticker") assertStickerSource(source);

  let staged: ReturnType<typeof stageOutboundMedia>;
  try {
    staged = stage({
      sourcePath: source,
      ...(input.filename ? { filename: input.filename } : {}),
      maxBytes: OUTBOUND_MEDIA_PRODUCER_LIMIT_BYTES[input.kind],
    });
  } catch (error) {
    if (error instanceof OutboundMediaStagingError) {
      throw new OutboundMediaRouteError("invalid_media", error.message, false, { cause: error });
    }
    throw new OutboundMediaRouteError("queue_error", "The media file could not be copied for delivery.", true, {
      cause: error,
    });
  }

  const warnings: string[] = [];
  const requestedCaption = input.caption?.trim() ? input.caption : undefined;
  if (requestedCaption && KINDS_WITHOUT_CAPTION.has(input.kind)) {
    warnings.push(`The caption is ignored for ${input.kind}: it is not shown with this kind of media.`);
  }
  // A sticker carries no text at all: the caption is not put in the job, so the ledger never records words that were
  // never shown. (An audio caption stays in the job and the adapter drops it, as before.)
  const caption = input.kind === "sticker" ? undefined : requestedCaption;

  // A sticker is always a WebP image: the bytes were checked above, so the name's extension does not decide.
  const mimeType =
    input.kind === "sticker" ? STICKER_MIME_TYPE : normalizeOutboundMimeType(input.mimeType, staged.filename);
  if (input.voiceNote === true && input.kind === "audio" && mimeType !== "audio/ogg") {
    warnings.push(
      `This audio is ${mimeType}, not audio/ogg: it is sent as an ordinary audio file, not as a voice note.`,
    );
  }

  const media: ChannelMediaDescriptor = {
    kind: input.kind,
    stagedRef: staged.stagedRef,
    sha256: staged.sha256,
    size: staged.size,
    filename: staged.filename,
    mimeType,
    ...(caption ? { caption } : {}),
    ...(input.voiceNote === true && input.kind === "audio" ? { voiceNote: true } : {}),
  };

  const job = buildChannelMediaOutboundJob({
    sessionName: input.sessionName?.trim() || MEDIA_SEND_SESSION_NAME,
    target: input.target,
    media,
    ...(input.requestId ? { requestId: input.requestId } : {}),
    ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
    ...(input.emitId ? { emitId: input.emitId } : {}),
    ...(input.responsePhase ? { responsePhase: input.responsePhase } : {}),
    ...(dependencies.now ? { now: dependencies.now() } : {}),
  });
  const published = await publish(job);
  return { job, media, publish: published, warnings };
}
