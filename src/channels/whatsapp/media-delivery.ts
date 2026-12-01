import { stat } from "node:fs/promises";
import { basename, extname, isAbsolute } from "node:path";
import type { NativeMediaKind } from "../native/types.js";
import { TRANSPORT_MEDIA_KINDS_WITHOUT_CAPTION, type TransportMediaKind } from "./protocol/transport.v1.js";
import { WhatsAppTransportError } from "./transport/port.js";

const MIB = 1024 * 1024;

/**
 * The largest file the driver hands to the sidecar, per kind. These are the limits of the WhatsApp Business API
 * documentation (16 MiB for image, video and audio, 100 MiB for a document), kept as conservative defaults: the app
 * itself accepts more for some kinds. They are options, not protocol: the sidecar does not enforce a size. The
 * real-number checklist confirms them.
 */
export const DEFAULT_WHATSAPP_MEDIA_LIMITS: Readonly<Record<NativeMediaKind, number>> = {
  image: 16 * MIB,
  video: 16 * MIB,
  audio: 16 * MIB,
  document: 100 * MIB,
};

export interface WhatsAppMediaDeliveryOptions {
  readonly maxBytes?: Partial<Record<NativeMediaKind, number>>;
  /** Replaces the file check. Tests use it so no file has to exist. */
  readonly statFile?: (path: string) => Promise<{ readonly size: number; readonly isFile: boolean }>;
}

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".ogg": "audio/ogg",
  ".opus": "audio/ogg",
  ".wav": "audio/wav",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".csv": "text/csv",
  ".json": "application/json",
  ".zip": "application/zip",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};

export function mimeTypeFor(mimeType: string | undefined, fileName: string): string {
  if (mimeType && mimeType.length >= 3 && mimeType.length <= 127) return mimeType;
  return MIME_BY_EXTENSION[extname(fileName).toLowerCase()] ?? "application/octet-stream";
}

/** The mime type without parameters (`audio/ogg; codecs=opus` is `audio/ogg`), in lower case. */
function mimeEssence(mimeType: string): string {
  return (mimeType.split(";")[0] ?? "").trim().toLowerCase();
}

/**
 * A voice note is its own kind in the protocol, but only an Ogg file can be one: the sidecar sends a voice note as a
 * push-to-talk message and adds the Opus codec only to `audio/ogg`, so another format marked as a voice note would
 * arrive as a push-to-talk file some clients cannot play. Any other audio, voice-note flag or not, is a plain audio file.
 */
export function transportKindFor(
  type: NativeMediaKind,
  voiceNote: boolean | undefined,
  mimeType: string,
): TransportMediaKind {
  return type === "audio" && voiceNote && mimeEssence(mimeType) === "audio/ogg" ? "voice" : type;
}

export interface WhatsAppSendMediaFields {
  readonly kind: TransportMediaKind;
  readonly mimeType: string;
  readonly caption?: string;
  readonly fileName?: string;
}

/**
 * The kind, mime type, caption and file name that go to the sidecar for a checked file. The sidecar refuses a
 * `fileName` on anything but a document and a caption on audio, voice and sticker (`invalid_args`, final), so the
 * driver sends the name only with a document and DROPS the caption of audio: the file goes out, the caption does not.
 * Whoever produces the media tells the agent that the caption was ignored. The driver sends the path it is given: it
 * does not confine it to a directory or resolve links, the producer owns the outbound area. The video ceiling here is
 * 16 MiB, stricter than the 64 MiB of the sidecar.
 */
export function sendMediaFieldsFor(
  request: {
    readonly type: NativeMediaKind;
    readonly mimeType?: string;
    readonly caption?: string;
    readonly voiceNote?: boolean;
  },
  fileName: string,
): WhatsAppSendMediaFields {
  const mimeType = mimeTypeFor(request.mimeType, fileName);
  const kind = transportKindFor(request.type, request.voiceNote, mimeType);
  const keepsCaption = !TRANSPORT_MEDIA_KINDS_WITHOUT_CAPTION.includes(kind);
  return {
    kind,
    mimeType,
    ...(request.caption && keepsCaption ? { caption: request.caption } : {}),
    ...(kind === "document" ? { fileName } : {}),
  };
}

export interface CheckedMediaFile {
  readonly path: string;
  readonly fileName: string;
  readonly size: number;
}

/**
 * Checks the local file right before it is sent to the sidecar: absolute path, a regular file, within the size for
 * its kind. Every failure is typed and final (`retryable: false`): the file will not fix itself on a redelivery. The
 * message never carries the path, which can name a person or a customer. There are three codes, `invalid_media` (not
 * absolute, not a regular non-empty file), `media_not_found` (missing or unreadable) and `media_too_large`; a
 * consumer classifies by `retryable`, not by the code.
 */
export async function checkMediaFile(
  type: NativeMediaKind,
  filePath: string,
  filename: string | undefined,
  options: WhatsAppMediaDeliveryOptions,
): Promise<CheckedMediaFile> {
  if (!isAbsolute(filePath)) {
    throw new WhatsAppTransportError("invalid_media", "the media path must be absolute", false);
  }
  const statFile =
    options.statFile ??
    (async (path: string) => stat(path).then((info) => ({ size: info.size, isFile: info.isFile() })));
  let info: { readonly size: number; readonly isFile: boolean };
  try {
    info = await statFile(filePath);
  } catch {
    // no-cause: a file that is missing or unreadable is ordinary input; the typed error says so and the path stays out of diagnostics.
    throw new WhatsAppTransportError("media_not_found", "the media file does not exist or cannot be read", false);
  }
  if (!info.isFile || info.size <= 0) {
    throw new WhatsAppTransportError("invalid_media", "the media path is not a non-empty file", false);
  }
  const limit = options.maxBytes?.[type] ?? DEFAULT_WHATSAPP_MEDIA_LIMITS[type];
  if (info.size > limit) {
    throw new WhatsAppTransportError("media_too_large", `the ${type} is larger than ${limit} bytes`, false);
  }
  return { path: filePath, fileName: (filename?.trim() || basename(filePath)).slice(0, 255), size: info.size };
}
