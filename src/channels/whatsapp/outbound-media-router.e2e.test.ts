import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sendMediaWithOmniCli, sendStickerThroughNativeChannel } from "../../cli/media-send.js";
import { tinyWebp } from "../../test/webp.js";
import type { NativeChannelDriverRuntime } from "../native/driver.js";
import type { NativeChannelDriverHostLease } from "../native/host.js";
import { processChannelOutboundJobAndCleanUp as processChannelOutboundJob } from "../outbound-consumer.js";
import { stageOutboundMedia } from "../outbound-media-staging.js";
import { watchChannelOutboundOutcome } from "../outbound-outcome-wait.js";
import type { ChannelOutboundJob } from "../outbound-stream.js";
import { createWhatsAppNativeChannelDriver, sidecarArgsFor } from "./driver.js";
import { FakeWhatsAppTransport } from "./transport/fake.js";

/**
 * `ravi media send` end to end on the fake transport: the CLI function copies the file and publishes a media job, the
 * channel runner's consumer sends it through the driver's lane, and the fake transport receives the SAME arguments the
 * real sidecar accepts (a display name only for a document, no caption for audio). The command's wait reads the
 * consumer's delivery event, so what it prints is what the runner reported.
 */

const CHAT = "5511900000001@s.whatsapp.net";
const ROUTE = {
  kind: "native",
  accountId: "main",
  instanceId: "main",
  provider: "whatsapp",
  channelName: "main",
} as const;

const lease: NativeChannelDriverHostLease = {
  host: {
    ingress: async () => {
      throw new Error("unused");
    },
    interrupt: async () => {
      throw new Error("unused");
    },
    readback: async () => {
      throw new Error("unused");
    },
    registerOutputSink: () => () => {},
    registerRuntimeEventSink: () => () => {},
  },
  dispose() {},
};

let work: string;
let root: string;

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "whatsapp-media-router-e2e-"));
  root = join(work, "outbound-media");
});

afterEach(() => {
  rmSync(work, { recursive: true, force: true });
});

/**
 * The directory the real sidecar is started with, read from the arguments `sidecarArgsFor` builds: the fake is confined
 * to exactly what the binary would be, so a path outside it fails here as it does for real.
 */
function sidecarMediaDir(): string {
  const args = sidecarArgsFor(work, "main");
  return args[args.indexOf("--media-dir") + 1]!;
}

async function startRuntime() {
  const fake = new FakeWhatsAppTransport({ now: () => 2_000, mediaDir: sidecarMediaDir() });
  const driver = createWhatsAppNativeChannelDriver({ createTransport: () => fake, stateDir: work });
  const runtime = (await driver.createRuntime({
    channel: { name: "main", provider: "whatsapp" },
    host: lease.host,
  })) as NativeChannelDriverRuntime;
  await runtime.start();
  return { runtime, fake };
}

/**
 * Publishing hands the job to the consumer (as the stream would) and the consumer's delivery events feed the command's
 * wait through a subscription, as `nats.subscribe` does in production.
 */
function wire(runtime: NativeChannelDriverRuntime) {
  const queue: Array<{ data: Record<string, unknown> }> = [];
  let wake: (() => void) | null = null;
  const events: Array<{ topic: string; payload: Record<string, unknown> }> = [];
  const published: ChannelOutboundJob[] = [];
  const emitEvent = (async (topic: string, payload: Record<string, unknown>) => {
    events.push({ topic, payload });
    queue.push({ data: payload });
    wake?.();
  }) as never;

  const subscribe = (
    _topic: string,
    options: { signal: AbortSignal },
  ): AsyncIterable<{ data: Record<string, unknown> }> => ({
    async *[Symbol.asyncIterator]() {
      while (!options.signal.aborted) {
        const next = queue.shift();
        if (next) {
          yield next;
          continue;
        }
        await new Promise<void>((resolve) => {
          wake = resolve;
          options.signal.addEventListener("abort", () => resolve(), { once: true });
        });
      }
    },
  });

  const enqueueDependencies = {
    stage: (input: Parameters<typeof stageOutboundMedia>[0]) => stageOutboundMedia({ ...input, root }),
    publish: async (job: ChannelOutboundJob) => {
      published.push(job);
      // The runner takes the job a moment after it is published.
      setTimeout(() => {
        void processChannelOutboundJob(job, {
          deliveries: [],
          mediaDeliveries: [runtime.media!],
          persistDelivery: false,
          outboundMediaRoot: root,
          flushNats: async () => {},
          emitEvent,
          recordDeliveryTrace: () => null,
          knowledgeGuard: () => null,
        });
      }, 5);
      return { ok: true, disposition: "published" } as never;
    },
  };

  const watchOutcome = (input: Parameters<typeof watchChannelOutboundOutcome>[0]) => {
    const watch = watchChannelOutboundOutcome(input, { subscribe, getReceipt: () => null });
    return {
      ...watch,
      wait: (waitInput: { idempotencyKey: string }) => watch.wait({ ...waitInput, timeoutMs: 3_000 }),
    };
  };

  return { published, events, enqueueDependencies, watchOutcome };
}

function sendOptions(wiring: ReturnType<typeof wire>) {
  return {
    routeMedia: () => ROUTE as never,
    enqueueDependencies: wiring.enqueueDependencies,
    watchOutcome: wiring.watchOutcome as never,
  };
}

describe("ravi media send, CLI function to transport, for a native account", () => {
  it("an image: the transport gets the staged file and the caption, no display name, and the command says delivered", async () => {
    const { runtime, fake } = await startRuntime();
    const wiring = wire(runtime);
    const file = join(work, "foto.png");
    writeFileSync(file, "PNG-E2E");

    const result = await sendMediaWithOmniCli(
      { filePath: file, caption: "segue", target: { channel: "whatsapp", accountId: "main", chatId: CHAT } },
      sendOptions(wiring),
    );

    expect(result.delivery).toMatchObject({ transport: "channel-outbound", status: "delivered" });
    const sent = fake.sent.filter((entry) => entry.op === "sendMedia");
    expect(sent).toHaveLength(1);
    const args = sent[0]!.args as unknown as Record<string, unknown>;
    expect(args).toMatchObject({ to: CHAT, kind: "image", mimeType: "image/png", caption: "segue" });
    // The real sidecar refuses a display name for an image.
    expect(args.fileName).toBeUndefined();
    // The path is the staged copy, never the agent's file.
    expect(String(args.path)).not.toBe(file);
  });

  it("a document keeps its display name", async () => {
    const { runtime, fake } = await startRuntime();
    const wiring = wire(runtime);
    const file = join(work, "relatorio.pdf");
    writeFileSync(file, "%PDF-E2E");

    const result = await sendMediaWithOmniCli(
      { filePath: file, target: { channel: "whatsapp", accountId: "main", chatId: CHAT } },
      sendOptions(wiring),
    );

    expect(result.delivery).toMatchObject({ status: "delivered" });
    const args = fake.sent.find((entry) => entry.op === "sendMedia")!.args as unknown as Record<string, unknown>;
    expect(args).toMatchObject({ kind: "document", fileName: "relatorio.pdf" });
  });

  it("a voice note with a caption: the command warns and the transport gets NO caption (the sidecar would refuse it)", async () => {
    const { runtime, fake } = await startRuntime();
    const wiring = wire(runtime);
    const file = join(work, "nota.ogg");
    writeFileSync(file, "OGG-E2E");

    const result = await sendMediaWithOmniCli(
      {
        filePath: file,
        caption: "olha isso",
        voiceNote: true,
        target: { channel: "whatsapp", accountId: "main", chatId: CHAT },
      },
      sendOptions(wiring),
    );

    expect((result.delivery as { warnings: string[] }).warnings.join(" ")).toContain("caption");
    expect(result.delivery).toMatchObject({ status: "delivered" });
    const args = fake.sent.find((entry) => entry.op === "sendMedia")!.args as unknown as Record<string, unknown>;
    expect(args.kind).toBe("voice");
    expect(args.caption).toBeUndefined();
    expect(args.fileName).toBeUndefined();
  });

  it("a failure the transport reports for good makes the command fail, not claim delivery", async () => {
    const { runtime, fake } = await startRuntime();
    const wiring = wire(runtime);
    const file = join(work, "grande.png");
    writeFileSync(file, "PNG-E2E");
    // The staged file is swapped after it was queued: the consumer refuses it before the transport.
    const originalPublish = wiring.enqueueDependencies.publish;
    wiring.enqueueDependencies.publish = async (job: ChannelOutboundJob) => {
      const content = job.request.content;
      if (content.type === "media") writeFileSync(join(root, content.media.stagedRef), "SWAPPED");
      return originalPublish(job);
    };

    const failure = await sendMediaWithOmniCli(
      { filePath: file, target: { channel: "whatsapp", accountId: "main", chatId: CHAT } },
      sendOptions(wiring),
    ).then(
      () => null,
      (error: unknown) => error as Error & { code?: string },
    );

    expect(failure).toMatchObject({ name: "NativeMediaSendError", code: "delivery_failed" });
    expect(fake.calls.filter((call) => call.op === "sendMedia")).toHaveLength(0);
  });
});

describe("ravi stickers send, CLI function to transport, for a native account", () => {
  const target = { channel: "whatsapp", accountId: "main", chatId: CHAT };

  it("a sticker: the transport gets kind sticker, image/webp, the staged file, and neither caption nor display name; the command says delivered", async () => {
    const { runtime, fake } = await startRuntime();
    const wiring = wire(runtime);
    const file = join(work, "wave.webp");
    writeFileSync(file, tinyWebp(300));

    const result = await sendStickerThroughNativeChannel(
      { filePath: file, filename: "wave.webp", target },
      sendOptions(wiring),
    );

    expect(result?.delivery).toMatchObject({ transport: "channel-outbound", status: "delivered" });
    const sent = fake.sent.filter((entry) => entry.op === "sendMedia");
    expect(sent).toHaveLength(1);
    const args = sent[0]!.args as unknown as Record<string, unknown>;
    // Exactly what the real sidecar accepts for a sticker (sidecars/whatsapp/media.go): no caption, no fileName.
    expect(Object.keys(args).sort()).toEqual(["clientId", "kind", "mimeType", "path", "to"]);
    expect(args).toMatchObject({ to: CHAT, kind: "sticker", mimeType: "image/webp" });
    // The path is a link inside the sidecar's media directory, never the catalog's file, and it is gone afterwards.
    expect(String(args.path).startsWith(`${sidecarMediaDir()}/out-`)).toBe(true);
    expect(String(args.path)).not.toBe(file);
    expect(readdirSync(sidecarMediaDir())).toEqual([]);
    // The catalog's file is untouched; the staged copy is removed after the acknowledgement.
    expect(existsSync(file)).toBe(true);
    expect(readdirSync(root)).toEqual([]);
  });

  it("a file that is not WebP never reaches the transport: the command fails before copying anything", async () => {
    const { runtime, fake } = await startRuntime();
    const wiring = wire(runtime);
    const file = join(work, "wave.webp");
    writeFileSync(file, Buffer.from("\x89PNG\r\n\x1a\n\0\0\0\rIHDR"));

    const failure = await sendStickerThroughNativeChannel({ filePath: file, target }, sendOptions(wiring)).then(
      () => null,
      (error: unknown) => error as Error & { code?: string },
    );

    expect(failure).toMatchObject({ name: "NativeMediaSendError", code: "invalid_media" });
    expect(wiring.published).toHaveLength(0);
    expect(fake.calls.filter((call) => call.op === "sendMedia")).toHaveLength(0);
  });

  it("a sticker swapped after it was queued is refused by the runner and the command says failed", async () => {
    const { runtime, fake } = await startRuntime();
    const wiring = wire(runtime);
    const file = join(work, "wave.webp");
    writeFileSync(file, tinyWebp(300));
    const originalPublish = wiring.enqueueDependencies.publish;
    wiring.enqueueDependencies.publish = async (job: ChannelOutboundJob) => {
      const content = job.request.content;
      if (content.type === "media") writeFileSync(join(root, content.media.stagedRef), tinyWebp(301));
      return originalPublish(job);
    };

    const failure = await sendStickerThroughNativeChannel({ filePath: file, target }, sendOptions(wiring)).then(
      () => null,
      (error: unknown) => error as Error & { code?: string },
    );

    expect(failure).toMatchObject({ name: "NativeMediaSendError", code: "delivery_failed" });
    expect(fake.calls.filter((call) => call.op === "sendMedia")).toHaveLength(0);
  });

  it("an account the native channel does not own is left to the event path (null), so nothing changes for it", async () => {
    const wiring = wire((await startRuntime()).runtime);
    const file = join(work, "wave.webp");
    writeFileSync(file, tinyWebp(300));

    const result = await sendStickerThroughNativeChannel(
      { filePath: file, target },
      {
        ...sendOptions(wiring),
        routeMedia: () => ({ kind: "omni", accountId: "main", instanceId: "11111111-1111-1111-1111-111111111111" }),
      },
    );

    expect(result).toBeNull();
    expect(wiring.published).toHaveLength(0);
  });
});
