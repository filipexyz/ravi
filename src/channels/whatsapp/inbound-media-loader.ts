/**
 * The media bytes of an inbound native WhatsApp message, for the neutral dispatch (`InboundDispatchPorts.loadMedia`).
 *
 * The sidecar downloads a message's media to a file inside the instance's media directory (the directory it was started
 * with `--media-dir`, mode 0700); this loader asks for it, checks what came back, reads it into memory and removes the
 * file. Everything after the bytes (saving them as an agent attachment, transcribing audio, the prompt text) is the
 * neutral block `semantics/inbound-media.ts`, the same code the Omni path runs.
 *
 * Failure rules, from the ack contract of the inbound handler (`rejected` discards a message for good, so it never
 * comes from here):
 * - a transient failure (the transport says retryable, the disk fails) throws `InboundMediaLoadError`; the dispatcher
 *   turns it into `retry` with the error's stable reason, so the message is held, not lost;
 * - a permanent one (media over the cap, a mime that does not match what the message declared, an expired reference)
 *   returns null: the message still reaches the agent as `[Image]`, `[Audio]`..., exactly like the Omni path when its
 *   download fails.
 */

import { createHash } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { lstat, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { MAX_MEDIA_BYTES } from "../../utils/media.js";
import { logger } from "../../utils/logger.js";
import type { InboundMediaRequest } from "./semantics/inbound-media.js";
import { WhatsAppTransportError, type WhatsAppTransport } from "./transport/port.js";

const log = logger.child("whatsapp:inbound-media-loader");

/** A media reference is opaque; this only bounds what is passed to the sidecar. */
const MAX_MEDIA_REF_LENGTH = 16 * 1024;

/** A transient failure of the media load: the dispatcher holds the message with this stable reason. */
export class InboundMediaLoadError extends Error {
  constructor(
    readonly reason: "media_download_failed" | "media_read_failed",
    options?: { cause?: unknown },
  ) {
    super(reason, options);
    this.name = "InboundMediaLoadError";
  }
}

/** The media directory of an instance: the only place the sidecar reads outgoing media from and writes downloads to. */
export function whatsappMediaDir(stateDir: string, instance: string): string {
  return join(stateDir, "channels", "whatsapp", instance, "media");
}

/** Creates the directory (0700) and tightens one that already exists. */
export function ensureWhatsappMediaDir(mediaDir: string): void {
  mkdirSync(mediaDir, { recursive: true, mode: 0o700 });
  chmodSync(mediaDir, 0o700);
}

export interface InboundMediaLoaderOptions {
  readonly instance: string;
  /** The instance's media directory (see `whatsappMediaDir`); it must be the one the sidecar was started with. */
  readonly mediaDir: string;
  readonly transport: Pick<WhatsAppTransport, "downloadMedia">;
}

export interface InboundMediaLoadRequest extends InboundMediaRequest {
  readonly externalId: string;
  /** The opaque `mediaRef` of the message. */
  readonly mediaUrl: string | undefined;
}

function normalizeMime(value: string | undefined): string | undefined {
  return value?.split(";")[0]?.trim().toLowerCase() || undefined;
}

/** One file name per message, derived from the ids and never from anything the sender controls. */
function destPathFor(options: InboundMediaLoaderOptions, externalId: string): string {
  const name = createHash("sha256").update(`${options.instance}\u0000${externalId}`).digest("hex").slice(0, 40);
  return join(options.mediaDir, `in-${name}`);
}

/** The cleanup must not hide what the load decided; a file that cannot be removed is logged and left. */
async function removeQuietly(path: string, instance: string): Promise<void> {
  try {
    await rm(path, { force: true });
  } catch (error) {
    log.warn("A temporary media file could not be removed", {
      instance,
      error: error instanceof Error ? error.name : typeof error,
    });
  }
}

export function createInboundMediaLoader(
  options: InboundMediaLoaderOptions,
): (request: InboundMediaLoadRequest) => Promise<Buffer | null> {
  return async (request) => {
    const mediaRef = request.mediaUrl;
    if (!mediaRef || mediaRef.length > MAX_MEDIA_REF_LENGTH) {
      log.warn("The media message carries no usable reference", { instance: options.instance });
      return null;
    }
    const cap = request.maxBytes ?? MAX_MEDIA_BYTES;
    const dest = destPathFor(options, request.externalId);

    // A file left by an attempt that died: the sidecar refuses a destination that exists.
    try {
      await rm(dest, { force: true });
      await rm(`${dest}.part`, { force: true });
    } catch (error) {
      throw new InboundMediaLoadError("media_download_failed", { cause: error });
    }

    try {
      let downloaded: Awaited<ReturnType<WhatsAppTransport["downloadMedia"]>>;
      try {
        downloaded = await options.transport.downloadMedia({ mediaRef, destPath: dest });
      } catch (error) {
        if (error instanceof WhatsAppTransportError && !error.retryable) {
          // An expired reference, a media over the sidecar's own cap: no retry will change it.
          log.warn("The media could not be downloaded and a retry will not help", {
            instance: options.instance,
            code: error.code,
          });
          return null;
        }
        throw new InboundMediaLoadError("media_download_failed", { cause: error });
      }

      if (downloaded.path !== dest) {
        log.warn("The sidecar placed the media somewhere else than asked", { instance: options.instance });
        return null;
      }
      if (downloaded.bytes > cap) {
        log.warn("Media too large", { instance: options.instance, size: downloaded.bytes, cap });
        return null;
      }
      const declared = normalizeMime(request.mimeType);
      const delivered = normalizeMime(downloaded.mimeType);
      if (declared && delivered && declared !== delivered) {
        log.warn("The downloaded media is not the type the message declared", {
          instance: options.instance,
          declared,
          delivered,
        });
        return null;
      }

      try {
        // `lstat`, not `stat`: a link in the media directory is not a file the sidecar wrote.
        const info = await lstat(dest);
        if (!info.isFile() || info.size > cap) {
          log.warn("The downloaded media is not a regular file within the cap", { instance: options.instance });
          return null;
        }
        return await readFile(dest);
      } catch (error) {
        throw new InboundMediaLoadError("media_read_failed", { cause: error });
      }
    } finally {
      await removeQuietly(dest, options.instance);
      await removeQuietly(`${dest}.part`, options.instance);
    }
  };
}
