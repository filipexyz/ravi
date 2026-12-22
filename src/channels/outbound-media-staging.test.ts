import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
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
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CHANNEL_OUTBOUND_MAX_AGE_MS } from "./outbound-stream.js";
import {
  OUTBOUND_MEDIA_MAX_AGE_MS,
  OutboundMediaStagingError,
  isValidStagedRef,
  outboundMediaRoot,
  removeStagedOutboundMedia,
  resolveStagedOutboundMedia,
  sanitizeMediaFilename,
  stageOutboundMedia,
  sweepOutboundMediaStaging,
} from "./outbound-media-staging.js";

let work: string;
let root: string;

function sha(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function source(name: string, bytes: Buffer | string): string {
  const path = join(work, name);
  writeFileSync(path, bytes);
  return path;
}

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "outbound-media-staging-"));
  root = join(work, "area", "outbound-media");
});

afterEach(() => {
  rmSync(work, { recursive: true, force: true });
});

describe("outbound media staging: copy", () => {
  it("copies the file into a private area and names it by its checksum", () => {
    const bytes = Buffer.from("not really a png, but bytes are bytes");
    const staged = stageOutboundMedia({ sourcePath: source("photo.png", bytes), root });

    expect(staged.size).toBe(bytes.length);
    expect(staged.sha256).toBe(sha(bytes));
    expect(staged.filename).toBe("photo.png");
    expect(isValidStagedRef(staged.stagedRef)).toBe(true);
    expect(staged.stagedRef.startsWith(`${staged.sha256}-`)).toBe(true);
    expect(readFileSync(join(root, staged.stagedRef))).toEqual(bytes);
    // The root and the file are private, with no moment in between where they were wider.
    expect(statSync(root).mode & 0o777).toBe(0o700);
    expect(statSync(join(root, staged.stagedRef)).mode & 0o777).toBe(0o600);
    // Only the final name is left: no partial copy.
    expect(readdirSync(root)).toEqual([staged.stagedRef]);
  });

  it("creates the file private from the first byte, whatever the process umask", () => {
    // With umask 0 only the mode passed at creation limits the file: a widening there would show as 0666 here.
    const previous = process.umask(0);
    try {
      const staged = stageOutboundMedia({ sourcePath: source("m.bin", "mode"), root });
      expect(statSync(join(root, staged.stagedRef)).mode & 0o777).toBe(0o600);
    } finally {
      process.umask(previous);
    }
  });

  it("tightens a root that already exists with a wider mode", () => {
    mkdirSync(root, { recursive: true });
    chmodSync(root, 0o755);
    stageOutboundMedia({ sourcePath: source("a.bin", "x"), root });
    expect(statSync(root).mode & 0o777).toBe(0o700);
  });

  it("two requests for the same bytes get two different staged names", () => {
    const path = source("same.bin", "same bytes");
    const first = stageOutboundMedia({ sourcePath: path, root });
    const second = stageOutboundMedia({ sourcePath: path, root });
    expect(first.sha256).toBe(second.sha256);
    expect(first.stagedRef).not.toBe(second.stagedRef);
  });

  it("refuses a missing file, a directory, an empty file and a symlink, with the typed non-retryable error", () => {
    const refusal = (sourcePath: string) => {
      try {
        stageOutboundMedia({ sourcePath, root });
      } catch (error) {
        return error;
      }
      return undefined;
    };

    const missing = refusal(join(work, "nope.png"));
    expect(missing).toBeInstanceOf(OutboundMediaStagingError);
    expect((missing as OutboundMediaStagingError).code).toBe("invalid_media");
    expect((missing as OutboundMediaStagingError).retryable).toBe(false);

    expect(refusal(work)).toBeInstanceOf(OutboundMediaStagingError);
    expect(refusal(source("empty.bin", ""))).toBeInstanceOf(OutboundMediaStagingError);

    const target = source("real.bin", "real");
    const link = join(work, "link.bin");
    symlinkSync(target, link);
    expect(refusal(link)).toBeInstanceOf(OutboundMediaStagingError);
    // A refused source leaves nothing behind in the area.
    expect(readdirSync(root)).toEqual([]);
  });

  it("refuses a file above the limit before and while copying", () => {
    const path = source("big.bin", Buffer.alloc(2048, 1));
    expect(() => stageOutboundMedia({ sourcePath: path, root, maxBytes: 1024 })).toThrow(OutboundMediaStagingError);
    expect(readdirSync(root)).toEqual([]);
  });

  it("never lets the display name carry a directory or a control character", () => {
    expect(sanitizeMediaFilename("../../etc/passwd")).toBe("passwd");
    expect(sanitizeMediaFilename("a\\b\\c.txt")).toBe("c.txt");
    expect(sanitizeMediaFilename("bad\u0000name\u001f.png")).toBe("badname.png");
    expect(sanitizeMediaFilename("..")).toBe("file");
    expect(sanitizeMediaFilename("")).toBe("file");
    expect(sanitizeMediaFilename(undefined, "fallback")).toBe("fallback");
  });

  it("a FIFO as the source is refused at once instead of waiting for a writer", () => {
    const fifo = join(work, "pipe");
    const made = spawnSync("mkfifo", [fifo]);
    expect(made.status).toBe(0);
    // In a child process with a deadline: a copy that blocked on the open would hang this test, not fail it.
    const script = `
      const { stageOutboundMedia, OutboundMediaStagingError } = await import(${JSON.stringify(join(import.meta.dir, "outbound-media-staging.ts"))});
      try {
        stageOutboundMedia({ sourcePath: ${JSON.stringify(fifo)}, root: ${JSON.stringify(root)} });
        process.exit(2);
      } catch (error) {
        process.exit(error instanceof OutboundMediaStagingError ? 0 : 3);
      }
    `;
    const child = spawnSync("bun", ["-e", script], { timeout: 10_000 });
    // A deadline kill leaves `status` null: only a clean refusal exits 0.
    expect(child.status).toBe(0);
    expect(readdirSync(root)).toEqual([]);
  });

  it("removes the partial copy of a failed attempt at once, even a few seconds old", () => {
    const path = source("big.bin", Buffer.alloc(200 * 1024, 7));
    let writes = 0;
    const failing = ((fd: number, buffer: Uint8Array, offset: number, length: number) => {
      writes += 1;
      if (writes === 2) throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
      return writeSync(fd, buffer, offset, length);
    }) as typeof writeSync;
    expect(() => stageOutboundMedia({ sourcePath: path, root }, { write: failing })).toThrow("no space left");
    expect(writes).toBe(2);
    // The partial was seconds old: the age-based sweep would have kept it. Nothing is left.
    expect(readdirSync(root)).toEqual([]);
  });

  it("defaults the area to <state>/channels/outbound-media", () => {
    expect(outboundMediaRoot("/some/state")).toBe("/some/state/channels/outbound-media");
  });
});

describe("outbound media staging: resolve", () => {
  function stageOne(bytes = Buffer.from("payload")) {
    const staged = stageOutboundMedia({ sourcePath: source("f.bin", bytes), root });
    return { staged, input: { stagedRef: staged.stagedRef, sha256: staged.sha256, size: staged.size, root } };
  }

  it("resolves a staged file to its real path inside the area", () => {
    const { input } = stageOne();
    const path = resolveStagedOutboundMedia(input);
    expect(readFileSync(path, "utf8")).toBe("payload");
    expect(path.endsWith(input.stagedRef)).toBe(true);
  });

  it("refuses a reference that is not exactly <sha256>-<random>", () => {
    const { input } = stageOne();
    for (const stagedRef of [
      "..",
      "../x",
      "a/b",
      `${input.stagedRef}/..`,
      `/${input.stagedRef}`,
      input.stagedRef.slice(0, -1),
      `${input.stagedRef}x`,
      "",
      ".partial-abc",
    ]) {
      expect(() => resolveStagedOutboundMedia({ ...input, stagedRef })).toThrow(OutboundMediaStagingError);
    }
    expect(() => resolveStagedOutboundMedia({ ...input, sha256: "not-a-hash" })).toThrow(OutboundMediaStagingError);
  });

  it("refuses a file that vanished with its own code, media_expired, and everything else as invalid_media", () => {
    const { input } = stageOne();
    removeStagedOutboundMedia(input.stagedRef, root);
    const codeOf = (fn: () => unknown) => {
      try {
        fn();
      } catch (error) {
        return (error as OutboundMediaStagingError).code;
      }
      return undefined;
    };
    expect(codeOf(() => resolveStagedOutboundMedia(input))).toBe("media_expired");
    // A bad reference, a wrong checksum or a changed file is not an expired one.
    expect(codeOf(() => resolveStagedOutboundMedia({ ...input, stagedRef: "../x" }))).toBe("invalid_media");
    // An area that cannot be looked into for another reason than "not there" (a file in its place) is not "expired".
    const notAnArea = source("not-an-area", "x");
    expect(codeOf(() => resolveStagedOutboundMedia({ ...input, root: join(notAnArea, "inside") }))).toBe(
      "invalid_media",
    );
    const other = stageOutboundMedia({ sourcePath: source("o.bin", "other"), root });
    writeFileSync(join(root, other.stagedRef), "OTHER");
    expect(
      codeOf(() =>
        resolveStagedOutboundMedia({ stagedRef: other.stagedRef, sha256: other.sha256, size: other.size, root }),
      ),
    ).toBe("invalid_media");
  });

  it("refuses a file whose bytes changed after staging, even with the same size", () => {
    const { staged, input } = stageOne(Buffer.from("AAAA"));
    writeFileSync(join(root, staged.stagedRef), Buffer.from("BBBB"));
    expect(() => resolveStagedOutboundMedia(input)).toThrow(OutboundMediaStagingError);
  });

  it("refuses a different size and a different checksum", () => {
    const { input } = stageOne();
    expect(() => resolveStagedOutboundMedia({ ...input, size: input.size + 1 })).toThrow(OutboundMediaStagingError);
    expect(() => resolveStagedOutboundMedia({ ...input, sha256: sha("something else") })).toThrow(
      OutboundMediaStagingError,
    );
  });

  it("refuses a symlink in the area, even one that points at a file with the right bytes", () => {
    const { staged, input } = stageOne(Buffer.from("secret outside the area"));
    const outside = source("outside.bin", Buffer.from("secret outside the area"));
    const linkName = `${sha("secret outside the area")}-${"0".repeat(32)}`;
    symlinkSync(outside, join(root, linkName));
    expect(() =>
      resolveStagedOutboundMedia({ stagedRef: linkName, sha256: staged.sha256, size: input.size, root }),
    ).toThrow(OutboundMediaStagingError);
  });

  it("refuses a symlink that points at another staged file inside the area", () => {
    const { staged, input } = stageOne(Buffer.from("same bytes"));
    const linkName = `${staged.sha256}-${"1".repeat(32)}`;
    symlinkSync(join(root, staged.stagedRef), join(root, linkName));
    expect(() => resolveStagedOutboundMedia({ ...input, stagedRef: linkName })).toThrow(OutboundMediaStagingError);
  });

  it("refuses when the area itself does not exist", () => {
    expect(() =>
      resolveStagedOutboundMedia({
        stagedRef: `${"a".repeat(64)}-${"b".repeat(32)}`,
        sha256: "a".repeat(64),
        size: 1,
        root: join(work, "no-such-area"),
      }),
    ).toThrow(OutboundMediaStagingError);
  });
});

describe("outbound media staging: removal and sweep", () => {
  it("removes one staged file, idempotently, and ignores a reference that is not one", () => {
    const staged = stageOutboundMedia({ sourcePath: source("r.bin", "r"), root });
    removeStagedOutboundMedia(staged.stagedRef, root);
    expect(existsSync(join(root, staged.stagedRef))).toBe(false);
    removeStagedOutboundMedia(staged.stagedRef, root);
    // A bad reference removes nothing, in particular nothing outside the area.
    const bystander = source("bystander.bin", "stay");
    removeStagedOutboundMedia("../bystander.bin", root);
    expect(existsSync(bystander)).toBe(true);
  });

  it("the boot sweep removes only what is older than the window", () => {
    const old = stageOutboundMedia({ sourcePath: source("o.bin", "old"), root });
    const fresh = stageOutboundMedia({ sourcePath: source("n.bin", "new"), root });
    const partial = join(root, ".partial-deadbeef");
    writeFileSync(partial, "half");
    const stranger = join(root, "not-a-staged-name");
    writeFileSync(stranger, "keep");
    const longAgo = new Date(Date.now() - OUTBOUND_MEDIA_MAX_AGE_MS - 60 * 60 * 1000);
    utimesSync(join(root, old.stagedRef), longAgo, longAgo);
    utimesSync(partial, longAgo, longAgo);

    expect(sweepOutboundMediaStaging({ root })).toBe(2);
    expect(existsSync(join(root, old.stagedRef))).toBe(false);
    expect(existsSync(partial)).toBe(false);
    expect(existsSync(join(root, fresh.stagedRef))).toBe(true);
    expect(existsSync(stranger)).toBe(true);
  });

  it("a staged file outlives every job that can still reference it: the window is longer than the stream's retention", () => {
    expect(OUTBOUND_MEDIA_MAX_AGE_MS).toBeGreaterThan(CHANNEL_OUTBOUND_MAX_AGE_MS);
    // Eight days old is a job still on the stream (retention 7 days) or one that just left it: not swept at 24 hours.
    const staged = stageOutboundMedia({ sourcePath: source("w.bin", "waiting"), root });
    const twoDaysAgo = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    utimesSync(join(root, staged.stagedRef), twoDaysAgo, twoDaysAgo);
    expect(sweepOutboundMediaStaging({ root })).toBe(0);
    expect(existsSync(join(root, staged.stagedRef))).toBe(true);
  });

  it("the sweep of an area that does not exist is a no-op", () => {
    expect(sweepOutboundMediaStaging({ root: join(work, "none") })).toBe(0);
  });
});
