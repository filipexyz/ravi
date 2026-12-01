import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MessageTarget } from "../runtime/message-types.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import type {
  NativeChatActionDelivery,
  NativeMediaDelivery,
  NativeMediaDeliveryRequest,
  NativeTextDelivery,
} from "./native/types.js";
import {
  type ChannelOutboundConsumerOptions,
  type ChannelOutboundJobDisposition,
  type PersistDeliveredMessageDependencies,
  persistDeliveredMedia,
  processChannelOutboundJobAndCleanUp as processChannelOutboundJobWithNats,
} from "./outbound-consumer.js";
import { stageOutboundMedia } from "./outbound-media-staging.js";
import { getChannelOutboundReceipt } from "./outbound-receipts.js";
import { type ChannelOutboundJob, buildChannelMediaOutboundJob } from "./outbound-stream.js";
import type { ChannelMediaDescriptor } from "./outbound-media-staging.js";

const TARGET: MessageTarget = { channel: "whatsapp", accountId: "main", chatId: "5511900000001@s.whatsapp.net" };

let work: string;
let root: string;

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "outbound-media-consumer-"));
  root = join(work, "outbound-media");
});

afterEach(() => {
  rmSync(work, { recursive: true, force: true });
});

function run(job: ChannelOutboundJob, options: Partial<ChannelOutboundConsumerOptions>) {
  return processChannelOutboundJobWithNats(job, {
    deliveries: [],
    flushNats: async () => {},
    recordDeliveryTrace: () => null,
    knowledgeGuard: () => null,
    outboundMediaRoot: root,
    ...options,
  });
}

function stage(bytes: string | Buffer = "the bytes of the file", name = "relatorio.pdf") {
  const path = join(work, name);
  writeFileSync(path, bytes);
  return stageOutboundMedia({ sourcePath: path, filename: name, root });
}

function descriptorOf(job: ChannelOutboundJob): ChannelMediaDescriptor {
  const content = job.request.content;
  if (content.type !== "media") throw new Error("not a media job");
  return content.media;
}

/** The same job with another staged reference, size or checksum. */
function withMedia(job: ChannelOutboundJob, patch: Partial<ChannelMediaDescriptor>): ChannelOutboundJob {
  return {
    ...job,
    request: { ...job.request, content: { type: "media", media: { ...descriptorOf(job), ...patch } } },
  };
}

function mediaJob(
  staged = stage(),
  extra: Partial<Parameters<typeof buildChannelMediaOutboundJob>[0]["media"]> = {},
  requestId = "media-req-1",
): ChannelOutboundJob {
  return buildChannelMediaOutboundJob({
    sessionName: "s1",
    target: TARGET,
    requestId,
    media: {
      kind: "document",
      stagedRef: staged.stagedRef,
      sha256: staged.sha256,
      size: staged.size,
      filename: staged.filename,
      mimeType: "application/pdf",
      ...extra,
    },
  });
}

/** An adapter that records the request and reads the file at call time, as a real sender would. */
function adapter(overrides: Partial<NativeMediaDelivery> = {}) {
  const seen: Array<{ request: NativeMediaDeliveryRequest; bytes: string }> = [];
  const delivery: NativeMediaDelivery = {
    channelId: "whatsapp",
    supports: (target) => target.channel === "whatsapp",
    deliverMedia: mock(async (request: NativeMediaDeliveryRequest) => {
      seen.push({ request, bytes: readFileSync(request.filePath, "utf8") });
      return { provider: "whatsapp", platformMessageId: "WAMID-1", providerTimestamp: 1_700_000_000 };
    }),
    ...overrides,
  };
  return { delivery, seen };
}

describe("channel outbound consumer: media", () => {
  it("delivers the staged file through the matching adapter with every field of the request", async () => {
    const staged = stage("PDF-BYTES");
    const job = mediaJob(staged, { caption: "segue o relatório", voiceNote: false });
    const { delivery, seen } = adapter();

    const result = await run(job, { mediaDeliveries: [delivery], persistDelivery: false, emitEvent: async () => {} });

    expect(result).toMatchObject({ disposition: "ack", status: "delivered", retryable: false });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.bytes).toBe("PDF-BYTES");
    expect(seen[0]!.request).toMatchObject({
      sessionName: "s1",
      idempotencyKey: job.request.idempotencyKey,
      target: TARGET,
      type: "document",
      filename: "relatorio.pdf",
      mimeType: "application/pdf",
      caption: "segue o relatório",
    });
    // The adapter gets the real path (the temp dir is a link on macOS).
    expect(seen[0]!.request.filePath.startsWith(realpathSync(root))).toBe(true);
    expect(seen[0]!.request.voiceNote).toBeUndefined();
  });

  it("passes the voice note flag and leaves optional fields out when the job has none", async () => {
    const staged = stage("OGG", "voz.ogg");
    const { delivery, seen } = adapter();
    await run(mediaJob(staged, { kind: "audio", voiceNote: true, mimeType: undefined, caption: undefined }), {
      mediaDeliveries: [delivery],
      persistDelivery: false,
      emitEvent: async () => {},
    });
    expect(seen[0]!.request).toMatchObject({ type: "audio", voiceNote: true });
    expect("mimeType" in seen[0]!.request).toBe(false);
    expect("caption" in seen[0]!.request).toBe(false);
  });

  it("removes the staged file after the terminal acknowledgement", async () => {
    const staged = stage();
    const { delivery } = adapter();
    await run(mediaJob(staged), { mediaDeliveries: [delivery], persistDelivery: false, emitEvent: async () => {} });
    expect(existsSync(join(root, staged.stagedRef))).toBe(false);
  });

  it("does not call the adapter for a file that changed, vanished, is a link or is named outside the area", async () => {
    const outside = join(work, "outside.bin");
    writeFileSync(outside, "outside bytes");

    const changed = stage("original");
    writeFileSync(join(root, changed.stagedRef), "tampered!");

    const gone = stage("gone");
    rmSync(join(root, gone.stagedRef));

    const real = stage("real");
    const traversal = withMedia(mediaJob(real), { stagedRef: "../outside.bin" });
    const slash = withMedia(mediaJob(real), { stagedRef: `${real.stagedRef}/x` });

    const linkRef = `${"c".repeat(64)}-${"d".repeat(32)}`;
    symlinkSync(outside, join(root, linkRef));
    const linked = withMedia(mediaJob(real), { stagedRef: linkRef, sha256: "c".repeat(64), size: 13 });

    const cases: Array<[string, ChannelOutboundJob]> = [
      ["changed bytes", mediaJob(changed)],
      ["vanished file", mediaJob(gone)],
      ["traversal in the reference", traversal],
      ["slash in the reference", slash],
      ["symlink out of the area", linked],
    ];
    for (const [label, job] of cases) {
      const { delivery } = adapter();
      const result = await run(job, { mediaDeliveries: [delivery], persistDelivery: false, emitEvent: async () => {} });
      expect(delivery.deliverMedia, label).not.toHaveBeenCalled();
      expect(result, label).toMatchObject({ disposition: "ack", status: "failed", retryable: false, phase: "send" });
    }
    // The file outside the area is untouched by any of this.
    expect(readFileSync(outside, "utf8")).toBe("outside bytes");
  });

  it("naks a retryable adapter failure, keeps the file and keeps the same idempotency key on the retry", async () => {
    const staged = stage();
    const job = mediaJob(staged);
    let attempts = 0;
    const keys: string[] = [];
    const delivery: NativeMediaDelivery = {
      channelId: "whatsapp",
      supports: () => true,
      deliverMedia: mock(async (request: NativeMediaDeliveryRequest) => {
        keys.push(request.idempotencyKey);
        attempts += 1;
        if (attempts === 1)
          throw Object.assign(new Error("send_limited: wait"), { code: "send_limited", retryable: true });
        return { provider: "whatsapp", platformMessageId: "WAMID-2" };
      }),
    };
    const options = { mediaDeliveries: [delivery], persistDelivery: false, emitEvent: async () => {} };

    const first = await run(job, options);
    expect(first).toMatchObject({ disposition: "nak", status: "failed", retryable: true });
    expect(existsSync(join(root, staged.stagedRef))).toBe(true);

    const second = await run(job, options);
    expect(second).toMatchObject({ disposition: "ack", status: "delivered" });
    expect(keys).toEqual([job.request.idempotencyKey, job.request.idempotencyKey]);
    expect(existsSync(join(root, staged.stagedRef))).toBe(false);
  });

  it("acks a permanent adapter failure and removes the file", async () => {
    const staged = stage();
    const delivery: NativeMediaDelivery = {
      channelId: "whatsapp",
      supports: () => true,
      deliverMedia: mock(async () => {
        throw Object.assign(new Error("invalid_media: too large"), { code: "invalid_media", retryable: false });
      }),
    };
    const result = await run(mediaJob(staged), {
      mediaDeliveries: [delivery],
      persistDelivery: false,
      emitEvent: async () => {},
    });
    expect(result).toMatchObject({ disposition: "ack", status: "failed", retryable: false });
    expect(existsSync(join(root, staged.stagedRef))).toBe(false);
  });

  it("naks and keeps the file when no adapter announces media delivery for the target", async () => {
    const staged = stage();
    const result = await run(mediaJob(staged), {
      mediaDeliveries: [],
      persistDelivery: false,
      emitEvent: async () => {},
    });
    expect(result.disposition).toBe("nak");
    expect(existsSync(join(root, staged.stagedRef))).toBe(true);
  });

  it("does not send a media job through a text adapter", async () => {
    const deliverText = mock(async () => ({ provider: "whatsapp" }));
    const result = await run(mediaJob(), {
      deliveries: [{ channelId: "whatsapp", supports: () => true, deliverText }],
      persistDelivery: false,
      emitEvent: async () => {},
    });
    expect(deliverText).not.toHaveBeenCalled();
    expect(result.disposition).toBe("nak");
  });

  it("passes the caption through the egress guard like a text and never rewrites the file", async () => {
    const staged = stage("PDF-BYTES");
    const { delivery, seen } = adapter();
    await run(mediaJob(staged, { caption: "tel 11 99999-0000" }), {
      mediaDeliveries: [delivery],
      persistDelivery: false,
      emitEvent: async () => {},
      knowledgeGuard: () => ({ id: "guard" }) as never,
      guardKnowledgeText: (text) => text.replace(/\d/g, "#"),
    });
    expect(seen[0]!.request.caption).toBe("tel ## #####-####");
    expect(seen[0]!.bytes).toBe("PDF-BYTES");
  });

  it("emits no path, no staged name and no whole checksum in the delivery telemetry", async () => {
    const staged = stage();
    const emitted: unknown[] = [];
    const { delivery } = adapter();
    await run(mediaJob(staged), {
      mediaDeliveries: [delivery],
      persistDelivery: false,
      emitEvent: (async (topic: string, payload: unknown) => {
        emitted.push({ topic, payload });
      }) as never,
    });
    const text = JSON.stringify(emitted);
    expect(text).toContain("relatorio.pdf");
    expect(text).not.toContain(root);
    expect(text).not.toContain(staged.stagedRef);
    expect(text).not.toContain(staged.sha256);
  });

  it("two attempts at an unfinished job after a crash do not send twice (the receipt ledger)", async () => {
    // Ledger path: the second delivery of the same job finds the complete receipt, sends nothing and acks.
    const state = await createIsolatedRaviState("ravi-outbound-media-");
    try {
      const staged = stage();
      const job = mediaJob(staged);
      const { delivery } = adapter();
      const options = {
        mediaDeliveries: [delivery],
        emitEvent: async () => {},
        persistDeliveredMedia: () => ({ canonicalMessageId: "canon-1" }),
      };

      const first = await run(job, options);
      expect(first).toMatchObject({ disposition: "ack", status: "delivered" });
      expect(getChannelOutboundReceipt(job.request.idempotencyKey)?.state).toBe("complete");

      const second = await run(job, options);
      expect(second).toMatchObject({ disposition: "ack", status: "delivered" });
      expect(delivery.deliverMedia).toHaveBeenCalledTimes(1);
    } finally {
      await cleanupIsolatedRaviState(state);
    }
  });
});

describe("persistDeliveredMedia", () => {
  it("stores the caption as the text and a descriptor with no path, no staged name and no checksum", () => {
    const staged = stage("x");
    const job = mediaJob(staged, { caption: "legenda" });
    const upserts: Array<Record<string, unknown>> = [];
    const dependencies: PersistDeliveredMessageDependencies = {
      resolveContext: () => ({ agentId: "agent-1", canonicalChatId: "chat-1", originSessionKey: "key-1" }),
      getChatMessage: () => null,
      saveMessageMeta: (() => {}) as never,
      upsertChatMessage: ((input: Record<string, unknown>) => {
        upserts.push(input);
        return { canonicalMessageId: "canon-9", providerMessageId: "WAMID-9" };
      }) as never,
    };

    const persisted = persistDeliveredMedia(job, { provider: "whatsapp", platformMessageId: "WAMID-9" }, dependencies);

    expect(persisted).toMatchObject({ canonicalMessageId: "canon-9", platformMessageId: "WAMID-9" });
    expect(upserts).toHaveLength(1);
    expect(upserts[0]!.messageType).toBe("media");
    expect(upserts[0]!.content).toEqual({
      type: "media",
      text: "legenda",
      media: { kind: "document", filename: "relatorio.pdf", mimeType: "application/pdf", size: staged.size },
    });
    const stored = JSON.stringify(upserts);
    expect(stored).not.toContain(staged.stagedRef);
    expect(stored).not.toContain(staged.sha256);
    expect(stored).not.toContain(root);
  });

  it("refuses to persist a job that is not media", () => {
    const text = { ...mediaJob(), request: { ...mediaJob().request, content: { type: "text" as const, text: "x" } } };
    expect(() => persistDeliveredMedia(text, { provider: "whatsapp" })).toThrow();
  });
});

describe("outbound media area permissions", () => {
  it("the area and its files keep the private modes through a delivery", async () => {
    chmodSync(work, 0o755);
    const staged = stage();
    expect(statSync(root).mode & 0o777).toBe(0o700);
    expect(statSync(join(root, staged.stagedRef)).mode & 0o777).toBe(0o600);
    expect(readdirSync(root)).toEqual([staged.stagedRef]);
  });
});

describe("the adapter's verdict on retrying, for every content type", () => {
  const typed = (retryable: boolean | undefined, message = "adapter failure") =>
    Object.assign(new Error(message), retryable === undefined ? {} : { code: "typed", retryable });
  const textJob = (): ChannelOutboundJob => ({
    jobId: "text-1",
    status: "queued",
    attemptCount: 0,
    createdAt: 1,
    updatedAt: 1,
    request: {
      requestId: "text-1",
      channelId: "whatsapp",
      accountId: "main",
      targetChatId: TARGET.chatId,
      origin: { sessionName: "s1", emitId: "e1" },
      content: { type: "text", text: "oi" },
      idempotencyKey: "text-1:whatsapp:main:chat",
      target: TARGET,
    },
  });
  const actionJob = (): ChannelOutboundJob => ({
    ...textJob(),
    jobId: "action-1",
    request: {
      ...textJob().request,
      requestId: "action-1",
      idempotencyKey: "action-1:key",
      content: { type: "chat_action", actionId: "message.react", providerMessageId: "WAMID", emoji: "👍" },
    },
  });
  const common = { persistDelivery: false, emitEvent: async () => {} };

  it("text: a failure the adapter declares final is acknowledged as failed, not redelivered", async () => {
    const deliverText = mock(async () => {
      throw typed(false);
    });
    const delivery: NativeTextDelivery = { channelId: "whatsapp", supports: () => true, deliverText };
    const result = await run(textJob(), { ...common, deliveries: [delivery] });
    expect(result).toMatchObject({ disposition: "ack", status: "failed", retryable: false, phase: "send" });
    expect(deliverText).toHaveBeenCalledTimes(1);
  });

  it("text: a retryable typed error and an error with no type are retried, as before", async () => {
    for (const error of [typed(true), typed(undefined), new Error("plain")]) {
      const delivery: NativeTextDelivery = {
        channelId: "whatsapp",
        supports: () => true,
        deliverText: mock(async () => {
          throw error;
        }),
      };
      const result = await run(textJob(), { ...common, deliveries: [delivery] });
      expect(result).toMatchObject({ disposition: "nak", status: "failed", retryable: true });
    }
  });

  it("chat action: the same verdict applies", async () => {
    const final: NativeChatActionDelivery = {
      channelId: "whatsapp",
      supports: () => true,
      executeChatAction: mock(async () => {
        throw typed(false);
      }),
    };
    const transient: NativeChatActionDelivery = {
      channelId: "whatsapp",
      supports: () => true,
      executeChatAction: mock(async () => {
        throw typed(true);
      }),
    };
    expect(await run(actionJob(), { ...common, deliveries: [], actionDeliveries: [final] })).toMatchObject({
      disposition: "ack",
      retryable: false,
    });
    expect(await run(actionJob(), { ...common, deliveries: [], actionDeliveries: [transient] })).toMatchObject({
      disposition: "nak",
      retryable: true,
    });
  });

  it("media: invalid_media is final, send_limited and a transport error are retried, an untyped error is retried", async () => {
    const outcomes: Array<[unknown, ChannelOutboundJobDisposition]> = [
      [typed(false, "invalid_media: not a file"), "ack"],
      [typed(true, "send_limited: wait"), "nak"],
      [typed(true, "transport_unavailable"), "nak"],
      [new Error("boom"), "nak"],
    ];
    for (const [error, disposition] of outcomes) {
      const delivery: NativeMediaDelivery = {
        channelId: "whatsapp",
        supports: () => true,
        deliverMedia: mock(async () => {
          throw error;
        }),
      };
      const result = await run(mediaJob(stage()), { ...common, mediaDeliveries: [delivery] });
      expect(result.disposition).toBe(disposition);
    }
  });

  it("the failure of a final job is reported as failed and not retryable in the delivery telemetry", async () => {
    const emitted: Array<{ topic: string; payload: Record<string, unknown> }> = [];
    const delivery: NativeTextDelivery = {
      channelId: "whatsapp",
      supports: () => true,
      deliverText: mock(async () => {
        throw typed(false);
      }),
    };
    await run(textJob(), {
      deliveries: [delivery],
      persistDelivery: false,
      emitEvent: (async (topic: string, payload: Record<string, unknown>) => {
        emitted.push({ topic, payload });
      }) as never,
    });
    expect(emitted.some((entry) => entry.payload.status === "failed" && entry.payload.retryable === false)).toBe(true);
  });
});
