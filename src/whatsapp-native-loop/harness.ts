/**
 * The full loop of a native WhatsApp line, with the real components and one fake: the WhatsApp server.
 *
 * What runs for real, in this process: the router and chat databases (isolated `RAVI_STATE_DIR`), the daemon side
 * (prompt stream, `RaviBot` with its session dispatcher, request builder and host loop, the `Gateway`, the backend
 * egress requester) and the channel side (`ChannelRunner` with the built-in `whatsapp` driver, its inbound path, the
 * neutral dispatcher, the channel backend, the outbound consumer, the per-chat lanes and the media delivery). The two
 * sides talk over a real NATS server with JetStream, started for the suite on a random local port and its own store.
 * The sidecar is a real child process the runner launches and supervises (`fake-sidecar.ts`); it relays the protocol
 * to `FakeWhatsAppServer`. The agent is the deterministic `TestAgent` provider.
 *
 * Nothing here reads `~/.ravi` or the machine's NATS.
 *
 * What the fake does NOT enforce: the binary's own refusals by media kind (a caption on audio, a `fileName` outside a
 * document, a voice note that is not `audio/ogg`, a sticker over its size), its timeouts and its rate limit. Those rules
 * are proven against the real binary (`outbound-sticker.real-sidecar.test.ts` and the sidecar's Go tests), not here.
 */
import { pinFixtureNats } from "../test/nats-fixture.js";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RaviBot } from "../bot.js";
import { createChannelBackendEgressRequester } from "../channels/backend-egress.js";
import { resetChannelOutboundInfrastructureCacheForTests } from "../channels/outbound-stream.js";
import { setChannelBackendEgressRequesterForRuntime } from "../channels/runtime-events.js";
import { ChannelRunner } from "../channels/runner.js";
import { configStore } from "../config-store.js";
import { closeAllRaviDbs } from "../db/close-all.js";
import { ensureRaviEventsStream } from "../events/audit-stream.js";
import { createGateway } from "../gateway.js";
import { closeNats, connectNats, getNats } from "../nats.js";
import { createStubOmniConsumer } from "../omni/stub-consumer.js";
import type { OmniSender } from "../omni/sender.js";
import { ensureSessionPromptsStream } from "../omni/session-stream.js";
import { dbCreateAgent, dbUpsertChannel } from "../router/router-db.js";
import { cleanupIsolatedRaviState, createIsolatedRaviState } from "../test/ravi-state.js";
import { loadConfig } from "../utils/config.js";
import { FakeWhatsAppServer } from "./fake-whatsapp-server.js";
import { FULL_LOOP_MODEL, FULL_LOOP_PROVIDER_ID, TestAgent } from "./test-agent-provider.js";

const FAKE_SIDECAR = join(import.meta.dir, "fake-sidecar.ts");

/**
 * What the process removes when it exits, whatever state the suite ended in: test NATS servers to kill and
 * directories to delete. One listener for the whole module, so a suite that boots many loops never stacks listeners.
 */
const exitCleanup = { processes: new Set<ChildProcess>(), paths: new Set<string>() };
process.once("exit", () => {
  for (const child of exitCleanup.processes) child.kill("SIGKILL");
  for (const path of exitCleanup.paths) rmSync(path, { recursive: true, force: true });
});

export interface TestNats {
  readonly url: string;
  stop(): Promise<void>;
}

/** The `nats-server` binary: `NATS_SERVER_BIN`, else the one on `PATH`. The suite fails, never skips, without it. */
export function natsServerBinary(): string {
  const explicit = process.env.NATS_SERVER_BIN?.trim();
  if (explicit) return explicit;
  const found = spawnSync("sh", ["-c", "command -v nats-server"], { encoding: "utf8" });
  const path = found.stdout.trim();
  if (found.status !== 0 || !path) {
    throw new Error(
      "nats-server not found: the full-loop suite needs a local NATS server (set NATS_SERVER_BIN or put it on PATH)",
    );
  }
  return path;
}

/** A NATS server with JetStream on a random local port, with its own store. */
export async function startTestNats(): Promise<TestNats> {
  const store = mkdtempSync(join(tmpdir(), "ravi-wa-loop-nats-"));
  const child: ChildProcess = spawn(natsServerBinary(), ["-a", "127.0.0.1", "-p", "-1", "-js", "-sd", store], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  // A suite that dies (a timeout, a crash) must not leave its NATS server behind: it holds a port and a store.
  exitCleanup.processes.add(child);
  exitCleanup.paths.add(store);
  const url = await new Promise<string>((resolveUrl, rejectUrl) => {
    let output = "";
    const timer = setTimeout(() => rejectUrl(new Error(`nats-server did not start: ${output.slice(-500)}`)), 15_000);
    const onData = (chunk: Buffer) => {
      output += chunk.toString("utf8");
      const match = /Listening for client connections on ([0-9.]+:\d+)/.exec(output);
      if (match) {
        clearTimeout(timer);
        resolveUrl(`nats://${match[1]}`);
      }
    };
    child.stderr?.on("data", onData);
    child.stdout?.on("data", onData);
    child.once("exit", (code) => {
      clearTimeout(timer);
      rejectUrl(new Error(`nats-server exited (${code}): ${output.slice(-500)}`));
    });
  });
  return {
    url,
    async stop() {
      exitCleanup.processes.delete(child);
      child.kill("SIGTERM");
      await new Promise<void>((resolveExit) => {
        if (child.exitCode !== null) return resolveExit();
        child.once("exit", () => resolveExit());
        setTimeout(() => {
          child.kill("SIGKILL");
          resolveExit();
        }, 5_000);
      });
      rmSync(store, { recursive: true, force: true });
      exitCleanup.paths.delete(store);
    },
  };
}

/** What the daemon's stub sender does when Omni is not configured: nothing reaches it on a native line. */
function stubOmniSender(calls: string[]): OmniSender {
  const record =
    (name: string) =>
    async (..._args: unknown[]) => {
      calls.push(name);
      return {};
    };
  return {
    send: record("send"),
    sendTyping: record("sendTyping"),
    sendReaction: record("sendReaction"),
    deleteMessage: record("deleteMessage"),
    editMessage: record("editMessage"),
    sendMedia: record("sendMedia"),
    sendSticker: record("sendSticker"),
    getClient: () => {
      throw new Error("Omni is not part of the native loop");
    },
  } as unknown as OmniSender;
}

export interface LineConfig {
  readonly instance: string;
  readonly agentId: string;
  readonly account: Record<string, unknown>;
  readonly defaults?: Record<string, unknown>;
}

export const DEFAULT_LINE: LineConfig = {
  instance: "line",
  agentId: "wa-agent",
  account: { agent: "wa-agent", dmPolicy: "open", groupPolicy: "closed" },
};

/**
 * One booted loop: daemon side, channel side, the fake WhatsApp server and the test agent. `restart()` stops both
 * sides and boots them again on the same state and the same NATS store, the way a machine restart does.
 */
export class FullLoop {
  readonly server = new FakeWhatsAppServer();
  readonly agent = new TestAgent();
  readonly omniCalls: string[] = [];
  stateDir = "";
  private binDir = "";
  private bot: RaviBot | null = null;
  private gateway: ReturnType<typeof createGateway> | null = null;
  private runner: ChannelRunner | null = null;
  private daemonConnection: ReturnType<typeof getNats> | null = null;
  readonly fatalErrors: unknown[] = [];
  /** What failed while a side stopped; a stop keeps going so the next boot is not blocked by a half-stopped side. */
  readonly shutdownErrors: unknown[] = [];
  /** Every log line the loop wrote while it ran (the logger writes to stderr). */
  readonly logs: string[] = [];
  private restoreStderr: (() => void) | null = null;
  /** `NATS_URL` before this loop pointed it at the test server; `stop()` puts it back. */
  private previousNatsUrl: string | undefined;
  private natsUrlOverridden = false;

  constructor(
    private readonly nats: TestNats,
    readonly line: LineConfig = DEFAULT_LINE,
  ) {}

  /** Creates the isolated state and the line, and boots everything. `prepare` runs on the fresh state first. */
  async start(prepare?: (loop: FullLoop) => void | Promise<void>): Promise<void> {
    this.captureLogs();
    try {
      await this.startLoop(prepare);
    } catch (error) {
      // A half-booted loop must not leave the process pointed at a test NATS or with stderr captured.
      await this.stop().catch((stopError: unknown) => this.recordShutdownError(stopError));
      throw error;
    }
  }

  private async startLoop(prepare?: (loop: FullLoop) => void | Promise<void>): Promise<void> {
    this.stateDir = await createIsolatedRaviState("ravi-wa-loop-");
    pinFixtureNats(this.stateDir, this.nats.url);
    this.previousNatsUrl = process.env.NATS_URL;
    this.natsUrlOverridden = true;
    process.env.NATS_URL = this.nats.url;
    await this.server.start();
    this.binDir = mkdtempSync(join(tmpdir(), "ravi-wa-loop-bin-"));
    const wrapper = join(this.binDir, "ravi-whatsapp-sidecar");
    writeFileSync(
      wrapper,
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE_SIDECAR)} "$@"\n`,
    );
    chmodSync(wrapper, 0o755);
    this.sidecarBin = wrapper;

    const { initializeRuntimeState } = await import("../db/runtime-state.js");
    await initializeRuntimeState();
    mkdirSync(join(this.stateDir, "agent"), { recursive: true });
    dbCreateAgent({
      id: this.line.agentId,
      name: "Full loop agent",
      cwd: join(this.stateDir, "agent"),
      provider: FULL_LOOP_PROVIDER_ID,
      model: FULL_LOOP_MODEL,
    });
    dbUpsertChannel({
      name: this.line.instance,
      provider: "whatsapp",
      mode: "active",
      defaults: { ...(this.line.defaults ?? {}), account: this.line.account },
    });
    this.server.bindInstance(this.stateDir, this.line.instance);
    this.agent.register();
    // The daemon's connection comes first: what `prepare` writes (contacts, routes) emits its events on it.
    await this.connectDaemon();
    if (prepare) await prepare(this);
    await this.bootComponents();
  }

  private sidecarBin = "";

  private async connectDaemon(): Promise<void> {
    await connectNats(this.nats.url, { explicit: true, retry: false, role: "daemon" });
    this.daemonConnection = getNats();
  }

  /** Boots the daemon side, then the channel side (each with its own NATS connection, as the two processes have). */
  async boot(): Promise<void> {
    await this.connectDaemon();
    await this.bootComponents();
  }

  private async bootComponents(): Promise<void> {
    // The process remembers that CHANNEL_OUTBOUND exists; a loop on another NATS server (a second test file in the same
    // run) must create it again, or the runner's consume loop keeps failing with "stream not found" and no answer leaves.
    resetChannelOutboundInfrastructureCacheForTests();
    await ensureSessionPromptsStream();
    await ensureRaviEventsStream();
    setChannelBackendEgressRequesterForRuntime(createChannelBackendEgressRequester());
    // `startRefresh` only schedules refreshes: a process that booted another loop before still holds that loop's config.
    configStore.refresh();
    await configStore.startRefresh();
    this.bot = new RaviBot({ config: loadConfig(), onFatalRuntimeError: (error) => this.fatalErrors.push(error) });
    await this.bot.start();
    this.gateway = createGateway({
      omniSender: stubOmniSender(this.omniCalls),
      omniConsumer: createStubOmniConsumer(),
    });
    await this.gateway.start();
    this.runner = new ChannelRunner({
      natsUrl: this.nats.url,
      env: { ...process.env, RAVI_WHATSAPP_SIDECAR_BIN: this.sidecarBin },
    });
    await this.runner.start();
    await this.server.waitFor("the sidecar handshake", () => this.server.isConnected(this.line.instance));
  }

  runnerStatus() {
    return this.runner?.status();
  }

  /** Stops the channel side, then the daemon side; the state and the NATS store stay. */
  async shutdown(): Promise<void> {
    await this.gateway?.stop().catch((error: unknown) => this.recordShutdownError(error));
    this.gateway = null;
    await this.bot?.stop().catch((error: unknown) => this.recordShutdownError(error));
    this.bot = null;
    await this.runner?.stop().catch((error: unknown) => this.recordShutdownError(error));
    this.runner = null;
    setChannelBackendEgressRequesterForRuntime();
    configStore.stop();
    await this.daemonConnection?.close().catch((error: unknown) => this.recordShutdownError(error));
    this.daemonConnection = null;
    await closeNats({ drainTimeoutMs: 1_000 }).catch((error: unknown) => this.recordShutdownError(error));
    // Two processes share this one: what one side reopened while the other closed must not survive the "restart".
    closeAllRaviDbs();
  }

  private recordShutdownError(error: unknown): void {
    this.shutdownErrors.push(error);
  }

  async restart(): Promise<void> {
    await this.shutdown();
    await this.boot();
  }

  private captureLogs(): void {
    const original = process.stderr.write.bind(process.stderr);
    const echo = process.env.RAVI_WA_LOOP_ECHO_LOGS === "1";
    process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
      this.logs.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return echo ? original(chunk as never, ...(rest as [])) : true;
    }) as typeof process.stderr.write;
    this.restoreStderr = () => {
      process.stderr.write = original as typeof process.stderr.write;
    };
  }

  /** A mark in the log: `logLinesWith(needle, mark)` reads only what was written after it. */
  logMark(): number {
    return this.logs.length;
  }

  /** The log lines that contain `needle`, from `since` (a `logMark()`) on, or from the start. */
  logLinesWith(needle: string, since = 0): string[] {
    return this.logs
      .slice(since)
      .join("")
      .split("\n")
      .filter((line) => line.includes(needle));
  }

  async stop(): Promise<void> {
    await this.shutdown();
    this.restoreStderr?.();
    this.restoreStderr = null;
    if (this.natsUrlOverridden) {
      if (this.previousNatsUrl === undefined) delete process.env.NATS_URL;
      else process.env.NATS_URL = this.previousNatsUrl;
      this.natsUrlOverridden = false;
    }
    this.agent.unregister();
    await this.server.stop();
    if (this.binDir) rmSync(this.binDir, { recursive: true, force: true });
    if (this.stateDir) {
      await cleanupIsolatedRaviState(this.stateDir);
      // A write that was in flight when the loop stopped (an inbound media saved under the agent's cwd) can recreate
      // part of the directory after the cleanup: remove it again now and once more when the process exits.
      const stateDir = this.stateDir;
      rmSync(stateDir, { recursive: true, force: true });
      exitCleanup.paths.add(stateDir);
    }
  }
}
