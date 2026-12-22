import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  constants as fsConstants,
  copyFileSync,
  linkSync,
  lstatSync,
  readdirSync,
  unlinkSync,
} from "node:fs";
import { open, stat } from "node:fs/promises";
import { basename, extname, isAbsolute, join } from "node:path";
import { logger } from "../../utils/logger.js";
import type { NativeMediaKind } from "../native/types.js";
import {
  STICKER_MIME_TYPE,
  STICKER_NOT_WEBP_MESSAGE,
  STICKER_MAX_BYTES,
  isWebpHeader,
  mediaTooLargeMessage,
  readFileHead,
} from "../outbound-sticker.js";
import { TRANSPORT_MEDIA_KINDS_WITHOUT_CAPTION, type TransportMediaKind } from "./protocol/transport.v1.js";
import { WhatsAppTransportError } from "./transport/port.js";

const log = logger.child("whatsapp:media-delivery");

const MIB = 1024 * 1024;

/**
 * The largest file the driver hands to the sidecar, per kind. These are the limits of the WhatsApp Business API
 * documentation (16 MiB for image, video and audio, 100 MiB for a document), kept as conservative defaults: the app
 * itself accepts more for some kinds (a sticker is the limit of the sidecar, 1 MiB). They are options, not protocol:
 * the sidecar enforces its own caps and refuses a bigger file. The real-number checklist confirms them.
 */
export const DEFAULT_WHATSAPP_MEDIA_LIMITS: Readonly<Record<NativeMediaKind, number>> = {
  image: 16 * MIB,
  video: 16 * MIB,
  audio: 16 * MIB,
  document: 100 * MIB,
  sticker: STICKER_MAX_BYTES,
};

export interface WhatsAppMediaDeliveryOptions {
  readonly maxBytes?: Partial<Record<NativeMediaKind, number>>;
  /**
   * Reads the first bytes of a sticker file for the format check. Tests that replace `statFile` have no file on disk
   * and leave it out (the check then relies on the mime type alone); the driver reads the real file.
   */
  readonly readHead?: (path: string) => Uint8Array | undefined;
  /** Replaces the file check. Tests use it so no file has to exist; with it a file is not placed in `mediaDir`. */
  readonly statFile?: (path: string) => Promise<{ readonly size: number; readonly isFile: boolean }>;
  /**
   * The instance's media directory: the one the sidecar is started with (`--media-dir`) and the only place it reads
   * outgoing media from. When set (and `statFile` is not), the file to send is linked there for the send and removed
   * afterwards, because the sidecar refuses a path outside that directory.
   */
  readonly mediaDir?: string;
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
 * Whoever produces the media tells the agent that the caption was ignored. A sticker must be a WebP image
 * (`invalid_media`, final); the mime type is checked here and the bytes in `checkMediaFile`. The driver sends the path it is given: it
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
  if (request.type === "sticker" && mimeEssence(mimeType) !== STICKER_MIME_TYPE) {
    throw new WhatsAppTransportError("invalid_media", STICKER_NOT_WEBP_MESSAGE, false);
  }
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
    throw new WhatsAppTransportError("media_too_large", mediaTooLargeMessage(type, limit), false);
  }
  if (type === "sticker") {
    // The bytes, not the name: a PNG renamed to `.webp` is refused here and never reaches the sidecar. A test that stands
    // in for the disk (`statFile`) supplies `readHead` or skips this check.
    const read = options.readHead ?? (options.statFile ? undefined : readFileHead);
    if (read) {
      const head = read(filePath);
      if (!head || !isWebpHeader(head)) {
        throw new WhatsAppTransportError("invalid_media", STICKER_NOT_WEBP_MESSAGE, false);
      }
    }
  }
  return { path: filePath, fileName: (filename?.trim() || basename(filePath)).slice(0, 255), size: info.size };
}

const OUT_LINK = /^out-[0-9a-f]{32}$/;

/** The file the sidecar is given, and the way to take it away once the send is over. */
export interface PlacedMediaFile {
  readonly path: string;
  release(): void;
}

function removeQuietly(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    log.warn("A media file placed for sending could not be removed", {
      error: (error as NodeJS.ErrnoException).code ?? "error",
    });
  }
}

async function sha256OfPath(path: string): Promise<string> {
  const hash = createHash("sha256");
  // O_NOFOLLOW: the entry was just created by us, but a link swapped in under its name is read as a failure, not followed.
  const handle = await open(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  try {
    const buffer = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      hash.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    await handle.close();
  }
  return hash.digest("hex");
}

/**
 * Puts the file the core verified inside the media directory the sidecar is confined to, and checks what is there.
 *
 * The sidecar refuses a path whose real location is outside `--media-dir` (`invalid_args`, final), and that directory
 * cannot be widened: the device database lives in its parent. The file is therefore hard-linked in under a random
 * `out-` name (same device, same inode: no second copy of the bytes, mode 0600 from the staging area), or copied
 * exclusively with mode 0600 when the two directories are on different devices (`EXDEV`). The link or copy is then
 * checked, size and SHA-256, against what the core verified; a file swapped between that check and this placement is a
 * final `invalid_media`. The caller removes it in a `finally`.
 */
export async function placeMediaForSidecar(
  mediaDir: string,
  sourcePath: string,
  expected: { readonly sha256?: string | undefined; readonly size?: number | undefined },
  ops: { readonly link?: typeof linkSync } = {},
): Promise<PlacedMediaFile> {
  const dest = join(mediaDir, `out-${randomBytes(16).toString("hex")}`);
  try {
    (ops.link ?? linkSync)(sourcePath, dest);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw placementError(error);
    try {
      copyFileSync(sourcePath, dest, fsConstants.COPYFILE_EXCL);
      chmodSync(dest, 0o600);
    } catch (copyError) {
      removeQuietly(dest);
      throw placementError(copyError);
    }
  }
  try {
    const info = lstatSync(dest);
    if (info.isSymbolicLink() || !info.isFile() || (expected.size !== undefined && info.size !== expected.size)) {
      throw changedError();
    }
    if (expected.sha256 && (await sha256OfPath(dest)) !== expected.sha256) throw changedError();
  } catch (error) {
    // no-cause: a file that cannot be read back is reported by the typed error, and the path stays out of diagnostics.
    removeQuietly(dest);
    if (error instanceof WhatsAppTransportError) throw error;
    throw changedError();
  }
  return { path: dest, release: () => removeQuietly(dest) };
}

function changedError(): WhatsAppTransportError {
  return new WhatsAppTransportError("invalid_media", "the media file changed after it was checked", false);
}

function placementError(error: unknown): WhatsAppTransportError {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOENT") {
    return new WhatsAppTransportError("media_not_found", "the media file does not exist or cannot be read", false);
  }
  // A full disk or too many open files can pass; the redelivery keeps the same client id.
  return new WhatsAppTransportError("media_unavailable", "the media file could not be placed for sending", true);
}

/**
 * Removes the `out-` entries a runner left in the media directory (it died between placing a file and removing it):
 * a hard link keeps the bytes of a file alive after the staged copy is gone. Only names this module creates, and only
 * entries older than the window. Returns how many were removed.
 */
export function sweepPlacedMedia(
  mediaDir: string,
  options: { readonly olderThanMs?: number; readonly now?: number } = {},
): number {
  const olderThanMs = options.olderThanMs ?? 24 * 60 * 60 * 1000;
  const now = options.now ?? Date.now();
  let names: string[];
  try {
    names = readdirSync(mediaDir);
  } catch {
    // no-cause: no directory means nothing was placed.
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    if (!OUT_LINK.test(name)) continue;
    const path = join(mediaDir, name);
    try {
      const info = lstatSync(path);
      // ctime: for a hard link it is the moment the entry was created, not the age of the shared file.
      if (info.isFile() && now - info.ctimeMs > olderThanMs) {
        unlinkSync(path);
        removed += 1;
      }
    } catch (error) {
      log.warn("A placed media file could not be swept", { error: (error as NodeJS.ErrnoException).code ?? "error" });
    }
  }
  return removed;
}
