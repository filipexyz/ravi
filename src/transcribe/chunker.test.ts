import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, stat, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, test } from "bun:test";
import { splitAudioChunks, withPrivateWorkDir } from "./chunker.js";

const execFileAsync = promisify(execFile);

async function hasCommand(command: string): Promise<boolean> {
  try {
    await execFileAsync(command, ["-version"]);
    return true;
  } catch {
    return false;
  }
}

describe("audio chunker", () => {
  test("re-encodes long ogg input chunks as provider-safe mp3", async () => {
    if (!(await hasCommand("ffmpeg")) || !(await hasCommand("ffprobe"))) {
      return;
    }

    const fixturePath = join(tmpdir(), `ravi-chunker-test-${Date.now()}.ogg`);
    try {
      await execFileAsync("ffmpeg", [
        "-y",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=880:duration=1.2",
        "-c:a",
        "libopus",
        "-b:a",
        "24k",
        "-v",
        "quiet",
        fixturePath,
      ]);

      const input = await readFile(fixturePath);
      const chunks = await splitAudioChunks(input, "ogg", { chunkDuration: 0.5, overlap: 0.1 });

      expect(chunks.length).toBeGreaterThan(1);
      expect(chunks[0].startSec).toBe(0);
      expect(chunks[1].startSec).toBeCloseTo(0.4, 3);
      for (const chunk of chunks) {
        expect(chunk.mimetype).toBe("audio/mpeg");
        expect(chunk.duration).toBeGreaterThanOrEqual(0.1);
        expect(chunk.buffer.length).toBeGreaterThan(0);
      }
    } finally {
      await unlink(fixturePath).catch(() => {});
    }
  });
});

describe("audio chunker with a forged container duration", () => {
  test("stops at the real end of the audio instead of looping over the declared duration", async () => {
    if (!(await hasCommand("ffmpeg")) || !(await hasCommand("ffprobe"))) {
      return;
    }

    const fixturePath = join(tmpdir(), `ravi-chunker-forged-${Date.now()}.ogg`);
    try {
      await execFileAsync("ffmpeg", [
        "-y",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:duration=1.2",
        "-c:a",
        "libopus",
        "-v",
        "quiet",
        fixturePath,
      ]);

      const input = await readFile(fixturePath);
      const chunks = await splitAudioChunks(input, "ogg", { chunkDuration: 0.5, overlap: 0.1, durationHintSec: 1e9 });

      expect(chunks.length).toBeGreaterThan(0);
      expect(chunks.length).toBeLessThanOrEqual(4);
    } finally {
      await unlink(fixturePath).catch(() => {});
    }
  }, 30_000);

  test("caps the chunk count", async () => {
    if (!(await hasCommand("ffmpeg")) || !(await hasCommand("ffprobe"))) {
      return;
    }

    const fixturePath = join(tmpdir(), `ravi-chunker-cap-${Date.now()}.ogg`);
    try {
      await execFileAsync("ffmpeg", [
        "-y",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:duration=3",
        "-c:a",
        "libopus",
        "-v",
        "quiet",
        fixturePath,
      ]);

      const input = await readFile(fixturePath);
      const chunks = await splitAudioChunks(input, "ogg", { chunkDuration: 0.5, overlap: 0.1, maxChunks: 2 });
      expect(chunks.length).toBe(2);
    } finally {
      await unlink(fixturePath).catch(() => {});
    }
  }, 30_000);
});

// Audio handed to ffmpeg must never sit in a shared, predictable path that
// another local user could pre-create or read; and it must not stay on disk.
describe("audio scratch directory", () => {
  async function withEmptyTmpdir(run: (root: string) => Promise<void>): Promise<void> {
    const previous = process.env.TMPDIR;
    const root = await mkdtemp(join(tmpdir(), "ravi-chunker-root-"));
    process.env.TMPDIR = root;
    try {
      await run(root);
    } finally {
      if (previous === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previous;
      await rm(root, { recursive: true, force: true });
    }
  }

  test("is a fresh owner-only directory directly under TMPDIR, one per call", async () => {
    await withEmptyTmpdir(async (root) => {
      const seen: string[] = [];
      for (let i = 0; i < 2; i++) {
        await withPrivateWorkDir(async (dir) => {
          seen.push(dir);
          expect(dirname(dir)).toBe(tmpdir());
          expect(basename(dir)).toStartWith("ravi-audio-");
          expect((await stat(dir)).mode & 0o777).toBe(0o700);
        });
      }
      expect(new Set(seen).size).toBe(2);
      expect(await readdir(root)).toEqual([]);
    });
  });

  test("is removed with its files when the work fails midway", async () => {
    await withEmptyTmpdir(async (root) => {
      await expect(
        withPrivateWorkDir(async (dir) => {
          await writeFile(join(dir, "input.ogg"), "audio");
          throw new Error("ffmpeg failed");
        }),
      ).rejects.toThrow("ffmpeg failed");
      expect(await readdir(root)).toEqual([]);
    });
  });

  test("leaves TMPDIR empty when splitting audio that cannot be read", async () => {
    await withEmptyTmpdir(async (root) => {
      await expect(splitAudioChunks(Buffer.from("not audio"), "ogg")).rejects.toThrow();
      expect(await readdir(root)).toEqual([]);
    });
  });
});
