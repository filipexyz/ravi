import { pinFixtureNats } from "../test/nats-fixture.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, type NatsConnection } from "nats";
import { closeNats, connectNats } from "../nats.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import type { NativeTextDelivery } from "./native/types.js";
import { ChannelOutboundConsumer } from "./outbound-consumer.js";
import {
  CHANNEL_OUTBOUND_CONSUMER,
  CHANNEL_OUTBOUND_STREAM,
  buildChannelTextOutboundJob,
  ensureChannelOutboundInfrastructure,
  invalidateChannelOutboundInfrastructureCache,
  isChannelOutboundMissingResourceError,
  publishChannelOutboundJob,
  resetChannelOutboundInfrastructureCacheForTests,
} from "./outbound-stream.js";

/**
 * The CHANNEL_OUTBOUND stream is deleted while the process lives (restored or swapped NATS, wiped JetStream: the
 * 31/10 incident). The ready cache used to hide that for ever: the consume loop retried `stream not found` and no
 * reply was delivered. These tests run the real recovery path against a real nats-server, no mocks: only the
 * server's lifetime is the test's.
 */

let server: ChildProcess;
let store: string;
let url: string;
let nc: NatsConnection;

function natsServerBinary(): string {
  const explicit = process.env.NATS_SERVER_BIN?.trim();
  if (explicit) return explicit;
  const found = spawnSync("sh", ["-c", "command -v nats-server"], { encoding: "utf8" });
  const path = found.stdout.trim();
  if (!path) throw new Error("nats-server not found: set NATS_SERVER_BIN or put it on PATH (this suite never skips)");
  return path;
}

beforeAll(async () => {
  store = mkdtempSync(join(tmpdir(), "ravi-outbound-recovery-"));
  server = spawn(natsServerBinary(), ["-a", "127.0.0.1", "-p", "-1", "-js", "-sd", store], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  url = await new Promise<string>((resolve, reject) => {
    let output = "";
    const timer = setTimeout(() => reject(new Error(`nats-server did not start: ${output.slice(-400)}`)), 15_000);
    const onData = (chunk: Buffer) => {
      output += chunk.toString();
      const match = output.match(/Listening for client connections on ([^\s]+:\d+)/);
      if (!match) return;
      clearTimeout(timer);
      resolve(`nats://${match[1]}`);
    };
    server.stdout?.on("data", onData);
    server.stderr?.on("data", onData);
    server.once("exit", (code) => reject(new Error(`nats-server exited (${code}): ${output.slice(-400)}`)));
  });
});

afterAll(() => {
  server?.kill("SIGKILL");
  if (store) rmSync(store, { recursive: true, force: true });
});

beforeEach(async () => {
  resetChannelOutboundInfrastructureCacheForTests();
  nc = await connect({ servers: url });
});

afterEach(async () => {
  await nc?.drain().catch(() => undefined);
});

async function streamExists(): Promise<boolean> {
  const jsm = await nc.jetstreamManager();
  try {
    await jsm.streams.info(CHANNEL_OUTBOUND_STREAM);
    return true;
  } catch {
    return false;
  }
}

describe("channel outbound stream recovery", () => {
  it("recreates a stream deleted while the process lives, once the cache is invalidated", async () => {
    const jsm = await nc.jetstreamManager();
    await ensureChannelOutboundInfrastructure(jsm);
    expect(await streamExists()).toBe(true);

    await jsm.streams.delete(CHANNEL_OUTBOUND_STREAM);
    expect(await streamExists()).toBe(false);

    // The cache still says "ready": nothing recreates the stream. This is the defect.
    await ensureChannelOutboundInfrastructure(jsm);
    expect(await streamExists()).toBe(false);

    invalidateChannelOutboundInfrastructureCache({ phase: "test" });
    await ensureChannelOutboundInfrastructure(jsm);
    expect(await streamExists()).toBe(true);
    const consumer = await jsm.consumers.info(CHANNEL_OUTBOUND_STREAM, CHANNEL_OUTBOUND_CONSUMER);
    expect(consumer.name).toBe(CHANNEL_OUTBOUND_CONSUMER);
  });

  it("classifies the JetStream errors a missing stream or consumer produces, and nothing else", async () => {
    const jsm = await nc.jetstreamManager();
    let streamNotFound: unknown;
    try {
      await jsm.streams.info("RAVI_DOES_NOT_EXIST");
    } catch (error) {
      streamNotFound = error;
    }
    expect(isChannelOutboundMissingResourceError(streamNotFound)).toBe(true);
    expect(isChannelOutboundMissingResourceError(new Error("consumer not found"))).toBe(true);
    expect(isChannelOutboundMissingResourceError(Object.assign(new Error("x"), { code: "503" }))).toBe(true);
    expect(isChannelOutboundMissingResourceError(Object.assign(new Error("x"), { err_code: 10059 }))).toBe(true);
    expect(isChannelOutboundMissingResourceError(new Error("timeout waiting for ack"))).toBe(false);
    expect(isChannelOutboundMissingResourceError(new Error("permissions violation"))).toBe(false);
    expect(isChannelOutboundMissingResourceError(undefined)).toBe(false);
    expect(isChannelOutboundMissingResourceError("stream not found")).toBe(false);
  });
});

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs: number, what: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
}

function textJob(n: number) {
  return buildChannelTextOutboundJob({
    requestId: `runtime:recovery:emit_${n}`,
    sessionName: "recovery",
    emitId: `emit_${n}`,
    idempotencyKey: `recovery:emit_${n}`,
    target: { channel: "recovery-test", accountId: "acct", chatId: "chat-1" },
    text: `reply ${n}`,
  });
}

describe("channel outbound recovery, process-level", () => {
  let stateDir: string;
  const delivered: string[] = [];
  const delivery: NativeTextDelivery = {
    channelId: "recovery-test",
    supports: (target) => target.channel === "recovery-test",
    deliverText: async (input) => {
      delivered.push(input.text);
      return { provider: "recovery-test", messageId: `m:${input.emitId}`, platformMessageId: `p:${input.emitId}` };
    },
  };

  beforeEach(async () => {
    stateDir = await createIsolatedRaviState("ravi-outbound-recovery-");
    pinFixtureNats(stateDir, url);
    delivered.length = 0;
    await connectNats(url, { explicit: true, retry: false });
  });

  afterEach(async () => {
    await closeNats().catch(() => undefined);
    await cleanupIsolatedRaviState(stateDir);
  });

  it("keeps delivering replies after the stream is deleted under a live consumer", async () => {
    await ensureChannelOutboundInfrastructure();
    const consumer = new ChannelOutboundConsumer({
      deliveries: [delivery],
      persistDeliveredMessage: () => ({}),
      recordDeliveryTrace: () => null,
      flushNats: async () => {},
    });
    consumer.start();
    try {
      await publishChannelOutboundJob(textJob(1));
      await waitFor(() => delivered.includes("reply 1"), 15_000, "the first reply to be delivered");

      const jsm = await nc.jetstreamManager();
      await jsm.streams.delete(CHANNEL_OUTBOUND_STREAM);
      expect(await streamExists()).toBe(false);

      // The consume loop sees `stream not found`, drops its stale "ready" cache and recreates the stream by itself.
      await waitFor(streamExists, 20_000, "the consume loop to recreate the deleted stream");

      await publishChannelOutboundJob(textJob(2));
      await waitFor(() => delivered.includes("reply 2"), 5_000, "a reply published after the recovery");
    } finally {
      // `stop()` waits for the pull loop, which only ends at its next message; the drain request is what a shutdown needs.
      await consumer.requestDrain(5_000).catch(() => undefined);
    }
  }, 60_000);

  it("recreates the stream when a publish finds it gone, and still publishes that reply once", async () => {
    await ensureChannelOutboundInfrastructure();
    const jsm = await nc.jetstreamManager();
    await jsm.streams.delete(CHANNEL_OUTBOUND_STREAM);
    expect(await streamExists()).toBe(false);

    await publishChannelOutboundJob(textJob(3));
    expect(await streamExists()).toBe(true);
    const info = await jsm.streams.info(CHANNEL_OUTBOUND_STREAM);
    expect(info.state.messages).toBe(1);
  }, 30_000);
});
