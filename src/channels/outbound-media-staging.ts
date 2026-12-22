import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { basename, join, sep } from "node:path";
import { getRaviStateDir } from "../utils/paths.js";
import { CHANNEL_OUTBOUND_MAX_AGE_MS } from "./outbound-stream.js";
import { safeRealpathSync } from "../fs/safe-realpath.js";

/**
 * The outbound media area: the one place a channel runner reads a file it was asked to send.
 *
 * The producer (CLI, gateway) runs in the daemon and the sender runs in the runner, so the producer does not hand the
 * runner a path to the agent's file. It copies the file here (a private directory, a private file) and the job carries
 * only the name, the size and the SHA-256. The consumer resolves the name inside this root, checks both numbers and only
 * then sends, so a file that changes or disappears after the producer checked it is never sent, a generated file that
 * the gateway deletes after emitting is still there when the delivery runs, and the original path never reaches the
 * queue, a log or the ledger.
 */

export const OUTBOUND_MEDIA_DIR_NAME = "outbound-media" as const;
/**
 * What the boot sweep removes. A job lives on the stream for `CHANNEL_OUTBOUND_MAX_AGE_MS` and can be redelivered all
 * that time, so a staged file must outlive it: older than the stream retention plus a day, no job is left that could
 * still send it. Files of jobs that ended are removed at their acknowledgement; this only collects what a dead runner
 * left behind.
 */
export const OUTBOUND_MEDIA_MAX_AGE_MS = CHANNEL_OUTBOUND_MAX_AGE_MS + 24 * 60 * 60 * 1_000;

/** The neutral kinds of file a media job carries; they match the response attachment vocabulary. */
export type ChannelMediaKind = "image" | "video" | "audio" | "document" | "sticker";

/** The `media` payload of a `CHANNEL_OUTBOUND` job. No channel name appears here: every adapter reads the same shape. */
export interface ChannelMediaDescriptor {
  readonly kind: ChannelMediaKind;
  /** File name inside the outbound media area: no slash, no `..`. */
  readonly stagedRef: string;
  /** Lower-case hex SHA-256 of the staged bytes, checked by the consumer before sending. */
  readonly sha256: string;
  readonly size: number;
  /** The name the recipient sees: a sanitized base name. */
  readonly filename: string;
  readonly mimeType?: string;
  readonly caption?: string;
  /** An audio file that is a voice note. Honoured only where the adapter can send one. */
  readonly voiceNote?: boolean;
  readonly quotedMessageId?: string;
}

export interface ChannelMediaOutboundContent {
  readonly type: "media";
  readonly media: ChannelMediaDescriptor;
}

/**
 * `invalid_media`: the file cannot be sent as it is. `media_expired`: the file is gone from the area, which is what a
 * job that waited in retry past the retention window finds (the boot sweep removes it only after the stream's retention, so this means the file was lost, not that the job was slow), so the receipt
 * says what happened instead of calling an old job a bad file.
 */
export type OutboundMediaStagingErrorCode = "invalid_media" | "media_expired";

/** A staged file that cannot be sent as it is. Never retryable: sending again changes nothing. */
export class OutboundMediaStagingError extends Error {
  readonly code: OutboundMediaStagingErrorCode;
  readonly retryable = false as const;
  constructor(message: string, options?: ErrorOptions & { code?: OutboundMediaStagingErrorCode }) {
    super(message, options);
    this.name = "OutboundMediaStagingError";
    this.code = options?.code ?? "invalid_media";
  }
}

/** A file that is not there (`ENOENT`) is expired; every other failure to look at it is an invalid file. */
function missingFileError(cause: unknown): OutboundMediaStagingError {
  const gone = (cause as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
  return new OutboundMediaStagingError("The staged media is no longer available", {
    cause,
    code: gone ? "media_expired" : "invalid_media",
  });
}

export function outboundMediaRoot(stateDir: string = getRaviStateDir()): string {
  return join(stateDir, "channels", OUTBOUND_MEDIA_DIR_NAME);
}

const STAGED_REF = /^[0-9a-f]{64}-[0-9a-f]{32}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const PARTIAL_PREFIX = ".partial-";

/** `<sha256>-<random>`: the sha is a hint for humans; the consumer still recomputes it. */
export function isValidStagedRef(value: unknown): value is string {
  return typeof value === "string" && STAGED_REF.test(value);
}

export function isValidSha256(value: unknown): value is string {
  return typeof value === "string" && SHA256_HEX.test(value);
}

/** Creates the root (0700) or tightens it. The directory holds file names that identify what was sent. */
function ensureRoot(root: string): void {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  // `mkdir` leaves an existing directory's mode alone and the umask can only narrow a new one: pin it either way.
  chmodSync(root, 0o700);
}

/** A base name safe to show to the recipient: no directory, no control characters, no empty result. */
export function sanitizeMediaFilename(name: string | undefined, fallback = "file"): string {
  const base = basename((name ?? "").replace(/\\/g, "/"))
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim();
  if (!base || base === "." || base === "..") return fallback;
  return base.length > 200 ? base.slice(-200) : base;
}

export interface StageOutboundMediaInput {
  /** The agent's file, read once. */
  readonly sourcePath: string;
  readonly filename?: string;
  /** Rejects a bigger source before copying. The adapter enforces its own limits again at delivery. */
  readonly maxBytes?: number;
  readonly root?: string;
}

export interface StagedOutboundMedia {
  readonly stagedRef: string;
  readonly sha256: string;
  readonly size: number;
  readonly filename: string;
}

/**
 * Copies a file into the outbound media area and returns what the job carries. The copy is created exclusively with
 * mode 0600 (no moment with a wider mode) and its SHA-256 is computed over the bytes actually copied, so a source that
 * changes while it is read yields a consistent staged file, not a torn one.
 */
export function stageOutboundMedia(
  input: StageOutboundMediaInput,
  ops: { readonly write?: typeof writeSync } = {},
): StagedOutboundMedia {
  const root = input.root ?? outboundMediaRoot();
  ensureRoot(root);
  const write = ops.write ?? writeSync;

  let sourceFd: number | undefined;
  try {
    // O_NOFOLLOW: a symlink as the final component is refused instead of followed. O_NONBLOCK: opening a FIFO that has
    // no writer would wait forever; opened this way it returns at once and the regular-file check below refuses it. A
    // regular file is read the same with or without the flag.
    sourceFd = openSync(input.sourcePath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch (error) {
    throw new OutboundMediaStagingError(
      `The media file cannot be read: ${(error as NodeJS.ErrnoException).code ?? "error"}`,
      { cause: error },
    );
  }

  const hash = createHash("sha256");
  let targetFd: number | undefined;
  let temporaryPath: string | undefined;
  try {
    const sourceStat = fstatSync(sourceFd);
    if (!sourceStat.isFile()) throw new OutboundMediaStagingError("The media path is not a regular file");
    if (sourceStat.size === 0) throw new OutboundMediaStagingError("The media file is empty");
    if (input.maxBytes !== undefined && sourceStat.size > input.maxBytes) {
      throw new OutboundMediaStagingError(`The media file is larger than the limit of ${input.maxBytes} bytes`);
    }

    const random = randomBytes(16).toString("hex");
    // The checksum is only known after the copy: write under a temporary name and give the file its final name only
    // when every byte is there.
    const partialPath = join(root, `${PARTIAL_PREFIX}${random}`);
    targetFd = openSync(
      partialPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
      0o600,
    );
    temporaryPath = partialPath;
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let copied = 0;
    for (;;) {
      const read = readSync(sourceFd, buffer, 0, buffer.length, null);
      if (read === 0) break;
      copied += read;
      if (input.maxBytes !== undefined && copied > input.maxBytes) {
        throw new OutboundMediaStagingError(`The media file is larger than the limit of ${input.maxBytes} bytes`);
      }
      const chunk = buffer.subarray(0, read);
      hash.update(chunk);
      let offset = 0;
      while (offset < chunk.length) offset += write(targetFd, chunk, offset, chunk.length - offset);
    }
    closeSync(targetFd);
    targetFd = undefined;

    const sha256 = hash.digest("hex");
    const stagedRef = `${sha256}-${random}`;
    // `rename` inside one directory is atomic: the final name exists only with all its bytes.
    renameSync(partialPath, join(root, stagedRef));
    temporaryPath = undefined;
    return {
      stagedRef,
      sha256,
      size: copied,
      filename: sanitizeMediaFilename(input.filename ?? input.sourcePath),
    };
  } catch (error) {
    if (targetFd !== undefined) {
      try {
        closeSync(targetFd);
      } catch {
        // no-cause: closing a descriptor that is already closed changes nothing; the copy error is rethrown below.
      }
    }
    // The partial copy of this attempt goes now, with its bytes (a full disk is the case that matters); the age-based
    // sweep only collects the partials of other, abandoned attempts.
    if (temporaryPath) {
      try {
        rmSync(temporaryPath, { force: true });
      } catch {
        // no-cause: a partial copy that cannot be removed now is collected by the age-based sweep; the copy error is rethrown below.
      }
    }
    sweepPartials(root);
    throw error;
  } finally {
    if (sourceFd !== undefined) closeSync(sourceFd);
  }
}

/** An abandoned partial copy (a crash mid-copy) is removed once it is a minute old; a live copy is never touched. */
function sweepPartials(root: string): void {
  try {
    for (const name of readdirSync(root)) {
      if (!name.startsWith(PARTIAL_PREFIX)) continue;
      const path = join(root, name);
      if (Date.now() - statSync(path).mtimeMs > 60_000) rmSync(path, { force: true });
    }
  } catch {
    // no-cause: a partial copy that cannot be listed or removed now is swept by the next copy or the boot sweep.
  }
}

export interface ResolveStagedMediaInput {
  readonly stagedRef: string;
  readonly sha256: string;
  readonly size: number;
  readonly root?: string;
}

/**
 * Turns a job's reference into the absolute path of the staged file, or throws `invalid_media`. Nothing outside the
 * root can be reached: the name must be exactly `<64 hex>-<32 hex>`, the entry must be a regular file (a symlink is
 * refused), its real path must stay under the real root, and its size and SHA-256 must match what the producer staged.
 */
export function resolveStagedOutboundMedia(input: ResolveStagedMediaInput): string {
  if (!isValidStagedRef(input.stagedRef)) {
    throw new OutboundMediaStagingError("The staged media reference is not valid");
  }
  if (!isValidSha256(input.sha256)) throw new OutboundMediaStagingError("The staged media checksum is not valid");
  const root = input.root ?? outboundMediaRoot();
  let realRoot: string;
  try {
    realRoot = safeRealpathSync(root);
  } catch (error) {
    throw missingFileError(error);
  }
  const path = join(realRoot, input.stagedRef);

  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(path);
  } catch (error) {
    throw missingFileError(error);
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new OutboundMediaStagingError("The staged media is not a regular file");
  }

  let real: string;
  try {
    real = safeRealpathSync(path);
  } catch (error) {
    throw missingFileError(error);
  }
  if (!real.startsWith(realRoot + sep)) throw new OutboundMediaStagingError("The staged media is outside its area");

  if (stat.size !== input.size) throw new OutboundMediaStagingError("The staged media size does not match");
  let digest: string;
  try {
    digest = sha256OfFile(real);
  } catch (error) {
    // Opened with O_NOFOLLOW: a link swapped in after the checks, or a file that became unreadable, ends here as a final
    // refusal, never as an untyped error that would be retried forever.
    throw new OutboundMediaStagingError("The staged media cannot be read", { cause: error });
  }
  if (digest !== input.sha256) throw new OutboundMediaStagingError("The staged media checksum does not match");
  return real;
}

function sha256OfFile(path: string): string {
  const hash = createHash("sha256");
  const fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  try {
    const buffer = Buffer.allocUnsafe(64 * 1024);
    for (;;) {
      const read = readSync(fd, buffer, 0, buffer.length, null);
      if (read === 0) break;
      hash.update(buffer.subarray(0, read));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest("hex");
}

/** Removes one staged file after a terminal acknowledgement. Idempotent; a bad reference removes nothing. */
export function removeStagedOutboundMedia(stagedRef: string, root: string = outboundMediaRoot()): void {
  if (!isValidStagedRef(stagedRef)) return;
  rmSync(join(root, stagedRef), { force: true });
}

/**
 * The boot sweep: removes staged files (and abandoned partial copies) older than `maxAgeMs`. A job older than that has
 * long since expired in the stream, so nothing is waiting for the file. Returns how many entries it removed.
 */
export function sweepOutboundMediaStaging(options: { now?: number; maxAgeMs?: number; root?: string } = {}): number {
  const root = options.root ?? outboundMediaRoot();
  if (!existsSync(root)) return 0;
  const now = options.now ?? Date.now();
  const maxAgeMs = options.maxAgeMs ?? OUTBOUND_MEDIA_MAX_AGE_MS;
  let removed = 0;
  for (const name of readdirSync(root)) {
    const isPartial = name.startsWith(PARTIAL_PREFIX);
    if (!isPartial && !isValidStagedRef(name)) continue;
    const path = join(root, name);
    try {
      const stat = lstatSync(path);
      if (!stat.isFile()) continue;
      if (now - stat.mtimeMs > maxAgeMs) {
        rmSync(path, { force: true });
        removed += 1;
      }
    } catch {
      // no-cause: another sweep or the consumer removed the entry first; the sweep goes on with the next one.
    }
  }
  return removed;
}
