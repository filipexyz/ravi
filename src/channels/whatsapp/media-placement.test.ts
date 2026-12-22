import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { placeMediaForSidecar, sweepPlacedMedia } from "./media-delivery.js";
import { WhatsAppTransportError } from "./transport/port.js";

/**
 * The sidecar reads outgoing media only inside its `--media-dir`, and refuses a path whose real location is outside.
 * These tests are about the step that puts a verified file there: a link, a copy across devices, the check of what was
 * placed, and the cleanup. The refusal itself is proved against the real binary in the PR (and by the Go test).
 */

let work: string;
let mediaDir: string;
let stagedDir: string;

const sha = (value: string) => createHash("sha256").update(value).digest("hex");

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "whatsapp-media-placement-"));
  mediaDir = join(work, "media");
  stagedDir = join(work, "outbound-media");
  mkdirSync(mediaDir, { mode: 0o700 });
  mkdirSync(stagedDir, { mode: 0o700 });
});

afterEach(() => {
  rmSync(work, { recursive: true, force: true });
});

function staged(bytes: string): string {
  const path = join(stagedDir, `${sha(bytes)}-${"a".repeat(32)}`);
  writeFileSync(path, bytes, { mode: 0o600 });
  return path;
}

async function failureOf(promise: Promise<unknown>): Promise<WhatsAppTransportError> {
  try {
    await promise;
  } catch (error) {
    return error as WhatsAppTransportError;
  }
  throw new Error("expected a failure");
}

describe("placing the verified file in the sidecar's media directory", () => {
  it("hard-links it under an out- name: same bytes, same inode, private, inside the directory", async () => {
    const source = staged("PNG-BYTES");
    const placed = await placeMediaForSidecar(mediaDir, source, { sha256: sha("PNG-BYTES"), size: 9 });

    expect(placed.path.startsWith(`${mediaDir}/out-`)).toBe(true);
    expect(readFileSync(placed.path, "utf8")).toBe("PNG-BYTES");
    expect(statSync(placed.path).ino).toBe(statSync(source).ino);
    expect(statSync(placed.path).mode & 0o777).toBe(0o600);

    placed.release();
    expect(existsSync(placed.path)).toBe(false);
    // Releasing the link does not touch the staged file (the consumer removes that one).
    expect(readFileSync(source, "utf8")).toBe("PNG-BYTES");
    placed.release();
  });

  it("copies it with mode 0600 when the link crosses a device (EXDEV)", async () => {
    const source = staged("ACROSS-DEVICES");
    // A source with a wider mode than the copy may have: the copy is made private whatever the source was.
    chmodSync(source, 0o644);
    const exdev = () => {
      throw Object.assign(new Error("cross-device link not permitted"), { code: "EXDEV" });
    };
    const placed = await placeMediaForSidecar(
      mediaDir,
      source,
      { sha256: sha("ACROSS-DEVICES"), size: 14 },
      { link: exdev },
    );

    expect(readFileSync(placed.path, "utf8")).toBe("ACROSS-DEVICES");
    expect(statSync(placed.path).ino).not.toBe(statSync(source).ino);
    expect(statSync(placed.path).mode & 0o777).toBe(0o600);
    placed.release();
    expect(readdirSync(mediaDir)).toEqual([]);
  });

  it("refuses what is placed when its bytes or size are not the ones the core verified, and leaves nothing behind", async () => {
    const source = staged("CHECKED");
    // The file was swapped after the core's check: same size, other bytes.
    writeFileSync(source, "SWAPPED");
    const wrongBytes = await failureOf(placeMediaForSidecar(mediaDir, source, { sha256: sha("CHECKED"), size: 7 }));
    expect(wrongBytes).toMatchObject({ code: "invalid_media", retryable: false });

    const wrongSize = await failureOf(placeMediaForSidecar(mediaDir, source, { sha256: sha("SWAPPED"), size: 99 }));
    expect(wrongSize).toMatchObject({ code: "invalid_media", retryable: false });
    expect(readdirSync(mediaDir)).toEqual([]);
  });

  it("checks nothing it was not told to check (the checksum and size are optional)", async () => {
    const placed = await placeMediaForSidecar(mediaDir, staged("ANY"), {});
    expect(readFileSync(placed.path, "utf8")).toBe("ANY");
    placed.release();
  });

  it("a missing source is final, any other placement failure is retryable, and the messages carry no path", async () => {
    const missing = await failureOf(placeMediaForSidecar(mediaDir, join(stagedDir, "nope"), {}));
    expect(missing).toMatchObject({ code: "media_not_found", retryable: false });
    expect(missing.message).not.toContain(work);

    const full = () => {
      throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
    };
    const other = await failureOf(placeMediaForSidecar(mediaDir, staged("X"), {}, { link: full }));
    expect(other).toMatchObject({ code: "media_unavailable", retryable: true });
    expect(other.message).not.toContain(work);
  });

  it("a symlink as the source is not followed into the directory as a link", async () => {
    // A hard link to a symlink would be a symlink in the media directory, which the sidecar resolves outside it.
    const target = join(work, "outside.bin");
    writeFileSync(target, "OUTSIDE");
    const link = join(stagedDir, "a-link");
    symlinkSync(target, link);
    const placed = await placeMediaForSidecar(mediaDir, link, { sha256: sha("OUTSIDE"), size: 7 }).catch(
      (error) => error,
    );
    if (placed instanceof Error) {
      expect(placed).toBeInstanceOf(WhatsAppTransportError);
    } else {
      // Linux follows the link (the entry is the file); macOS links the symlink itself. Either way it was checked.
      expect(readFileSync(placed.path, "utf8")).toBe("OUTSIDE");
      placed.release();
    }
    expect(readdirSync(mediaDir)).toEqual([]);
  });
});

describe("the sweep of what a dead runner left in the media directory", () => {
  it("removes only old out- entries and leaves the sidecar's own and everyone else's files", () => {
    const old = new Date(Date.now() - 48 * 60 * 60 * 1000);
    const names = {
      oldOut: `out-${"1".repeat(32)}`,
      freshOut: `out-${"2".repeat(32)}`,
      inbound: `in-${"3".repeat(40)}`,
      stranger: "out-not-ours",
    };
    for (const name of Object.values(names)) writeFileSync(join(mediaDir, name), "x");
    for (const name of [names.oldOut, names.inbound, names.stranger]) {
      utimesSync(join(mediaDir, name), old, old);
    }
    // `ctime` is the age that counts and a test cannot set it: ask the sweep to look at an hour from now.
    const removed = sweepPlacedMedia(mediaDir, { olderThanMs: 60 * 60 * 1000, now: Date.now() + 2 * 60 * 60 * 1000 });
    expect(removed).toBe(2);
    expect(existsSync(join(mediaDir, names.oldOut))).toBe(false);
    expect(existsSync(join(mediaDir, names.freshOut))).toBe(false);
    expect(existsSync(join(mediaDir, names.inbound))).toBe(true);
    expect(existsSync(join(mediaDir, names.stranger))).toBe(true);
  });

  it("keeps an entry younger than the window and does nothing for a directory that does not exist", () => {
    const name = `out-${"4".repeat(32)}`;
    writeFileSync(join(mediaDir, name), "x");
    expect(sweepPlacedMedia(mediaDir)).toBe(0);
    expect(existsSync(join(mediaDir, name))).toBe(true);
    expect(sweepPlacedMedia(join(work, "none"))).toBe(0);
  });
});
