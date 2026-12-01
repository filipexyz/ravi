import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tinyWebp } from "../test/webp.js";
import {
  STICKER_MAX_BYTES,
  STICKER_MIME_TYPE,
  STICKER_NOT_WEBP_MESSAGE,
  isWebpHeader,
  mediaTooLargeMessage,
  readFileHead,
} from "./outbound-sticker.js";

describe("the sticker rules shared by the producer and the driver", () => {
  it("fixes the format and the limit the sidecar sends", () => {
    expect(STICKER_MIME_TYPE).toBe("image/webp");
    expect(STICKER_MAX_BYTES).toBe(1024 * 1024);
  });

  it("says a size problem the same way for every kind, so the producer and the driver cannot differ", () => {
    expect(mediaTooLargeMessage("sticker", STICKER_MAX_BYTES)).toBe("the sticker is larger than 1048576 bytes");
    expect(mediaTooLargeMessage("image", 5)).toBe("the image is larger than 5 bytes");
  });

  it("says what to do when the format is wrong", () => {
    expect(STICKER_NOT_WEBP_MESSAGE).toContain("WebP");
    expect(STICKER_NOT_WEBP_MESSAGE).toContain("convert");
  });
});

describe("isWebpHeader", () => {
  it("accepts the RIFF container of a WebP file", () => {
    expect(isWebpHeader(tinyWebp().subarray(0, 12))).toBe(true);
    expect(isWebpHeader(tinyWebp())).toBe(true);
  });

  it("refuses PNG, JPEG, GIF, plain text, an empty file and a header cut short", () => {
    const refused: Uint8Array[] = [
      Buffer.from("\x89PNG\r\n\x1a\n\0\0\0\rIHDR"),
      Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1]),
      Buffer.from("GIF89a\x01\x00\x01\x00\x00\x00\x00;"),
      Buffer.from("webp, but only in the name"),
      Buffer.alloc(0),
      Buffer.from("RIFF\0\0\0\0WEB"),
    ];
    for (const head of refused) expect(isWebpHeader(head)).toBe(false);
  });

  it("needs both markers: RIFF alone (a WAV, an AVI) is not a sticker", () => {
    expect(isWebpHeader(Buffer.from("RIFF\0\0\0\0WAVEfmt "))).toBe(false);
    expect(isWebpHeader(Buffer.from("RIFF\0\0\0\0AVI LIST"))).toBe(false);
    expect(isWebpHeader(Buffer.from("XXXX\0\0\0\0WEBPVP8L"))).toBe(false);
  });
});

describe("readFileHead", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "outbound-sticker-head-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("reads the first bytes of a file, and fewer when the file is shorter", () => {
    const path = join(dir, "a.webp");
    writeFileSync(path, tinyWebp(64));
    expect(Buffer.from(readFileHead(path)!).equals(tinyWebp(64).subarray(0, 12))).toBe(true);
    const short = join(dir, "short");
    writeFileSync(short, "abc");
    expect(Buffer.from(readFileHead(short)!).toString()).toBe("abc");
  });

  it("returns undefined for a file that is missing", () => {
    expect(readFileHead(join(dir, "nope.webp"))).toBeUndefined();
  });

  it("does not follow a link at the last component: a link to a real WebP is not read through", () => {
    const real = join(dir, "real.webp");
    writeFileSync(real, tinyWebp());
    const link = join(dir, "link.webp");
    symlinkSync(real, link);
    expect(readFileHead(link)).toBeUndefined();
  });
});
