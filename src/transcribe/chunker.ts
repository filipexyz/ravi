/**
 * Audio chunking via ffmpeg for long audio transcription.
 * Splits audio into segments with overlap to avoid cutting words at boundaries.
 */

import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { logger } from "../utils/logger.js";

const execFileAsync = promisify(execFile);
const log = logger.child("chunker");

interface ChunkOptions {
  /** Chunk duration in seconds (default: 600 = 10 min) */
  chunkDuration?: number;
  /** Overlap in seconds added before and after each chunk (default: 15) */
  overlap?: number;
  /** Duration hint for containers such as live WebM that do not store format duration. */
  durationHintSec?: number;
  /** Most chunks to cut (default: MAX_AUDIO_CHUNKS). */
  maxChunks?: number;
}

export interface AudioChunk {
  buffer: Buffer;
  startSec: number;
  duration?: number;
  mimetype?: string;
}

const MIN_TRANSCRIBABLE_DURATION_SEC = 0.1;
/**
 * The declared duration comes from container metadata the sender controls (a
 * sub-1 KB file can claim 1e9 s), so it never sizes the work on its own: it is
 * capped here, the chunk count is capped, and the loop stops at the first chunk
 * that decodes to nothing (the real end of the audio).
 */
export const MAX_TRANSCRIBE_SEC = 6 * 60 * 60;
export const MAX_AUDIO_CHUNKS = 40;
const CHUNK_OUTPUT_EXT = "mp3";
const CHUNK_OUTPUT_MIMETYPE = "audio/mpeg";

/**
 * A fresh directory only this process can open (mkdtemp creates it 0700), so
 * audio written for ffmpeg is never placed in a shared, predictable path that
 * another local user could pre-create, read or point elsewhere.
 */
async function withPrivateWorkDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "ravi-audio-"));
  try {
    return await run(dir);
  } finally {
    // no-cause: removing the private scratch directory is cleanup; the result (or the error) of `run` is what the caller needs.
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Get audio duration in seconds using ffprobe.
 */
export async function getAudioDuration(buffer: Buffer, ext: string): Promise<number> {
  return withPrivateWorkDir(async (dir) => {
    const tmpFile = join(dir, `probe.${ext}`);
    await writeFile(tmpFile, buffer);
    const { stdout } = await execFileAsync("ffprobe", [
      "-v",
      "quiet",
      "-show_entries",
      "format=duration",
      "-of",
      "csv=p=0",
      tmpFile,
    ]);
    const duration = parseFloat(stdout.trim());
    if (!Number.isFinite(duration)) {
      throw new Error(`Could not parse audio duration from ffprobe output: ${stdout.trim() || "<empty>"}`);
    }
    return duration;
  });
}

/**
 * Split audio buffer into overlapping chunks using ffmpeg.
 * Returns array of { buffer, startSec } for each chunk.
 */
export async function splitAudioChunks(buffer: Buffer, ext: string, opts: ChunkOptions = {}): Promise<AudioChunk[]> {
  const chunkDuration = opts.chunkDuration ?? 600;
  const overlap = opts.overlap ?? 15;
  if (chunkDuration <= overlap) {
    throw new Error("chunkDuration must be greater than overlap");
  }

  return withPrivateWorkDir(async (dir) => {
    const inputFile = join(dir, `input.${ext}`);
    await writeFile(inputFile, buffer);

    // Get total duration. Browser-recorded live WebM files frequently omit
    // container duration, so meeting capture can provide a trusted track hint.
    const declared = sanitizeDurationHint(opts.durationHintSec) ?? (await getAudioDuration(buffer, ext));
    const duration = Math.min(declared, MAX_TRANSCRIBE_SEC);
    if (declared > duration)
      log.warn("Declared audio duration exceeds max; clamping", {
        declared,
        max: duration,
      });
    const maxChunks = opts.maxChunks ?? MAX_AUDIO_CHUNKS;
    log.debug("Audio duration", { duration, chunkDuration, overlap });

    // If short enough, no need to split
    if (duration <= chunkDuration + overlap) {
      return [{ buffer, startSec: 0 }];
    }

    const chunks: AudioChunk[] = [];
    const step = chunkDuration - overlap; // keep one overlap window between adjacent chunks
    let start = 0;
    let index = 0;

    while (start < duration) {
      const chunkFile = join(dir, `chunk-${index}.${CHUNK_OUTPUT_EXT}`);
      const startSec = start;
      const segmentDuration = Math.min(chunkDuration, duration - startSec);
      if (segmentDuration < MIN_TRANSCRIBABLE_DURATION_SEC) {
        log.warn("Skipping too-short trailing audio chunk", {
          index,
          startSec,
          duration: segmentDuration,
        });
        break;
      }

      try {
        await execFileAsync("ffmpeg", [
          "-y",
          "-nostdin",
          "-ss",
          String(startSec),
          "-i",
          inputFile,
          "-t",
          String(segmentDuration),
          "-vn",
          "-map",
          "0:a:0",
          "-ac",
          "1",
          "-ar",
          "16000",
          "-c:a",
          "libmp3lame",
          "-b:a",
          "32k",
          "-v",
          "quiet",
          chunkFile,
        ]);

        const chunkBuffer = await readFile(chunkFile);
        let chunkDurationSec: number | undefined;
        try {
          chunkDurationSec = await getAudioDuration(chunkBuffer, CHUNK_OUTPUT_EXT);
        } catch (err) {
          log.warn("Could not detect chunk duration", {
            index,
            startSec,
            error: err,
          });
        }

        if (chunkDurationSec === undefined || chunkDurationSec < MIN_TRANSCRIBABLE_DURATION_SEC) {
          log.warn("Chunk empty or undecodable (past the real end of the audio); stopping", {
            index,
            startSec,
            duration: chunkDurationSec,
          });
          break;
        }
        chunks.push({
          buffer: chunkBuffer,
          startSec,
          duration: chunkDurationSec,
          mimetype: CHUNK_OUTPUT_MIMETYPE,
        });
        log.debug("Chunk created", {
          index,
          startSec,
          duration: chunkDurationSec,
          size: chunkBuffer.length,
          mimetype: CHUNK_OUTPUT_MIMETYPE,
        });
      } finally {
        await unlink(chunkFile).catch(() => {});
      }

      if (chunks.length >= maxChunks) {
        log.warn("Chunk cap reached; truncating", {
          duration,
          chunks: chunks.length,
        });
        break;
      }
      start = Number((start + step).toFixed(6));
      index++;
    }

    log.info("Audio split into chunks", {
      totalChunks: chunks.length,
      totalDuration: duration,
    });
    return chunks;
  });
}

function sanitizeDurationHint(value: number | undefined): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined;
  return value;
}
