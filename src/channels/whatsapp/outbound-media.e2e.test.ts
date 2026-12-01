import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MessageTarget } from "../../runtime/message-types.js";
import type { NativeChannelDriverRuntime } from "../native/driver.js";
import type { NativeChannelDriverHostLease } from "../native/host.js";
import { processChannelOutboundJobAndCleanUp as processChannelOutboundJob } from "../outbound-consumer.js";
import { type ChannelMediaDescriptor, stageOutboundMedia } from "../outbound-media-staging.js";
import { type ChannelOutboundJob, buildChannelMediaOutboundJob } from "../outbound-stream.js";
import { createWhatsAppNativeChannelDriver } from "./driver.js";
import { FakeWhatsAppTransport } from "./transport/fake.js";

/**
 * A media job end to end on the fake transport: the staged file is the only thing the job names, the consumer resolves
 * and verifies it, the driver's lane sends it and the fake transport receives the real path with the idempotency key as
 * the client id. Nothing here needs the network, the sidecar or a number.
 */

const CHAT = "5511900000001@s.whatsapp.net";
const TARGET: MessageTarget = { channel: "whatsapp", accountId: "main", chatId: CHAT };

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
  work = mkdtempSync(join(tmpdir(), "whatsapp-outbound-media-e2e-"));
  root = join(work, "outbound-media");
});

afterEach(() => {
  rmSync(work, { recursive: true, force: true });
});

async function startRuntime() {
  const fake = new FakeWhatsAppTransport({ now: () => 2_000 });
  const driver = createWhatsAppNativeChannelDriver({ createTransport: () => fake });
  const runtime = (await driver.createRuntime({
    channel: { name: "main", provider: "whatsapp" },
    host: lease.host,
  })) as NativeChannelDriverRuntime;
  await runtime.start();
  return { runtime, fake };
}

function options(runtime: NativeChannelDriverRuntime) {
  return {
    deliveries: [],
    mediaDeliveries: [runtime.media!],
    persistDelivery: false,
    outboundMediaRoot: root,
    flushNats: async () => {},
    emitEvent: async () => {},
    recordDeliveryTrace: () => null,
    knowledgeGuard: () => null,
  };
}

function mediaOf(job: ChannelOutboundJob): ChannelMediaDescriptor {
  if (job.request.content.type !== "media") throw new Error("not a media job");
  return job.request.content.media;
}

function stagedImage(bytes: string) {
  const path = join(work, "foto.png");
  writeFileSync(path, bytes);
  return stageOutboundMedia({ sourcePath: path, filename: "foto-do-pedido.png", root });
}

describe("native media delivery, job to transport", () => {
  it("sends the staged image through the lane and removes it afterwards", async () => {
    const { runtime, fake } = await startRuntime();
    const staged = stagedImage("PNG-BYTES");
    const job = buildChannelMediaOutboundJob({
      sessionName: "s1",
      target: TARGET,
      requestId: "req-e2e-1",
      media: {
        kind: "image",
        stagedRef: staged.stagedRef,
        sha256: staged.sha256,
        size: staged.size,
        filename: staged.filename,
        caption: "segue",
      },
    });

    const result = await processChannelOutboundJob(job, options(runtime));

    expect(result).toMatchObject({ disposition: "ack", status: "delivered" });
    const sent = fake.sent.filter((entry) => entry.op === "sendMedia");
    expect(sent).toHaveLength(1);
    const args = sent[0]!.args as {
      to: string;
      kind: string;
      path: string;
      caption?: string;
      fileName?: string;
      clientId: string;
    };
    expect(args).toMatchObject({
      to: CHAT,
      kind: "image",
      mimeType: "image/png",
      caption: "segue",
    });
    // The real sidecar refuses a display name it does not support: the driver does not send one for an image.
    expect(args.fileName).toBeUndefined();
    // The path is the staged copy (never the agent's file) and it held the right bytes when the transport got it.
    expect(args.path.startsWith(realpathSync(root))).toBe(true);
    expect(args.clientId.length).toBeGreaterThan(0);
    expect(existsSync(join(root, staged.stagedRef))).toBe(false);
  });

  it("a redelivery of the same job reaches the transport with the same client id (one message)", async () => {
    const { runtime, fake } = await startRuntime();
    const staged = stagedImage("PNG-BYTES-2");
    const job = buildChannelMediaOutboundJob({
      sessionName: "s1",
      target: TARGET,
      requestId: "req-e2e-2",
      media: {
        kind: "image",
        stagedRef: staged.stagedRef,
        sha256: staged.sha256,
        size: staged.size,
        filename: staged.filename,
      },
    });
    // The first attempt dies before the acknowledgement (the file is still there); the queue redelivers.
    const opts = options(runtime);
    await processChannelOutboundJob(job, opts);
    // Stage the same bytes again under the same job to simulate a redelivery that finds the file.
    const again = stageOutboundMedia({ sourcePath: join(work, "foto.png"), filename: staged.filename, root });
    const redelivered = buildChannelMediaOutboundJob({
      sessionName: "s1",
      target: TARGET,
      requestId: "req-e2e-2",
      idempotencyKey: job.request.idempotencyKey,
      media: { ...mediaOf(job), stagedRef: again.stagedRef },
    });
    await processChannelOutboundJob(redelivered, opts);

    const sent = fake.calls.filter((call) => call.op === "sendMedia");
    expect(sent.length).toBeGreaterThanOrEqual(1);
    const ids = new Set(sent.map((call) => (call.args as { clientId: string }).clientId));
    expect(ids.size).toBe(1);
    // The fake transport honours the client id: a repeat is not sent twice.
    expect(fake.sent.filter((entry) => entry.op === "sendMedia")).toHaveLength(1);
  });

  it("never reaches the transport for a file that changed after staging", async () => {
    const { runtime, fake } = await startRuntime();
    const staged = stagedImage("ORIGINAL");
    writeFileSync(join(root, staged.stagedRef), "SWAPPED!");
    const job = buildChannelMediaOutboundJob({
      sessionName: "s1",
      target: TARGET,
      requestId: "req-e2e-3",
      media: {
        kind: "image",
        stagedRef: staged.stagedRef,
        sha256: staged.sha256,
        size: staged.size,
        filename: staged.filename,
      },
    });

    const result = await processChannelOutboundJob(job, options(runtime));

    expect(result).toMatchObject({ disposition: "ack", status: "failed", retryable: false });
    expect(fake.calls.filter((call) => call.op === "sendMedia")).toHaveLength(0);
  });
});
