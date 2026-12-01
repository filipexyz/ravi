import { afterAll, afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Copies: the namespace is mutated in place by mock.module.
const actualMediaModule = { ...(await import("../../../utils/media.js")) };
const actualTranscribeModule = { ...(await import("../../../transcribe/openai.js")) };

const saveMock = mock(async (..._args: unknown[]) => "/agent/attachments/saved.bin" as string);
const transcribeMock = mock(async (..._args: unknown[]) => ({ text: "transcript" }));

mock.module("../../../utils/media.js", () => ({
  ...actualMediaModule,
  MAX_AUDIO_BYTES: 1234,
  saveToAgentAttachments: saveMock,
}));
mock.module("../../../transcribe/openai.js", () => ({ ...actualTranscribeModule, transcribeAudio: transcribeMock }));

const {
  findAttachmentByMessageId,
  formatInboundContent,
  inboundMediaMetadata,
  isInboundAudio,
  processInboundMedia,
  recoverQuotedMedia,
} = await import("./inbound-media.js");

afterAll(() => {
  mock.module("../../../utils/media.js", () => actualMediaModule);
  mock.module("../../../transcribe/openai.js", () => actualTranscribeModule);
});

const buffer = Buffer.from("bytes");

beforeEach(() => {
  saveMock.mockReset();
  transcribeMock.mockReset();
  saveMock.mockImplementation(async () => "/agent/attachments/saved.bin");
  transcribeMock.mockImplementation(async () => ({ text: "transcript" }));
});

describe("processInboundMedia", () => {
  const base = { externalId: "m-1", agentCwd: "/agent" };

  it("does not ask the transport for bytes when there is no media to read", async () => {
    const loadBuffer = mock(async () => buffer);
    expect(await processInboundMedia({ ...base, content: { type: "image" }, loadBuffer })).toBeNull();
    expect(await processInboundMedia({ ...base, content: { type: "text", mediaUrl: "/x" }, loadBuffer })).toBeNull();
    expect(await processInboundMedia({ ...base, content: { mediaUrl: "/x" }, loadBuffer })).toBeNull();
    expect(loadBuffer).not.toHaveBeenCalled();
  });

  it("caps audio and leaves other media uncapped, with a default mime type", async () => {
    const loadBuffer = mock(async (_request: unknown) => null as Buffer | null);
    await processInboundMedia({
      ...base,
      content: { type: "voice", mediaUrl: "/a", mimeType: "audio/ogg" },
      loadBuffer,
    });
    await processInboundMedia({ ...base, content: { type: "audio", mediaUrl: "/a" }, loadBuffer });
    await processInboundMedia({ ...base, content: { type: "image", mediaUrl: "/i" }, loadBuffer });
    expect(loadBuffer.mock.calls.map((call) => call[0])).toEqual([
      { maxBytes: 1234, mimeType: "audio/ogg" },
      { maxBytes: 1234, mimeType: "application/octet-stream" },
      { maxBytes: undefined, mimeType: "application/octet-stream" },
    ]);
  });

  it("returns null when the transport has no bytes", async () => {
    expect(
      await processInboundMedia({ ...base, content: { type: "image", mediaUrl: "/i" }, loadBuffer: async () => null }),
    ).toBeNull();
    expect(saveMock).not.toHaveBeenCalled();
  });

  it("saves audio under the message id and returns the transcript with the file", async () => {
    const result = await processInboundMedia({
      ...base,
      content: { type: "voice", mediaUrl: "/a", mimeType: "audio/ogg" },
      loadBuffer: async () => buffer,
    });
    expect(result).toEqual({ transcript: "transcript", localPath: "/agent/attachments/saved.bin" });
    expect(saveMock.mock.calls[0]).toEqual([buffer, "/agent", "m-1", "audio/ogg"]);
    expect(transcribeMock.mock.calls[0]).toEqual([buffer, "audio/ogg"]);
  });

  it("still transcribes audio when the file cannot be saved", async () => {
    saveMock.mockImplementation(async () => {
      throw new Error("disk full");
    });
    const result = await processInboundMedia({
      ...base,
      content: { type: "audio", mediaUrl: "/a" },
      loadBuffer: async () => buffer,
    });
    expect(result).toEqual({ transcript: "transcript", localPath: undefined });
  });

  it("keeps the saved file when the transcription fails, and drops audio with neither", async () => {
    transcribeMock.mockImplementation(async () => {
      throw new Error("down");
    });
    const content = { type: "audio", mediaUrl: "/a" };
    expect(await processInboundMedia({ ...base, content, loadBuffer: async () => buffer })).toEqual({
      localPath: "/agent/attachments/saved.bin",
    });
    saveMock.mockImplementation(async () => {
      throw new Error("disk full");
    });
    expect(await processInboundMedia({ ...base, content, loadBuffer: async () => buffer })).toBeNull();
  });

  it("saves images and documents without transcribing, and drops them when the save fails", async () => {
    const content = { type: "document", mediaUrl: "/d", mimeType: "application/pdf" };
    expect(await processInboundMedia({ ...base, content, loadBuffer: async () => buffer })).toEqual({
      localPath: "/agent/attachments/saved.bin",
    });
    expect(transcribeMock).not.toHaveBeenCalled();
    saveMock.mockImplementation(async () => {
      throw new Error("disk full");
    });
    expect(await processInboundMedia({ ...base, content, loadBuffer: async () => buffer })).toBeNull();
  });
});

describe("inboundMediaMetadata", () => {
  it("stores the media type only when a transcript or a file was recovered", () => {
    expect(inboundMediaMetadata({ type: "voice" }, { transcript: "t" })).toEqual({
      transcription: "t",
      mediaPath: undefined,
      mediaType: "voice",
    });
    expect(inboundMediaMetadata({ type: "image" }, { localPath: "/f" })).toEqual({
      transcription: undefined,
      mediaPath: "/f",
      mediaType: "image",
    });
    expect(inboundMediaMetadata({ type: "image" }, null).mediaType).toBeUndefined();
    expect(inboundMediaMetadata({ type: "image" }, {}).mediaType).toBeUndefined();
  });
});

describe("formatInboundContent", () => {
  it("formats text, edits and every media shape", () => {
    expect(formatInboundContent({ type: "text", text: "oi" })).toBe("oi");
    expect(formatInboundContent({})).toBe("[message]");
    expect(formatInboundContent({ type: "edit", text: "novo" })).toBe("[Message edited]\nnovo");
    expect(formatInboundContent({ type: "edit" })).toBe("[Message edited]\n[message]");
    expect(formatInboundContent({ type: "voice" }, { transcript: "t", localPath: "/f" })).toBe(
      "[Audio]\nTranscript:\nt\nfile: /f",
    );
    expect(formatInboundContent({ type: "audio" }, { transcript: "t" })).toBe("[Audio]\nTranscript:\nt");
    expect(formatInboundContent({ type: "audio" }, { localPath: "/f" })).toBe("[Audio]\nfile: /f");
    expect(formatInboundContent({ type: "audio" })).toBe("[Audio]");
    expect(formatInboundContent({ type: "image", text: "legenda" }, { localPath: "/f" })).toBe("[Image: /f]\nlegenda");
    expect(formatInboundContent({ type: "sticker" })).toBe("[Sticker]");
  });

  it("treats voice and audio as audio and nothing else", () => {
    expect(isInboundAudio("voice")).toBe(true);
    expect(isInboundAudio("audio")).toBe(true);
    expect(isInboundAudio("video")).toBe(false);
    expect(isInboundAudio(undefined)).toBe(false);
  });
});

describe("attachments of quoted media", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ravi-inbound-media-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("finds a saved attachment by message id, with the id sanitized", async () => {
    mkdirSync(join(dir, "attachments"));
    writeFileSync(join(dir, "attachments", "1790-m_1_.pdf"), "x");
    expect(await findAttachmentByMessageId(dir, "m:1!")).toBe(`${dir}/attachments/1790-m_1_.pdf`);
    expect(await findAttachmentByMessageId(dir, "other")).toBeUndefined();
  });

  it("returns undefined when the attachments folder does not exist", async () => {
    expect(await findAttachmentByMessageId(dir, "m-1")).toBeUndefined();
  });

  it("recovers the stored transcript, type and file of a quoted audio", async () => {
    const replyContext = { quotedId: "q", quotedText: "[audio]" } as {
      quotedId: string;
      quotedText?: string;
      quotedMediaType?: string;
    };
    const path = await recoverQuotedMedia({
      replyContext,
      replyMeta: { mediaType: "audio", transcription: "  falou isto  ", mediaPath: "/f.ogg" },
      agentCwd: dir,
    });
    expect(path).toBe("/f.ogg");
    expect(replyContext).toEqual({
      quotedId: "q",
      quotedText: "[Audio]\nTranscript:\nfalou isto",
      quotedMediaType: "audio",
    });
  });

  it("appends the transcript to the quoted text of other media and keeps the quoted media type", async () => {
    const replyContext = { quotedId: "q", quotedText: "[image] foto", quotedMediaType: "image" } as {
      quotedId: string;
      quotedText?: string;
      quotedMediaType?: string;
    };
    await recoverQuotedMedia({
      replyContext,
      replyMeta: { mediaType: "video", transcription: "lido" },
      agentCwd: dir,
    });
    expect(replyContext.quotedMediaType).toBe("image");
    expect(replyContext.quotedText).toBe("[image] foto\nTranscript:\nlido");
  });

  it("falls back to the attachments folder, and to nothing when nothing was quoted", async () => {
    mkdirSync(join(dir, "attachments"));
    writeFileSync(join(dir, "attachments", "1790-q.pdf"), "x");
    const quoted = { quotedId: "q", quotedMediaType: "document" };
    expect(await recoverQuotedMedia({ replyContext: quoted, replyMeta: null, agentCwd: dir })).toBe(
      `${dir}/attachments/1790-q.pdf`,
    );
    expect(
      await recoverQuotedMedia({ replyContext: { quotedText: "x" }, replyMeta: null, agentCwd: dir }),
    ).toBeUndefined();
    expect(
      await recoverQuotedMedia({ replyContext: { quotedId: "q" }, replyMeta: null, agentCwd: dir }),
    ).toBeUndefined();
  });
});
