import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeFifo, probeInChild } from "../fs/fifo-probe.js";
import type { ChannelConfig, InstanceConfig } from "../router/router-db.js";
import { getRaviStateDir } from "../utils/paths.js";
import type { OutboundAccountConfig } from "./account-resolution.js";
import {
  MEDIA_SEND_SESSION_NAME,
  OUTBOUND_MEDIA_PRODUCER_LIMIT_BYTES,
  OutboundMediaRouteError,
  describeNativeMediaPublish,
  enqueueNativeMedia,
  guardOutboundMediaSource,
  normalizeOutboundMimeType,
  routeOutboundMedia,
} from "./outbound-media-router.js";
import { stageOutboundMedia } from "./outbound-media-staging.js";
import type { ChannelOutboundJob } from "./outbound-stream.js";
import { tinyWebp } from "../test/webp.js";

const OMNI_UUID = "11111111-1111-1111-1111-111111111111";

function instance(name: string): InstanceConfig {
  return {
    name,
    instanceId: OMNI_UUID,
    channel: "whatsapp",
    dmPolicy: "open",
    groupPolicy: "open",
    contactIntakeMode: "off",
    createdAt: 1,
    updatedAt: 1,
  };
}

function nativeRow(overrides: Partial<ChannelConfig> = {}): ChannelConfig {
  return {
    name: "main",
    provider: "whatsapp",
    enabled: true,
    mode: "active",
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function config(overrides: Partial<OutboundAccountConfig> = {}): OutboundAccountConfig {
  return { channels: {}, instances: {}, instanceToAccount: {}, ...overrides };
}

const omniOnly = config({ instances: { main: instance("main") }, instanceToAccount: { [OMNI_UUID]: "main" } });
const nativeActive = config({
  channels: { main: nativeRow() },
  instances: { main: instance("main") },
  instanceToAccount: { [OMNI_UUID]: "main" },
});
const nativeShadow = config({
  channels: { main: nativeRow({ mode: "shadow" }) },
  instances: { main: instance("main") },
  instanceToAccount: { [OMNI_UUID]: "main" },
});

describe("routeOutboundMedia: the same rule that decides the text of the account", () => {
  it("keeps an Omni account on the Omni", () => {
    expect(routeOutboundMedia("main", { channel: "whatsapp", config: omniOnly })).toMatchObject({
      kind: "omni",
      accountId: "main",
    });
  });

  it("sends an account an active native row owns to the native channel", () => {
    expect(routeOutboundMedia("main", { channel: "whatsapp", config: nativeActive })).toMatchObject({
      kind: "native",
      accountId: "main",
      provider: "whatsapp",
      channelName: "main",
    });
  });

  it("keeps a shadow native row on the Omni (it only observes)", () => {
    expect(routeOutboundMedia("main", { channel: "whatsapp", config: nativeShadow }).kind).toBe("omni");
  });

  it("keeps a disabled native row on the Omni", () => {
    const disabled = config({
      channels: { main: nativeRow({ enabled: false }) },
      instances: { main: instance("main") },
      instanceToAccount: { [OMNI_UUID]: "main" },
    });
    expect(routeOutboundMedia("main", { channel: "whatsapp", config: disabled }).kind).toBe("omni");
  });

  it("reports a Slack account as slack with its credential state", () => {
    const slack = config({
      channels: {
        "team-slack": {
          name: "team-slack",
          provider: "slack",
          enabled: true,
          credentialConnection: "c",
          createdAt: 1,
          updatedAt: 1,
        },
      },
    });
    expect(routeOutboundMedia("team-slack", { channel: "slack", config: slack })).toMatchObject({
      kind: "slack",
      credentialConfigured: true,
    });
  });

  it("reports an unknown account as unresolved", () => {
    expect(routeOutboundMedia("nobody", { channel: "whatsapp", config: config() }).kind).toBe("unresolved");
  });
});

describe("guardOutboundMediaSource: nothing from the Ravi state directory leaves as media", () => {
  let outside: string;
  const inState: string[] = [];

  beforeEach(() => {
    outside = mkdtempSync(join(tmpdir(), "media-router-outside-"));
  });

  afterEach(() => {
    rmSync(outside, { recursive: true, force: true });
    for (const path of inState.splice(0)) rmSync(path, { recursive: true, force: true });
  });

  function inStateDir(name: string, bytes: string): string {
    const dir = join(getRaviStateDir(), "media-router-guard");
    mkdirSync(dir, { recursive: true });
    inState.push(dir);
    const path = join(dir, name);
    writeFileSync(path, bytes);
    return path;
  }

  it("accepts an ordinary file and returns its real path", () => {
    const file = join(outside, "foto.png");
    writeFileSync(file, "PNG");
    expect(guardOutboundMediaSource(file)).toBe(realpathOf(file));
  });

  it("refuses a file inside the state directory (credentials, .env, device.db, keys, the staging area)", () => {
    for (const name of [".env", "device.db", "shadow.key", "credentials.json"]) {
      const secret = inStateDir(name, "SECRET");
      expect(() => guardOutboundMediaSource(secret)).toThrow(OutboundMediaRouteError);
      try {
        guardOutboundMediaSource(secret);
      } catch (error) {
        expect(error).toMatchObject({ code: "invalid_media", retryable: false });
      }
    }
  });

  it("refuses a symlink outside the state directory that resolves into it", () => {
    const secret = inStateDir("device.db", "SECRET");
    const link = join(outside, "innocent.png");
    symlinkSync(secret, link);
    expect(() => guardOutboundMediaSource(link)).toThrow(OutboundMediaRouteError);
  });

  it("refuses a link whose directory component points into the state directory", () => {
    inStateDir("device.db", "SECRET");
    const linkDir = join(outside, "dir");
    symlinkSync(join(getRaviStateDir(), "media-router-guard"), linkDir);
    expect(() => guardOutboundMediaSource(join(linkDir, "device.db"))).toThrow(OutboundMediaRouteError);
  });

  it("refuses a file that does not exist, with a final error", () => {
    expect(() => guardOutboundMediaSource(join(outside, "missing.png"))).toThrow(OutboundMediaRouteError);
  });
});

function realpathOf(path: string): string {
  return realpathSync(path);
}

describe("enqueueNativeMedia", () => {
  let work: string;
  let root: string;
  let published: ChannelOutboundJob[];
  const target = { channel: "whatsapp", accountId: "main", chatId: "5511900000001@s.whatsapp.net" };

  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), "media-router-enqueue-"));
    root = join(work, "staging");
    published = [];
  });

  afterEach(() => {
    rmSync(work, { recursive: true, force: true });
  });

  const deps = () => ({
    stage: (input: Parameters<typeof stageOutboundMedia>[0]) => stageOutboundMedia({ ...input, root }),
    publish: async (job: ChannelOutboundJob) => {
      published.push(job);
      return { status: "published" as const } as never;
    },
  });

  function file(name: string, bytes: string): string {
    const path = join(work, name);
    writeFileSync(path, bytes);
    return path;
  }

  it("copies the file, then publishes a media job that names only the staged copy", async () => {
    const source = file("foto.png", "PNG-BYTES");
    const result = await enqueueNativeMedia(
      { target, filePath: source, kind: "image", mimeType: "image/png", caption: "segue" },
      deps(),
    );

    expect(published).toHaveLength(1);
    const content = published[0]!.request.content;
    expect(content.type).toBe("media");
    if (content.type !== "media") throw new Error("not media");
    expect(content.media).toMatchObject({ kind: "image", mimeType: "image/png", caption: "segue", size: 9 });
    expect(content.media.stagedRef).not.toContain("/");
    // The agent's path is not in the job anywhere.
    expect(JSON.stringify(published[0])).not.toContain(source);
    // The bytes are in the staging area under the job's reference: the source can be deleted now.
    rmSync(source);
    expect(readFileSync(join(root, content.media.stagedRef), "utf8")).toBe("PNG-BYTES");
    expect(result.warnings).toEqual([]);
    expect(published[0]!.request.origin.sessionName).toBe(MEDIA_SEND_SESSION_NAME);
  });

  it("uses the session name and the idempotency key it is given (a redelivered response is one message)", async () => {
    const source = file("a.png", "A");
    await enqueueNativeMedia(
      { target, filePath: source, kind: "image", sessionName: "agent:main:dm", idempotencyKey: "key-1" },
      deps(),
    );
    await enqueueNativeMedia(
      { target, filePath: source, kind: "image", sessionName: "agent:main:dm", idempotencyKey: "key-1" },
      deps(),
    );
    expect(published.map((job) => job.request.idempotencyKey)).toEqual(["key-1", "key-1"]);
    expect(published[0]!.request.origin.sessionName).toBe("agent:main:dm");
  });

  it("warns that the caption of an audio file is ignored instead of dropping it silently", async () => {
    const source = file("nota.ogg", "OGG");
    const result = await enqueueNativeMedia(
      { target, filePath: source, kind: "audio", caption: "olha isso", voiceNote: true },
      deps(),
    );
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain("caption");
    expect(result.warnings[0]).toContain("audio");
  });

  it("does not warn for a caption on an image or a document", async () => {
    const source = file("doc.pdf", "PDF");
    const image = await enqueueNativeMedia({ target, filePath: source, kind: "image", caption: "x" }, deps());
    const doc = await enqueueNativeMedia({ target, filePath: source, kind: "document", caption: "x" }, deps());
    expect(image.warnings).toEqual([]);
    expect(doc.warnings).toEqual([]);
  });

  it("warns when a voice note is not audio/ogg and goes as an ordinary audio file (N4)", async () => {
    const mp3 = file("nota.mp3", "MP3");
    const ogg = file("nota.ogg", "OGG");
    const asMp3 = await enqueueNativeMedia({ target, filePath: mp3, kind: "audio", voiceNote: true }, deps());
    expect(asMp3.warnings.join(" ")).toContain("audio/mpeg");
    expect(asMp3.warnings.join(" ")).toContain("voice note");
    const asOgg = await enqueueNativeMedia({ target, filePath: ogg, kind: "audio", voiceNote: true }, deps());
    expect(asOgg.warnings).toEqual([]);
    // Not a voice note: nothing to warn about.
    const plain = await enqueueNativeMedia({ target, filePath: mp3, kind: "audio" }, deps());
    expect(plain.warnings).toEqual([]);
  });

  it("keeps the voice-note flag only for audio", async () => {
    const source = file("v.mp4", "VID");
    const result = await enqueueNativeMedia({ target, filePath: source, kind: "video", voiceNote: true }, deps());
    expect(result.media.voiceNote).toBeUndefined();
    const audio = await enqueueNativeMedia({ target, filePath: source, kind: "audio", voiceNote: true }, deps());
    expect(audio.media.voiceNote).toBe(true);
  });

  it("always sends a type/subtype mime: a malformed or missing one comes from the extension", async () => {
    const source = file("foto.jpg", "JPG");
    const cases: Array<[string | undefined, string]> = [
      ["jpeg", "image/jpeg"],
      ["image", "image/jpeg"],
      [undefined, "image/jpeg"],
      ["image/png", "image/png"],
      ["audio/ogg; codecs=opus", "audio/ogg"],
      ["IMAGE/WEBP", "image/webp"],
    ];
    for (const [given, expected] of cases) {
      const result = await enqueueNativeMedia(
        { target, filePath: source, kind: "image", filename: "foto.jpg", ...(given ? { mimeType: given } : {}) },
        deps(),
      );
      expect(result.media.mimeType).toBe(expected);
    }
    expect(normalizeOutboundMimeType("x", "arquivo.desconhecido")).toBe("application/octet-stream");
  });

  it("refuses a file bigger than the producer limit BEFORE copying it", async () => {
    const source = file("grande.png", "x".repeat(32));
    const staged: unknown[] = [];
    await expect(
      enqueueNativeMedia(
        { target, filePath: source, kind: "image" },
        {
          stage: (input) => {
            staged.push(input.maxBytes);
            return stageOutboundMedia({ ...input, root, maxBytes: 8 });
          },
          publish: async (job) => {
            published.push(job);
            return { status: "published" } as never;
          },
        },
      ),
    ).rejects.toMatchObject({ code: "invalid_media", retryable: false });
    // The limit the producer passes is the per-kind one, and nothing was published.
    expect(staged).toEqual([OUTBOUND_MEDIA_PRODUCER_LIMIT_BYTES.image]);
    expect(published).toHaveLength(0);
  });

  it("never stages or publishes a file from the state directory", async () => {
    const dir = join(getRaviStateDir(), "media-router-enqueue-guard");
    mkdirSync(dir, { recursive: true });
    try {
      const secret = join(dir, "device.db");
      writeFileSync(secret, "SECRET");
      let staged = false;
      await expect(
        enqueueNativeMedia(
          { target, filePath: secret, kind: "document" },
          {
            stage: (input) => {
              staged = true;
              return stageOutboundMedia({ ...input, root });
            },
            publish: async (job) => {
              published.push(job);
              return { status: "published" } as never;
            },
          },
        ),
      ).rejects.toMatchObject({ code: "invalid_media" });
      expect(staged).toBe(false);
      expect(published).toHaveLength(0);
      expect(existsSync(root)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  describe("a sticker", () => {
    function stickerFile(name = "wave.webp", bytes: Buffer = tinyWebp(120)): string {
      const path = join(work, name);
      writeFileSync(path, bytes);
      return path;
    }

    it("is queued as the WebP image it is: the mime type comes from the bytes, not from what the catalog stored", async () => {
      const source = stickerFile();
      await enqueueNativeMedia(
        { target, filePath: source, kind: "sticker", mimeType: "application/octet-stream" },
        deps(),
      );

      const content = published[0]!.request.content;
      if (content.type !== "media") throw new Error("not media");
      expect(content.media).toMatchObject({
        kind: "sticker",
        mimeType: "image/webp",
        filename: "wave.webp",
        size: 120,
      });
      // The staged copy is the sticker, byte for byte.
      expect(readFileSync(join(root, content.media.stagedRef)).equals(tinyWebp(120))).toBe(true);
    });

    it("drops the caption (and says so) and the voice-note flag: a sticker carries no text", async () => {
      const source = stickerFile();
      const result = await enqueueNativeMedia(
        { target, filePath: source, kind: "sticker", caption: "oi", voiceNote: true },
        deps(),
      );

      const content = published[0]!.request.content;
      if (content.type !== "media") throw new Error("not media");
      expect(content.media.caption).toBeUndefined();
      expect(content.media.voiceNote).toBeUndefined();
      expect(result.warnings.join(" ")).toContain("caption is ignored for sticker");
    });

    it("says nothing about a caption when there is none", async () => {
      const result = await enqueueNativeMedia({ target, filePath: stickerFile(), kind: "sticker" }, deps());
      expect(result.warnings).toEqual([]);
    });

    it("refuses a file that is not WebP BEFORE copying it, with the words the driver uses, even if it is named .webp", async () => {
      const png = stickerFile("wave.webp", Buffer.from("\x89PNG\r\n\x1a\n\0\0\0\rIHDR"));
      let staged = false;
      await expect(
        enqueueNativeMedia(
          { target, filePath: png, kind: "sticker" },
          {
            stage: (input) => {
              staged = true;
              return stageOutboundMedia({ ...input, root });
            },
            publish: async (job) => {
              published.push(job);
              return { status: "published" } as never;
            },
          },
        ),
      ).rejects.toMatchObject({
        code: "invalid_media",
        retryable: false,
        message: "the sticker must be a WebP image (convert it to WebP first)",
      });
      expect(staged).toBe(false);
      expect(published).toHaveLength(0);
      expect(existsSync(root)).toBe(false);
    });

    it("refuses a sticker over 1 MiB BEFORE copying it, with the words the driver uses", async () => {
      const big = stickerFile("big.webp", tinyWebp(OUTBOUND_MEDIA_PRODUCER_LIMIT_BYTES.sticker + 1));
      await expect(enqueueNativeMedia({ target, filePath: big, kind: "sticker" }, deps())).rejects.toMatchObject({
        code: "invalid_media",
        retryable: false,
        message: "the sticker is larger than 1048576 bytes",
      });
      expect(published).toHaveLength(0);
      expect(existsSync(root)).toBe(false);
    });

    it("accepts a sticker of exactly the limit", async () => {
      const edge = stickerFile("edge.webp", tinyWebp(OUTBOUND_MEDIA_PRODUCER_LIMIT_BYTES.sticker));
      await enqueueNativeMedia({ target, filePath: edge, kind: "sticker" }, deps());
      expect(published).toHaveLength(1);
    });

    it("never stages or publishes a sticker from the state directory, nor one reached through a link", async () => {
      const dir = join(getRaviStateDir(), "media-router-sticker-guard");
      mkdirSync(dir, { recursive: true });
      try {
        const inside = join(dir, "wave.webp");
        writeFileSync(inside, tinyWebp());
        const link = join(work, "innocent.webp");
        symlinkSync(inside, link);
        for (const path of [inside, link]) {
          await expect(enqueueNativeMedia({ target, filePath: path, kind: "sticker" }, deps())).rejects.toMatchObject({
            code: "invalid_media",
          });
        }
        expect(published).toHaveLength(0);
        expect(existsSync(root)).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  it("a missing file fails fast and publishes nothing", async () => {
    await expect(
      enqueueNativeMedia({ target, filePath: join(work, "nao-existe.png"), kind: "image" }, deps()),
    ).rejects.toMatchObject({ code: "invalid_media" });
    expect(published).toHaveLength(0);
  });
});

describe("describeNativeMediaPublish (N3)", () => {
  it("never says queued for a publish that did not happen or was suppressed", () => {
    expect(describeNativeMediaPublish({ ok: true, disposition: "published" } as never)).toBe("queued");
    expect(describeNativeMediaPublish({ ok: true, disposition: "suppressed" } as never)).toBe("suppressed");
    expect(describeNativeMediaPublish({ ok: false, error: new Error("queue down") } as never)).toBe("pending");
  });
});

describe("a named pipe never parks the staged media resolver", () => {
  it("refuses a FIFO as the staging root without blocking (real mkfifo, child process with a hard timeout)", () => {
    const dir = mkdtempSync(join(tmpdir(), "ravi-staging-fifo-"));
    try {
      const pipe = join(dir, "root");
      makeFifo(pipe);
      const result = probeInChild(
        `import { resolveStagedOutboundMedia } from "./src/channels/outbound-media-staging.ts";
try { resolveStagedOutboundMedia({ stagedRef: "a".repeat(64) + "-" + "b".repeat(32), sha256: "a".repeat(64), size: 1, root: process.env.PIPE! }); console.log("resolved"); }
catch (e) { console.log((e as { code?: string }).code ?? "error"); }`,
        { PIPE: pipe },
      );
      expect(result.blocked).toBe(false);
      expect(result.stdout).toBe("invalid_media");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
});
