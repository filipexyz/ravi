import { describe, expect, it } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SidecarTransport, type SidecarTimers } from "./sidecar.js";
import { acceptEvent, WhatsAppTransportError, rejectEventByPolicy, retryEvent } from "./port.js";
import type {
  SidecarExit,
  SidecarProcess,
  SidecarProcessHandlers,
  SidecarSpawnSpec,
  SidecarSpawner,
} from "./sidecar-process.js";

// ---------------------------------------------------------------------------------------------------------------------
// A scripted child: nothing here starts a process or needs the Go binary.
// ---------------------------------------------------------------------------------------------------------------------

type Frame = Record<string, unknown>;

class FakeChild {
  readonly written: Frame[] = [];
  readonly killed: string[] = [];
  closedInput = false;
  exitOnClose = true;
  /** A stuck process: SIGTERM does nothing, only SIGKILL ends it. */
  ignoreSigterm = false;
  helloVersions: number[] = [1];
  autoHello = true;
  /** Answers a request: return a result, or throw a WhatsAppTransportError to answer with an error frame. */
  respond: (op: string, args: Frame) => Frame | undefined = () => ({});
  readonly proc: SidecarProcess;
  handlers!: SidecarProcessHandlers;

  constructor(readonly spec: SidecarSpawnSpec) {
    this.proc = {
      pid: 4242,
      write: (data) => {
        for (const line of data.split("\n").filter(Boolean)) this.onHostFrame(JSON.parse(line) as Frame);
      },
      closeInput: () => {
        this.closedInput = true;
        if (this.exitOnClose) queueMicrotask(() => this.exit(0));
      },
      kill: (signal) => {
        this.killed.push(signal);
        if (signal === "SIGTERM" && this.ignoreSigterm) return;
        queueMicrotask(() => this.exit(null, signal));
      },
    };
  }

  attach(handlers: SidecarProcessHandlers): void {
    this.handlers = handlers;
    if (this.autoHello) queueMicrotask(() => this.sidecarHello());
  }

  sidecarHello(): void {
    this.send({
      v: 1,
      t: "hello",
      from: "sidecar",
      protocol: "ravi.whatsapp.transport",
      versions: this.helloVersions,
      build: { sidecar: "0.1.0", whatsmeow: "v0" },
      features: [],
    });
  }

  send(frame: Frame | string): void {
    const line = typeof frame === "string" ? frame : JSON.stringify(frame);
    this.handlers.onStdout(Buffer.from(`${line}\n`));
  }

  event(ev: string, data: Frame, extra: Frame = {}): void {
    this.send({ v: 1, t: "evt", eventId: `e${this.written.length}-${ev}`, ev, at: 1, ack: false, data, ...extra });
  }

  exit(code: number | null, signal: string | null = null): void {
    this.handlers.onExit({ code, signal } satisfies SidecarExit);
  }

  frames(t: string): Frame[] {
    return this.written.filter((frame) => frame.t === t);
  }

  private onHostFrame(frame: Frame): void {
    this.written.push(frame);
    if (frame.t !== "req") return;
    const id = frame.id as string;
    const op = frame.op as string;
    try {
      const result = this.respond(op, (frame.args as Frame) ?? {});
      if (result) queueMicrotask(() => this.send({ v: 1, t: "res", id, op, ok: true, result }));
    } catch (error) {
      if (!(error instanceof WhatsAppTransportError)) throw error;
      const body = { code: error.code, message: error.message, retryable: error.retryable };
      queueMicrotask(() => this.send({ v: 1, t: "res", id, op, ok: false, error: body }));
    }
  }
}

class ManualTimers implements SidecarTimers {
  private now = 0;
  private seq = 0;
  private readonly tasks = new Map<number, { at: number; run: () => void }>();

  setTimeout(callback: () => void, ms: number): unknown {
    const id = ++this.seq;
    this.tasks.set(id, { at: this.now + ms, run: callback });
    return id;
  }

  clearTimeout(handle: unknown): void {
    this.tasks.delete(handle as number);
  }

  get pending(): number {
    return this.tasks.size;
  }

  async advance(ms: number): Promise<void> {
    const target = this.now + ms;
    for (;;) {
      const due = [...this.tasks.entries()]
        .filter(([, task]) => task.at <= target)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      this.tasks.delete(due[0]);
      this.now = due[1].at;
      due[1].run();
      await settle();
    }
    this.now = target;
    await settle();
  }
}

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

interface Harness {
  readonly transport: SidecarTransport;
  readonly children: FakeChild[];
  readonly timers: ManualTimers;
  child(index?: number): FakeChild;
}

function harness(
  options: {
    binaryExists?: boolean;
    backoff?: { initialMs: number; maxMs: number };
    configure?: (child: FakeChild) => void;
  } = {},
): Harness {
  const children: FakeChild[] = [];
  const timers = new ManualTimers();
  const clock = 0;
  const spawn: SidecarSpawner = (spec, handlers) => {
    const child = new FakeChild(spec);
    options.configure?.(child);
    children.push(child);
    child.attach(handlers);
    return child.proc;
  };
  const transport = new SidecarTransport({
    binaryPath: "/fake/ravi-whatsapp-sidecar",
    args: ["--device-db", "/fake/state/channels/whatsapp/main/device.db"],
    env: { PATH: "/usr/bin", HOME: "/home/ravi", RAVI_CONTEXT_KEY: "secret", NATS_URL: "nats://x" },
    spawn,
    fileExists: () => options.binaryExists ?? true,
    now: () => clock,
    timers,
    backoff: {
      initialMs: options.backoff?.initialMs ?? 1_000,
      maxMs: options.backoff?.maxMs ?? 4_000,
      factor: 2,
      stableAfterMs: 60_000,
    },
    helloTimeoutMs: 5_000,
    requestTimeoutMs: 10_000,
    stopGraceMs: 3_000,
    label: "main",
  });
  void clock;
  return {
    transport,
    children,
    timers,
    child: (index = children.length - 1) => children[index]!,
  };
}

describe("SidecarTransport handshake", () => {
  it("answers the sidecar hello with the version it picked, then connects", async () => {
    const h = harness({
      configure: (child) => (child.respond = (op) => (op === "connect" ? { state: "connected" } : {})),
    });
    await h.transport.start();

    const child = h.child();
    expect(child.frames("hello")).toEqual([
      { v: 1, t: "hello", from: "host", protocol: "ravi.whatsapp.transport", version: 1 },
    ]);
    expect(child.frames("req").map((frame) => frame.op)).toEqual(["connect"]);
    expect(h.transport.snapshot()).toMatchObject({
      phase: "running",
      connection: "connected",
      sidecarVersion: "0.1.0",
    });
  });

  it("starts the child with the device database argument and an allowlisted environment", async () => {
    const h = harness();
    await h.transport.start();

    expect(h.child().spec.args).toEqual(["--device-db", "/fake/state/channels/whatsapp/main/device.db"]);
    expect(h.child().spec.env).toEqual({ PATH: "/usr/bin", HOME: "/home/ravi" });
  });

  it("fails for good, without a restart loop, when the sidecar speaks no version in common", async () => {
    const h = harness({ configure: (child) => (child.helloVersions = [2]) });

    await expect(h.transport.start()).rejects.toMatchObject({ code: "protocol_version", retryable: false });
    expect(h.transport.snapshot()).toMatchObject({ phase: "failed", reason: "protocol_version" });
    await h.timers.advance(120_000);
    expect(h.children).toHaveLength(1);
  });

  it("treats exit code 78 after the handshake as a permanent protocol mismatch", async () => {
    const h = harness();
    await h.transport.start();

    h.child().exit(78);
    await settle();

    expect(h.transport.snapshot()).toMatchObject({ phase: "failed", reason: "protocol_version" });
    await h.timers.advance(120_000);
    expect(h.children).toHaveLength(1);
  });

  it("treats exit code 75 as another process holding the device database, for good and by name", async () => {
    const h = harness();
    await h.transport.start();

    h.child().exit(75);
    await settle();

    expect(h.transport.snapshot()).toMatchObject({ phase: "failed", reason: "device_locked" });
    await h.timers.advance(120_000);
    expect(h.children).toHaveLength(1);
  });

  it("names device_locked when the sidecar exits with 75 before the handshake finishes", async () => {
    const h = harness({ configure: (child) => (child.autoHello = false) });

    const started = h.transport.start();
    const outcome = started.then(
      () => undefined,
      (error: unknown) => error,
    );
    await settle();
    h.child().exit(75);

    expect(await outcome).toMatchObject({ code: "device_locked", retryable: false });
    expect(h.transport.snapshot()).toMatchObject({ phase: "failed", reason: "device_locked" });
    await h.timers.advance(120_000);
    expect(h.children).toHaveLength(1);
  });

  it("fails for good when the binary is not installed", async () => {
    const h = harness({ binaryExists: false });

    await expect(h.transport.start()).rejects.toMatchObject({ code: "sidecar_not_found" });
    expect(h.children).toHaveLength(0);
    expect(h.transport.snapshot()).toMatchObject({ phase: "failed", reason: "sidecar_not_found" });
  });

  it("fails for good when the first line is not a frame (not our sidecar)", async () => {
    const h = harness({
      configure: (child) => {
        child.autoHello = false;
        queueMicrotask(() => queueMicrotask(() => child.send("this is not json")));
      },
    });

    await expect(h.transport.start()).rejects.toMatchObject({ code: "protocol_violation" });
    expect(h.transport.snapshot().phase).toBe("failed");
  });

  it("retries with backoff when the sidecar never says hello", async () => {
    const h = harness({ configure: (child) => (child.autoHello = false) });
    const started = h.transport.start();
    await settle();
    await h.timers.advance(5_000);
    await started;

    expect(h.transport.snapshot().phase).toBe("restarting");
    expect(h.child(0).killed).toEqual(["SIGTERM"]);
    await h.timers.advance(1_000);
    expect(h.children).toHaveLength(2);
    expect(h.transport.snapshot().restartCount).toBe(1);
  });

  it("waits for a stuck old process to leave before launching again on the same device database", async () => {
    const h = harness({
      configure: (child) => {
        child.autoHello = false;
        child.ignoreSigterm = true;
      },
    });
    const started = h.transport.start();
    await settle();
    await h.timers.advance(5_000); // hello timeout: SIGTERM goes out, the process ignores it
    expect(h.child(0).killed).toEqual(["SIGTERM"]);

    await h.timers.advance(1_500); // the 1 s restart backoff has passed, but the old process is still alive
    expect(h.children).toHaveLength(1);

    await h.timers.advance(500); // 2 s of grace spent: SIGKILL
    await started;
    expect(h.child(0).killed).toEqual(["SIGTERM", "SIGKILL"]);
    expect(h.children).toHaveLength(1);

    await h.timers.advance(1_000); // only now does the restart backoff run out
    expect(h.children).toHaveLength(2);
  });

  it("terminates a stuck process that sent garbage before hello, and fails for good", async () => {
    const h = harness({
      configure: (child) => {
        child.autoHello = false;
        child.ignoreSigterm = true;
        queueMicrotask(() => queueMicrotask(() => child.send("this is not json")));
      },
    });

    const started = h.transport.start().catch((e) => e);
    await settle();
    expect(h.child(0).killed).toEqual(["SIGTERM"]);
    await h.timers.advance(2_000);

    expect(await started).toMatchObject({ code: "protocol_violation", retryable: false });
    expect(h.child(0).killed).toEqual(["SIGTERM", "SIGKILL"]);
    expect(h.transport.snapshot()).toMatchObject({ phase: "failed", reason: "protocol_violation" });
  });

  it("reports a number that was never paired as logged out, not as a failure", async () => {
    const h = harness({
      configure: (child) =>
        (child.respond = (op) => {
          if (op === "connect") throw new WhatsAppTransportError("not_paired", "pair first", false);
          return {};
        }),
    });
    await h.transport.start();

    expect(h.transport.snapshot()).toMatchObject({ phase: "running", connection: "logged_out", reason: "not_paired" });
  });
});

describe("SidecarTransport requests", () => {
  it("correlates responses by id, even when they arrive out of order", async () => {
    const answers = new Map<string, () => void>();
    const h = harness({
      configure: (child) =>
        (child.respond = (op, args) => {
          if (op === "connect") return { state: "connected" };
          if (op === "sendText") {
            answers.set(args.to as string, () => {});
            return undefined;
          }
          return {};
        }),
    });
    await h.transport.start();
    const child = h.child();

    const first = h.transport.sendText({ to: "5511900000001@s.whatsapp.net", text: "um", clientId: "c1" });
    const second = h.transport.sendText({ to: "5511900000002@s.whatsapp.net", text: "dois", clientId: "c2" });
    await settle();
    const [r1, r2] = child.frames("req").filter((frame) => frame.op === "sendText");
    child.send({ v: 1, t: "res", id: r2!.id, op: "sendText", ok: true, result: { messageId: "B", timestamp: 2 } });
    child.send({ v: 1, t: "res", id: r1!.id, op: "sendText", ok: true, result: { messageId: "A", timestamp: 1 } });

    expect(await first).toEqual({ messageId: "A", timestamp: 1 });
    expect(await second).toEqual({ messageId: "B", timestamp: 2 });
    expect(r1!.args).toEqual({ to: "5511900000001@s.whatsapp.net", text: "um", clientId: "c1" });
  });

  it("surfaces a sidecar error as a typed error and treats rate_limited as retryable even if the frame says no", async () => {
    const h = harness({
      configure: (child) =>
        (child.respond = (op) => {
          if (op === "sendText") throw new WhatsAppTransportError("rate_limited", "full", false);
          return { state: "connected" };
        }),
    });
    await h.transport.start();

    const error = await h.transport.sendText({ to: "5511900000001@s.whatsapp.net", text: "oi" }).catch((e) => e);
    expect(error).toBeInstanceOf(WhatsAppTransportError);
    expect(error).toMatchObject({ code: "rate_limited", retryable: true });
  });

  it("times out a request that is never answered with a retryable error", async () => {
    const h = harness({
      configure: (child) => (child.respond = (op) => (op === "connect" ? { state: "connected" } : undefined)),
    });
    await h.transport.start();

    const pending = h.transport.status().catch((e) => e);
    await settle();
    await h.timers.advance(10_000);

    expect(await pending).toMatchObject({ code: "request_timeout", retryable: true });
  });

  it("rejects requests with transport_unavailable while there is no running process", async () => {
    const h = harness();

    await expect(h.transport.sendText({ to: "5511900000001@s.whatsapp.net", text: "oi" })).rejects.toMatchObject({
      code: "transport_unavailable",
      retryable: true,
    });
  });
});

describe("SidecarTransport events and acks", () => {
  async function started() {
    const h = harness({
      configure: (child) => (child.respond = (op) => (op === "connect" ? { state: "connected" } : {})),
    });
    await h.transport.start();
    return h;
  }
  const messageEvent = { ack: true, key: "message:chat:1" };

  it("acks accepted when a handler explicitly accepts", async () => {
    const h = await started();
    const seen: unknown[] = [];
    h.transport.onEvent((event) => {
      seen.push([event.name, event.key, event.ack]);
      return acceptEvent();
    });

    h.child().event("message", { chat: "c" }, messageEvent);
    await settle();

    expect(seen).toEqual([["message", "message:chat:1", true]]);
    expect(h.child().frames("ack")).toEqual([{ v: 1, t: "ack", eventId: expect.any(String), status: "accepted" }]);
  });

  it("answers retry, not accepted, when the only handler abstains (returns nothing)", async () => {
    const h = await started();
    const seen: string[] = [];
    h.transport.onEvent((event) => {
      seen.push(event.name);
    });

    h.child().event("message", { chat: "c" }, messageEvent);
    await settle();

    expect(seen).toEqual(["message"]);
    expect(h.child().frames("ack")).toMatchObject([{ status: "retry", reason: "no_handler" }]);
  });

  it("accepts when an auxiliary handler abstains and another one explicitly accepts", async () => {
    const h = await started();
    h.transport.onEvent(() => undefined);
    h.transport.onEvent(() => acceptEvent());

    h.child().event("message", { chat: "c" }, messageEvent);
    await settle();

    expect(h.child().frames("ack")).toMatchObject([{ status: "accepted" }]);
  });

  it("answers retry, not accepted, when no handler is registered", async () => {
    const h = await started();

    h.child().event("message", { chat: "c" }, messageEvent);
    await settle();

    expect(h.child().frames("ack")).toMatchObject([{ status: "retry", reason: "no_handler" }]);
  });

  it("answers retry when the handler throws: a failure is never a refusal", async () => {
    const h = await started();
    h.transport.onEvent(() => {
      throw new Error("database is busy");
    });

    h.child().event("message", { chat: "c" }, messageEvent);
    await settle();

    expect(h.child().frames("ack")).toMatchObject([{ status: "retry", reason: "handler_error" }]);
  });

  it("answers rejected only when the handler refuses by policy, and carries the reason", async () => {
    const h = await started();
    h.transport.onEvent(() => rejectEventByPolicy("sender blocked by policy"));

    h.child().event("message", { chat: "c" }, messageEvent);
    await settle();

    expect(h.child().frames("ack")).toMatchObject([{ status: "rejected", reason: "sender blocked by policy" }]);
  });

  it("lets a retry win over an acceptance when two handlers disagree", async () => {
    const h = await started();
    h.transport.onEvent(() => acceptEvent());
    h.transport.onEvent(() => retryEvent("nats_down"));

    h.child().event("message", { chat: "c" }, messageEvent);
    await settle();

    expect(h.child().frames("ack")).toMatchObject([{ status: "retry", reason: "nats_down" }]);
  });

  it("sends no ack for events that do not ask for one, and still delivers them", async () => {
    const h = await started();
    const seen: string[] = [];
    h.transport.onEvent((event) => {
      seen.push(event.name);
    });

    h.child().event("presence", { chat: "c", from: "x", state: "composing" });
    await settle();

    expect(seen).toEqual(["presence"]);
    expect(h.child().frames("ack")).toHaveLength(0);
  });

  it("treats a connection state outside the protocol as reconnecting with a stable reason", async () => {
    const h = await started();

    h.child().event("connection", { state: "hibernating", reason: "free text from a newer sidecar" });
    await settle();

    expect(h.transport.snapshot()).toMatchObject({ connection: "reconnecting", reason: "unknown_connection_state" });
    expect(h.transport.snapshot().connectedAt).toBeUndefined();

    h.child().event("connection", { state: "connected" });
    await settle();
    expect(h.transport.snapshot()).toMatchObject({ connection: "connected" });
    expect(h.transport.snapshot().reason).toBeUndefined();
  });

  it("treats an unknown state in the answer to connect the same way", async () => {
    const h = harness({
      configure: (child) => (child.respond = (op) => (op === "connect" ? { state: "hibernating" } : {})),
    });
    await h.transport.start();

    expect(h.transport.snapshot()).toMatchObject({ connection: "reconnecting", reason: "unknown_connection_state" });
  });

  it("follows connection events and undecryptable counters in the snapshot", async () => {
    const h = await started();

    h.child().event("connection", { state: "reconnecting", reason: "network" });
    h.child().event("undecryptable", { chat: "c", counters: { lastHour: 3, total: 9 } }, { ack: true });
    await settle();

    expect(h.transport.snapshot()).toMatchObject({
      connection: "reconnecting",
      reason: "network",
      undecryptable: { lastHour: 3, total: 9 },
    });
  });

  it("does not write an ack after the transport was stopped", async () => {
    const h = await started();
    let release!: () => void;
    h.transport.onEvent(
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );
    h.child().event("message", { chat: "c" }, messageEvent);
    await settle();

    const stopped = h.transport.stop();
    await settle();
    release();
    await stopped;
    await settle();

    expect(h.child().frames("ack")).toHaveLength(0);
  });
});

describe("SidecarTransport supervision", () => {
  it("restarts a crashed sidecar with backoff and reconnects", async () => {
    const h = harness({
      configure: (child) => (child.respond = (op) => (op === "connect" ? { state: "connected" } : {})),
    });
    await h.transport.start();

    h.child().exit(1);
    await settle();
    expect(h.transport.snapshot()).toMatchObject({ phase: "restarting", connection: "disconnected" });

    await h.timers.advance(999);
    expect(h.children).toHaveLength(1);
    await h.timers.advance(1);
    expect(h.children).toHaveLength(2);
    expect(h.transport.snapshot()).toMatchObject({ phase: "running", connection: "connected", restartCount: 1 });
  });

  it("doubles the delay on each consecutive crash, up to the maximum", async () => {
    const h = harness({ configure: (child) => (child.autoHello = false), backoff: { initialMs: 1_000, maxMs: 4_000 } });
    const started = h.transport.start();
    await settle();
    await h.timers.advance(5_000); // hello timeout of the first launch
    await started;

    for (const expected of [1_000, 2_000, 4_000, 4_000]) {
      const before = h.children.length;
      await h.timers.advance(expected - 1);
      expect(h.children).toHaveLength(before);
      await h.timers.advance(1);
      expect(h.children).toHaveLength(before + 1);
      await h.timers.advance(5_000); // the new launch also gets no hello
    }
  });

  it("rejects requests in flight with a retryable process_exited when the sidecar dies", async () => {
    const h = harness({
      configure: (child) => (child.respond = (op) => (op === "connect" ? { state: "connected" } : undefined)),
    });
    await h.transport.start();

    const pending = h.transport
      .sendText({ to: "5511900000001@s.whatsapp.net", text: "oi", clientId: "c1" })
      .catch((e) => e);
    await settle();
    h.child().exit(137);

    expect(await pending).toMatchObject({ code: "process_exited", retryable: true });
  });

  it("stops by closing stdin and waiting for the exit, without signals", async () => {
    const h = harness();
    await h.transport.start();

    await h.transport.stop();

    expect(h.child().closedInput).toBe(true);
    expect(h.child().killed).toEqual([]);
    expect(h.transport.snapshot().phase).toBe("stopped");
    await h.timers.advance(120_000);
    expect(h.children).toHaveLength(1);
  });

  it("escalates to SIGTERM and then SIGKILL when the sidecar ignores the close", async () => {
    const h = harness({ configure: (child) => (child.exitOnClose = false) });
    await h.transport.start();
    // A signal that is ignored: the fake only exits on SIGKILL.
    const child = h.child();
    child.proc.kill = (signal) => {
      child.killed.push(signal);
      if (signal === "SIGKILL") queueMicrotask(() => child.exit(null, signal));
    };

    const stopped = h.transport.stop();
    await settle();
    await h.timers.advance(3_000);
    expect(child.killed).toEqual(["SIGTERM"]);
    await h.timers.advance(2_000);
    await stopped;

    expect(child.killed).toEqual(["SIGTERM", "SIGKILL"]);
    expect(h.transport.snapshot().phase).toBe("stopped");
  });

  it("does not restart after a stop, even if the process dies afterwards", async () => {
    const h = harness();
    await h.transport.start();
    await h.transport.stop();

    h.child().exit(1);
    await h.timers.advance(120_000);

    expect(h.children).toHaveLength(1);
    expect(h.transport.snapshot().phase).toBe("stopped");
  });

  it("is safe to stop before it ever started", async () => {
    const h = harness();

    await h.transport.stop();

    expect(h.transport.snapshot().phase).toBe("stopped");
    expect(h.children).toHaveLength(0);
  });
});

describe("SidecarTransport with the production spawner", () => {
  function realTransport(binaryPath: string): SidecarTransport {
    return new SidecarTransport({
      binaryPath,
      args: [],
      // The binary check is skipped on purpose: the failure under test comes from the real `spawn` error event.
      fileExists: () => true,
      helloTimeoutMs: 5_000,
      requestTimeoutMs: 5_000,
      stopGraceMs: 500,
      label: "real",
    });
  }

  it.each([
    ["a binary that does not exist", (dir: string) => join(dir, "missing-sidecar")],
    [
      "a file without the execute bit",
      (dir: string) => {
        const file = join(dir, "not-executable");
        writeFileSync(file, "#!/bin/sh\n");
        chmodSync(file, 0o644);
        return file;
      },
    ],
  ])("names %s sidecar_not_found, for good, with no path in it", async (_label, makePath) => {
    const dir = mkdtempSync(join(tmpdir(), "ravi-sidecar-real-"));
    try {
      const path = makePath(dir);
      const transport = realTransport(path);
      const failure = await transport.start().then(
        () => null,
        (error: unknown) => error,
      );
      expect(failure).toMatchObject({ code: "sidecar_not_found", retryable: false });
      expect(JSON.stringify(transport.snapshot())).not.toContain(dir);
      expect(transport.snapshot()).toMatchObject({ phase: "failed", reason: "sidecar_not_found" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
