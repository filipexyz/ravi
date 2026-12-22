import { closeSync, constants as fsConstants, openSync, readSync } from "node:fs";

/**
 * What a sticker is for the outbound media path: one small WebP image, no caption.
 *
 * The producer (the command and the gateway event) and the channel driver both refuse a bad sticker, and they refuse it
 * with the SAME words: the rules and the messages live here so the two cannot drift. Nothing in this file names a
 * channel; a driver that sends stickers differently imports the same predicate and picks its own limit.
 */

/** The only format a sticker is sent in. Converting a PNG or JPEG is not done on the way out. */
export const STICKER_MIME_TYPE = "image/webp" as const;

/**
 * The largest sticker a producer takes. It is the limit of the sidecar that sends it (1 MiB); a driver may enforce a
 * stricter one at delivery and is the source of truth.
 */
export const STICKER_MAX_BYTES = 1024 * 1024;

export const STICKER_NOT_WEBP_MESSAGE = "the sticker must be a WebP image (convert it to WebP first)";

/** The words every side uses when a file is over the limit of its kind: `the sticker is larger than 1048576 bytes`. */
export function mediaTooLargeMessage(kind: string, limitBytes: number): string {
  return `the ${kind} is larger than ${limitBytes} bytes`;
}

/** A WebP file starts with `RIFF`, four bytes of length and `WEBP`. */
export function isWebpHeader(head: Uint8Array): boolean {
  if (head.length < 12) return false;
  const ascii = (from: number, to: number) => String.fromCharCode(...head.subarray(from, to));
  return ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP";
}

/**
 * The first bytes of a file, read through one descriptor and never followed through a link at the last component. A file
 * that cannot be read is not a sticker: the caller turns `undefined` into the same refusal as a wrong format.
 */
export function readFileHead(path: string, length = 12): Uint8Array | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    const buffer = Buffer.alloc(length);
    const read = readSync(fd, buffer, 0, length, 0);
    return buffer.subarray(0, read);
  } catch {
    // no-cause: an unreadable file has no head; the caller refuses it as "not a WebP image" and the path stays out of diagnostics.
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
