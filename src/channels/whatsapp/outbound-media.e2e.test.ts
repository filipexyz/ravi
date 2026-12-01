import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MessageTarget } from "../../runtime/message-types.js";
import type { NativeChannelDriverRuntime } from "../native/driver.js";
import type { NativeChannelDriverHostLease } from "../native/host.js";
import { processChannelOutboundJobAndCleanUp as processChannelOutboundJob } from "../outbound-consumer.js";
import { type ChannelMediaDescriptor, stageOutboundMedia } from "../outbound-media-staging.js";
import { type ChannelOutboundJob, buildChannelMediaOutboundJob } from "../outbound-stream.js";
import { createWhatsAppNativeChannelDriver, sidecarArgsFor } from "./driver.js";
import { WhatsAppTransportError } from "./transport/port.js";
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

/**
 * The directory the real sidecar is started with: read from the arguments `sidecarArgsFor` builds, so the fake is
 * confined to exactly what the binary would be, and a driver that sent a path outside it fails here as it does for real.
 */
function sidecarMediaDir(): string {
  const args = sidecarArgsFor(work, "main");
  return args[args.indexOf("--media-dir") + 1]!;
}

async function startRuntime() {
  const mediaDir = sidecarMediaDir();
  const fake = new FakeWhatsAppTransport({ now: () => 2_000, mediaDir });
  const driver = createWhatsAppNativeChannelDriver({ createTransport: () => fake, stateDir: work });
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
    // The sidecar only reads inside its media directory: the path is a link there, never the staging area or the
    // agent's file, and it is gone once the send is over.
    expect(args.path.startsWith(`${sidecarMediaDir()}/out-`)).toBe(true);
    expect(args.clientId.length).toBeGreaterThan(0);
    expect(existsSync(args.path)).toBe(false);
    expect(readdirSync(sidecarMediaDir())).toEqual([]);
    expect(existsSync(join(root, staged.stagedRef))).toBe(false);
  });

  it("the sidecar's own refusal is what a file outside its media directory meets: the fake enforces it like the binary", async () => {
    const { fake } = await startRuntime();
    const outside = join(work, "outside.png");
    writeFileSync(outside, "PNG-BYTES");
    const refusal = await fake
      .sendMedia({ to: CHAT, kind: "image", path: outside, mimeType: "image/png", clientId: "c1" })
      .catch((error) => error as WhatsAppTransportError);
    expect(refusal).toMatchObject({ code: "invalid_args", retryable: false });
    expect((refusal as Error).message).toContain("outside the media directory");
  });

  it("leaves nothing in the media directory when the transport fails, and the retry sends the same client id", async () => {
    const { runtime, fake } = await startRuntime();
    const staged = stagedImage("PNG-BYTES-RETRY");
    const job = buildChannelMediaOutboundJob({
      sessionName: "s1",
      target: TARGET,
      requestId: "req-e2e-retry",
      media: {
        kind: "image",
        stagedRef: staged.stagedRef,
        sha256: staged.sha256,
        size: staged.size,
        filename: staged.filename,
      },
    });
    fake.failNext("sendMedia", new WhatsAppTransportError("transport_unavailable", "down", true));

    const first = await processChannelOutboundJob(job, options(runtime));
    expect(first).toMatchObject({ disposition: "nak", retryable: true });
    expect(readdirSync(sidecarMediaDir())).toEqual([]);
    // The retry needs the staged file, which a negative acknowledgement keeps.
    expect(existsSync(join(root, staged.stagedRef))).toBe(true);

    const second = await processChannelOutboundJob(job, options(runtime));
    expect(second).toMatchObject({ disposition: "ack", status: "delivered" });
    const ids = fake.calls
      .filter((call) => call.op === "sendMedia")
      .map((call) => (call.args as { clientId: string }).clientId);
    expect(new Set(ids).size).toBe(1);
    expect(readdirSync(sidecarMediaDir())).toEqual([]);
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
    const first = await processChannelOutboundJob(job, opts);
    expect(first).toMatchObject({ disposition: "ack", status: "delivered" });
    // Stage the same bytes again under the same job to simulate a redelivery that finds the file.
    const again = stageOutboundMedia({ sourcePath: join(work, "foto.png"), filename: staged.filename, root });
    const redelivered = buildChannelMediaOutboundJob({
      sessionName: "s1",
      target: TARGET,
      requestId: "req-e2e-2",
      idempotencyKey: job.request.idempotencyKey,
      media: { ...mediaOf(job), stagedRef: again.stagedRef },
    });
    const second = await processChannelOutboundJob(redelivered, opts);
    expect(second).toMatchObject({ disposition: "ack", status: "delivered" });

    // Both attempts reached the transport (a redelivery that failed before it would leave one call), with one client id.
    const sent = fake.calls.filter((call) => call.op === "sendMedia");
    expect(sent).toHaveLength(2);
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
