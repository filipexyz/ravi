import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import {
  createInboundMediaLoader,
  ensureWhatsappMediaDir,
  InboundMediaLoadError,
  whatsappMediaDir,
} from "./inbound-media-loader.js";
import {
  WhatsAppTransportError,
  type DownloadMediaArgs,
  type DownloadMediaResult,
  type WhatsAppTransport,
} from "./transport/port.js";

let root: string;
let mediaDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ravi-media-loader-"));
  mediaDir = whatsappMediaDir(root, "main");
  ensureWhatsappMediaDir(mediaDir);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

type Download = (args: DownloadMediaArgs) => Promise<DownloadMediaResult>;

function transportOf(download: Download): Pick<WhatsAppTransport, "downloadMedia"> & { calls: DownloadMediaArgs[] } {
  const calls: DownloadMediaArgs[] = [];
  return {
    calls,
    downloadMedia: (args) => {
      calls.push(args);
      return download(args);
    },
  };
}

/** What the sidecar does: write the file at `destPath` and report it. */
function writes(bytes: Buffer, mimeType?: string): Download {
  return async (args) => {
    await writeFile(args.destPath, bytes);
    return { path: args.destPath, bytes: bytes.length, ...(mimeType ? { mimeType } : {}) };
  };
}

function loaderFor(transport: Pick<WhatsAppTransport, "downloadMedia">) {
  return createInboundMediaLoader({ instance: "main", mediaDir, transport });
}

const REQUEST = {
  maxBytes: undefined,
  mimeType: "image/jpeg",
  externalId: "3EB0A1B2C3D4",
  mediaUrl: "ref-1",
};

describe("inbound media loader", () => {
  it("downloads into the media directory, returns the bytes and leaves no file behind", async () => {
    const bytes = Buffer.from("jpeg bytes");
    const transport = transportOf(writes(bytes, "image/jpeg"));
    const result = await loaderFor(transport)(REQUEST);

    expect(result?.equals(bytes)).toBe(true);
    expect(transport.calls).toHaveLength(1);
    const call = transport.calls[0] as DownloadMediaArgs;
    expect(call.mediaRef).toBe("ref-1");
    expect(call.destPath.startsWith(`${mediaDir}/in-`)).toBe(true);
    expect(existsSync(call.destPath)).toBe(false);
    expect(existsSync(`${call.destPath}.part`)).toBe(false);
  });

  it("names the file from the ids, never from anything the sender controls", async () => {
    const transport = transportOf(writes(Buffer.from("x")));
    await loaderFor(transport)({ ...REQUEST, externalId: "../../../etc/passwd" });
    const dest = (transport.calls[0] as DownloadMediaArgs).destPath;
    expect(relative(mediaDir, dest).startsWith("..")).toBe(false);
    expect(dest).toMatch(/\/in-[0-9a-f]{40}$/);
  });

  it("gives two messages two different files and the same message the same one", async () => {
    const transport = transportOf(writes(Buffer.from("x")));
    const load = loaderFor(transport);
    await load(REQUEST);
    await load(REQUEST);
    await load({ ...REQUEST, externalId: "OTHER" });
    const [a, b, c] = transport.calls.map((call) => call.destPath);
    expect(a).toBe(b as string);
    expect(a).not.toBe(c as string);
  });

  it("removes a file an earlier attempt left, because the sidecar refuses a destination that exists", async () => {
    let existedAtCall: boolean | undefined;
    const transport = transportOf(async (args) => {
      existedAtCall = existsSync(args.destPath) || existsSync(`${args.destPath}.part`);
      return writes(Buffer.from("fresh"))(args);
    });
    const load = loaderFor(transport);
    await load(REQUEST); // learns the destination
    const dest = (transport.calls[0] as DownloadMediaArgs).destPath;
    writeFileSync(dest, "stale");
    writeFileSync(`${dest}.part`, "stale");
    const result = await load(REQUEST);
    expect(existedAtCall).toBe(false);
    expect(result?.toString()).toBe("fresh");
  });

  it("answers null for media over the cap of its kind, and removes the file", async () => {
    const transport = transportOf(writes(Buffer.alloc(11)));
    const result = await loaderFor(transport)({ ...REQUEST, maxBytes: 10 });
    expect(result).toBeNull();
    expect(existsSync((transport.calls[0] as DownloadMediaArgs).destPath)).toBe(false);
  });

  it("answers null when the sidecar's own length is over the cap, without reading the file", async () => {
    const transport = transportOf(async (args) => {
      await writeFile(args.destPath, "small");
      return { path: args.destPath, bytes: 21 * 1024 * 1024 };
    });
    expect(await loaderFor(transport)(REQUEST)).toBeNull();
  });

  it("answers null when the downloaded type is not the one the message declared", async () => {
    const transport = transportOf(writes(Buffer.from("MZ"), "application/x-msdownload"));
    expect(await loaderFor(transport)(REQUEST)).toBeNull();
  });

  it("compares types without their parameters or case", async () => {
    const transport = transportOf(writes(Buffer.from("ogg"), "audio/ogg; codecs=opus"));
    const result = await loaderFor(transport)({ ...REQUEST, mimeType: "Audio/OGG" });
    expect(result?.toString()).toBe("ogg");
  });

  it("answers null when the sidecar placed the file somewhere else than asked", async () => {
    const transport = transportOf(async (args) => {
      await writeFile(args.destPath, "x");
      return { path: join(root, "elsewhere"), bytes: 1 };
    });
    expect(await loaderFor(transport)(REQUEST)).toBeNull();
  });

  it("answers null for a link where the file should be: it is not what the sidecar wrote", async () => {
    const secret = join(root, "secret.txt");
    writeFileSync(secret, "do not read");
    const transport = transportOf(async (args) => {
      symlinkSync(secret, args.destPath);
      return { path: args.destPath, bytes: 11 };
    });
    expect(await loaderFor(transport)(REQUEST)).toBeNull();
    expect(existsSync(secret)).toBe(true);
  });

  it("answers null, without calling the sidecar, when the message has no usable reference", async () => {
    const transport = transportOf(writes(Buffer.from("x")));
    const load = loaderFor(transport);
    expect(await load({ ...REQUEST, mediaUrl: undefined })).toBeNull();
    expect(await load({ ...REQUEST, mediaUrl: "" })).toBeNull();
    expect(await load({ ...REQUEST, mediaUrl: "r".repeat(16 * 1024 + 1) })).toBeNull();
    expect(transport.calls).toHaveLength(0);
  });

  it("answers null when a retry cannot help: a permanent refusal of the sidecar (an expired reference)", async () => {
    const transport = transportOf(async () => {
      throw new WhatsAppTransportError("media_expired", "the media is no longer available", false);
    });
    expect(await loaderFor(transport)(REQUEST)).toBeNull();
  });

  it("holds the message when the download fails in a way a retry can fix", async () => {
    const transport = transportOf(async () => {
      throw new WhatsAppTransportError("transport_unavailable", "the sidecar is restarting", true);
    });
    const error = await loaderFor(transport)(REQUEST).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(InboundMediaLoadError);
    expect((error as InboundMediaLoadError).reason).toBe("media_download_failed");
  });

  it("holds the message when the failure is not a typed transport error either", async () => {
    const transport = transportOf(async () => {
      throw new Error("socket closed");
    });
    const error = await loaderFor(transport)(REQUEST).catch((caught: unknown) => caught);
    expect((error as InboundMediaLoadError).reason).toBe("media_download_failed");
  });

  it("holds the message when the downloaded file cannot be read", async () => {
    const transport = transportOf(async (args) => ({ path: args.destPath, bytes: 3 }));
    const error = await loaderFor(transport)(REQUEST).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(InboundMediaLoadError);
    expect((error as InboundMediaLoadError).reason).toBe("media_read_failed");
  });

  it("downloads the same message again when the first attempt did not finish (a retry is a new download)", async () => {
    let attempt = 0;
    const transport = transportOf(async (args) => {
      attempt += 1;
      if (attempt === 1) throw new WhatsAppTransportError("transport_unavailable", "down", true);
      return writes(Buffer.from("second"))(args);
    });
    const load = loaderFor(transport);
    await load(REQUEST).catch(() => undefined);
    expect((await load(REQUEST))?.toString()).toBe("second");
    expect(transport.calls).toHaveLength(2);
  });
});

describe("the media directory", () => {
  it("is created private, and a looser one is tightened", async () => {
    const dir = whatsappMediaDir(root, "other");
    ensureWhatsappMediaDir(dir);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    await mkdir(join(root, "loose"), { mode: 0o755 });
    ensureWhatsappMediaDir(join(root, "loose"));
    expect(statSync(join(root, "loose")).mode & 0o777).toBe(0o700);
  });

  it("lives under the instance's own directory", () => {
    expect(whatsappMediaDir("/state", "main")).toBe("/state/channels/whatsapp/main/media");
  });
});
