/**
 * The media of a native message reaches the agent the way the media of an Omni message does: the same neutral block
 * (`processInboundMedia`, `formatInboundContent`, `inboundMediaMetadata`) runs over the same bytes, and the only thing
 * that differs is who supplies the bytes. The reference side below is exactly what the Omni path hands the block: a
 * buffer. The native side supplies it through the loader and the transport.
 */
import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const transcribeAudioMock = mock(async (..._args: unknown[]) => ({ text: "" }));
mock.module("../../transcribe/openai.js", () => ({
  transcribeAudio: transcribeAudioMock,
}));

const { createInboundMediaLoader, ensureWhatsappMediaDir, whatsappMediaDir } = await import(
  "./inbound-media-loader.js"
);
const { formatInboundContent, inboundMediaMetadata, processInboundMedia } = await import(
  "./semantics/inbound-media.js"
);
import type { DownloadMediaArgs } from "./transport/port.js";

let root: string;
let agentCwd: string;
let mediaDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ravi-media-parity-"));
  agentCwd = join(root, "agent");
  mediaDir = whatsappMediaDir(root, "main");
  ensureWhatsappMediaDir(mediaDir);
  transcribeAudioMock.mockReset();
  transcribeAudioMock.mockImplementation(async () => ({ text: "" }));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** The attachment path carries a millisecond timestamp; everything else must be identical. */
const normalizePath = (value: string | undefined): string | undefined => value?.replace(/\/\d+-/, "/<ts>-");

function loaderFor(bytes: Buffer, mimeType: string) {
  return createInboundMediaLoader({
    instance: "main",
    mediaDir,
    transport: {
      downloadMedia: async (args: DownloadMediaArgs) => {
        await writeFile(args.destPath, bytes);
        return { path: args.destPath, bytes: bytes.length, mimeType };
      },
    },
  });
}

const KINDS = [
  { type: "image", mimeType: "image/jpeg", text: "foto da obra", bytes: Buffer.from("fake jpeg") },
  { type: "video", mimeType: "video/mp4", text: undefined, bytes: Buffer.from("fake mp4") },
  { type: "document", mimeType: "application/pdf", text: "contrato", bytes: Buffer.from("%PDF fake") },
  { type: "sticker", mimeType: "image/webp", text: undefined, bytes: Buffer.from("fake webp") },
  { type: "audio", mimeType: "audio/ogg; codecs=opus", text: undefined, bytes: Buffer.from("fake ogg") },
] as const;

describe("native media parity with the Omni path", () => {
  for (const kind of KINDS) {
    it(`gives an agent the same ${kind.type} prompt text, metadata and saved file`, async () => {
      transcribeAudioMock.mockImplementation(async () => ({ text: "mensagem de voz transcrita" }));
      const content = { type: kind.type, mimeType: kind.mimeType, text: kind.text, mediaUrl: "ref-1" };
      const externalId = "3EB0A1B2C3D4";

      // Reference: the Omni path supplies the bytes directly.
      const reference = await processInboundMedia({
        content,
        externalId,
        agentCwd: join(agentCwd, "reference"),
        loadBuffer: async () => kind.bytes,
      });
      // Native: the loader gets the same bytes through the transport.
      const load = loaderFor(kind.bytes, kind.mimeType);
      const native = await processInboundMedia({
        content,
        externalId,
        agentCwd: join(agentCwd, "native"),
        loadBuffer: (request) => load({ ...request, externalId, mediaUrl: content.mediaUrl }),
      });

      expect(native).not.toBeNull();
      expect(native?.transcript).toBe(reference?.transcript);
      expect(normalizePath(native?.localPath)?.replace("/native/", "/<agent>/")).toBe(
        normalizePath(reference?.localPath)?.replace("/reference/", "/<agent>/"),
      );
      expect(readFileSync(native?.localPath as string).equals(kind.bytes)).toBe(true);
      // The prompt text, with the agent directory and the attachment timestamp taken out, is identical.
      const promptOf = (result: typeof native): string =>
        formatInboundContent(content, result)
          .replace(/\/[^\s\]]*\/(native|reference)\//g, "/<agent>/")
          .replace(/\/\d+-/g, "/<ts>-");
      expect(promptOf(native)).toBe(promptOf(reference));
      const nativeMeta = inboundMediaMetadata(content, native);
      const referenceMeta = inboundMediaMetadata(content, reference);
      expect({
        ...nativeMeta,
        mediaPath: normalizePath(nativeMeta.mediaPath)?.replace("/native/", "/<agent>/"),
      }).toEqual({
        ...referenceMeta,
        mediaPath: normalizePath(referenceMeta.mediaPath)?.replace("/reference/", "/<agent>/"),
      });
      // The transcription is asked for audio only, with the declared type, in both paths.
      expect(transcribeAudioMock.mock.calls.length).toBe(kind.type === "audio" ? 2 : 0);
    });
  }

  it("keeps the voice-note prompt: transcript first, then the saved file", async () => {
    transcribeAudioMock.mockImplementation(async () => ({ text: "oi, tudo bem?" }));
    const content = { type: "audio", mimeType: "audio/ogg; codecs=opus", mediaUrl: "ref-2" };
    const load = loaderFor(Buffer.from("ogg"), "audio/ogg; codecs=opus");
    const result = await processInboundMedia({
      content,
      externalId: "VN1",
      agentCwd,
      loadBuffer: (request) => load({ ...request, externalId: "VN1", mediaUrl: "ref-2" }),
    });
    expect(formatInboundContent(content, result)).toBe(
      `[Audio]\nTranscript:\noi, tudo bem?\nfile: ${result?.localPath}`,
    );
  });

  it("falls back to the file without a transcript when transcription fails, exactly like the Omni path", async () => {
    transcribeAudioMock.mockImplementation(async () => {
      throw new Error("transcription is down");
    });
    const content = { type: "audio", mimeType: "audio/ogg", mediaUrl: "ref-3" };
    const load = loaderFor(Buffer.from("ogg"), "audio/ogg");
    const result = await processInboundMedia({
      content,
      externalId: "VN2",
      agentCwd,
      loadBuffer: (request) => load({ ...request, externalId: "VN2", mediaUrl: "ref-3" }),
    });
    expect(result?.transcript).toBeUndefined();
    expect(formatInboundContent(content, result)).toBe(`[Audio]\nfile: ${result?.localPath}`);
  });

  it("asks the loader for the audio size cap of the Omni path, and nothing special for the other kinds", async () => {
    const seen: Array<number | undefined> = [];
    const content = (type: string) => ({ type, mimeType: "x/y", mediaUrl: "ref" });
    for (const type of ["audio", "image"]) {
      await processInboundMedia({
        content: content(type),
        externalId: `E-${type}`,
        agentCwd,
        loadBuffer: async (request) => {
          seen.push(request.maxBytes);
          return null;
        },
      });
    }
    expect(seen[0]).toBe(20 * 1024 * 1024);
    expect(seen[1]).toBeUndefined();
  });

  it("dispatches a media message whose file could not be loaded as the bare kind, with nothing saved", async () => {
    const content = { type: "image", mimeType: "image/jpeg", text: "foto", mediaUrl: "ref-4" };
    const load = createInboundMediaLoader({
      instance: "main",
      mediaDir,
      transport: {
        downloadMedia: async (args: DownloadMediaArgs) => {
          await writeFile(args.destPath, Buffer.alloc(21));
          return { path: args.destPath, bytes: 21, mimeType: "image/jpeg" };
        },
      },
    });
    const result = await processInboundMedia({
      content,
      externalId: "BIG",
      agentCwd,
      // A cap of 20 bytes stands for "over the cap": the loader answers null.
      loadBuffer: (request) => load({ ...request, maxBytes: 20, externalId: "BIG", mediaUrl: "ref-4" }),
    });
    expect(result).toBeNull();
    expect(formatInboundContent(content, result)).toBe("[Image]\nfoto");
    expect(readdirSync(mediaDir)).toEqual([]);
  });
});
