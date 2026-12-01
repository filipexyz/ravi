import { existsSync } from "node:fs";
import { logger } from "../../../utils/logger.js";
import {
  TRANSPORT_CONNECTION_STATES,
  TRANSPORT_PROTOCOL,
  TRANSPORT_PROTOCOL_VERSION,
  transportSendMediaProblem,
  type TransportConnectionState,
  type TransportEvent,
  type TransportHostHello,
  type TransportSidecarHello,
  type TransportRequestOp,
} from "../protocol/transport.v1.js";
import { TransportEventHub } from "./events.js";
import { encodeFrame, JsonLineFramer, parseFrame, type SidecarFrame } from "./framing.js";
import {
  transportErrorFromFrame,
  WhatsAppTransportError,
  type DeleteMessageArgs,
  type DownloadMediaArgs,
  type DownloadMediaResult,
  type EditMessageArgs,
  type GroupAdminArgs,
  type GroupAdminResult,
  type GroupInfoResult,
  type MarkReadArgs,
  type PairArgs,
  type SendMediaArgs,
  type SendReactionArgs,
  type SendTextArgs,
  type SentResult,
  type SetTypingArgs,
  type TransportStatusResult,
  type WhatsAppEventHandler,
  type WhatsAppTransport,
  type WhatsAppTransportPhase,
  type WhatsAppTransportSnapshot,
} from "./port.js";
import {
  sidecarChildEnv,
  spawnSidecarProcess,
  type SidecarExit,
  type SidecarProcess,
  type SidecarSpawner,
} from "./sidecar-process.js";

const log = logger.child("channels:whatsapp:sidecar");

/** The sidecar exits with this code when the host and the sidecar do not agree on a protocol version. */
const EXIT_CONFIG = 78;

/** The sidecar exits with this code when another process already holds the account's device database (`flock`). */
const EXIT_DEVICE_LOCKED = 75;

export interface SidecarBackoff {
  readonly initialMs: number;
  readonly maxMs: number;
  readonly factor: number;
  /** A process that stayed up this long before dying starts the backoff over. */
  readonly stableAfterMs: number;
}

export interface SidecarTimers {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface SidecarTransportOptions {
  readonly binaryPath: string;
  /** Arguments after the binary, for example `["--device-db", "<path>"]`. */
  readonly args: readonly string[];
  /** Environment to take the child's allowlisted variables from. Default `process.env`. */
  readonly env?: NodeJS.ProcessEnv;
  readonly spawn?: SidecarSpawner;
  readonly fileExists?: (path: string) => boolean;
  readonly now?: () => number;
  readonly timers?: SidecarTimers;
  /** How long to wait for the sidecar's `hello` after launching it. */
  readonly helloTimeoutMs?: number;
  readonly requestTimeoutMs?: number;
  /** How long to wait for the sidecar to exit after closing its stdin, before SIGTERM. */
  readonly stopGraceMs?: number;
  readonly backoff?: Partial<SidecarBackoff>;
  /** Send `connect` right after the handshake. Default true. */
  readonly autoConnect?: boolean;
  /** Name for logs (the channel instance). Never a phone number. */
  readonly label?: string;
}

const DEFAULT_BACKOFF: SidecarBackoff = { initialMs: 1_000, maxMs: 60_000, factor: 2, stableAfterMs: 60_000 };

const defaultTimers: SidecarTimers = {
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  // The promise may settle with nobody waiting (a stop while launching); that is not an unhandled rejection.
  // no-cause: The promise may settle with nobody waiting (a stop while launching); each waiter sees the rejection itself.
  promise.catch(() => {});
  return { promise, resolve, reject };
}

interface PendingRequest {
  readonly op: TransportRequestOp;
  readonly resolve: (value: Record<string, unknown>) => void;
  readonly reject: (error: WhatsAppTransportError) => void;
  readonly timer: unknown;
}

interface Session {
  readonly id: number;
  /** Replaced right after `spawn` returns; the handlers may run before that, so they never rely on it being the real one. */
  proc: SidecarProcess;
  readonly framer: JsonLineFramer;
  readonly pending: Map<string, PendingRequest>;
  readonly handshake: Deferred<void>;
  readonly exited: Deferred<SidecarExit>;
  readonly launchedAt: number;
  helloSeen: boolean;
  ready: boolean;
  closing: boolean;
  exitedFlag: boolean;
  requestSeq: number;
  /** Set when this process can never work with this host (version mismatch, not the sidecar). */
  permanent?: WhatsAppTransportError;
}

const KNOWN_CONNECTION_STATES: ReadonlySet<string> = new Set(TRANSPORT_CONNECTION_STATES);

/** Stable reason when the sidecar reports a connection state this host does not know (a newer sidecar). */
const UNKNOWN_CONNECTION_STATE = "unknown_connection_state";

function isConnectionState(value: unknown): value is TransportConnectionState {
  return typeof value === "string" && KNOWN_CONNECTION_STATES.has(value);
}

const NOOP_PROCESS: SidecarProcess = { pid: undefined, write() {}, closeInput() {}, kill() {} };

/** Failures a restart cannot fix. Everything else is retried with backoff. */
const PERMANENT_CODES = new Set([
  "protocol_version",
  "protocol_violation",
  "sidecar_not_found",
  "sidecar_binary_not_found",
  "sidecar_not_executable",
  "unsupported_platform",
  "device_locked",
]);

/**
 * `ravi.whatsapp.transport` v1 client: runs the Go sidecar as a child process and speaks JSON Lines over its stdio.
 * It owns the process lifecycle (launch, handshake, restart with backoff, clean stop) and the request/response and
 * event/ack bookkeeping. WhatsApp semantics stay out of it; it moves frames.
 *
 * Rules it enforces:
 * - an event that needs an ack gets exactly one `ack` frame, from the handlers' outcome (see `TransportEventHub`);
 * - a request that cannot be answered (process gone, timeout, stop) rejects with a typed, retryable error;
 * - a version mismatch or a missing binary is permanent: no restart loop;
 * - the child gets an allowlisted environment, never the runner's.
 */
export class SidecarTransport implements WhatsAppTransport {
  private readonly hub = new TransportEventHub();
  private readonly spawnProcess: SidecarSpawner;
  private readonly fileExists: (path: string) => boolean;
  private readonly now: () => number;
  private readonly timers: SidecarTimers;
  private readonly helloTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly stopGraceMs: number;
  private readonly backoff: SidecarBackoff;
  private readonly autoConnect: boolean;
  private readonly label: string;

  private desired: "running" | "stopped" = "stopped";
  private phase: WhatsAppTransportPhase = "stopped";
  private connection: TransportConnectionState = "disconnected";
  private reason: string | undefined;
  private connectedAt: number | undefined;
  private lastEventAt: number | undefined;
  private restartCount = 0;
  private undecryptable: { lastHour: number; total: number } | undefined;
  private sidecarVersion: string | undefined;
  private session: Session | null = null;
  private sessionSeq = 0;
  private consecutiveFailures = 0;
  private restartTimer: unknown;
  private startPromise: Promise<void> | null = null;

  constructor(private readonly options: SidecarTransportOptions) {
    this.spawnProcess = options.spawn ?? spawnSidecarProcess;
    this.fileExists = options.fileExists ?? existsSync;
    this.now = options.now ?? Date.now;
    this.timers = options.timers ?? defaultTimers;
    this.helloTimeoutMs = options.helloTimeoutMs ?? 10_000;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
    this.stopGraceMs = options.stopGraceMs ?? 5_000;
    this.backoff = { ...DEFAULT_BACKOFF, ...options.backoff };
    this.autoConnect = options.autoConnect ?? true;
    this.label = options.label ?? "whatsapp";
  }

  // --- lifecycle ---------------------------------------------------------------------------------------------------

  start(): Promise<void> {
    if (this.startPromise) return this.startPromise;
    this.desired = "running";
    this.phase = "starting";
    this.reason = undefined;
    this.startPromise = this.firstLaunch();
    return this.startPromise;
  }

  private async firstLaunch(): Promise<void> {
    try {
      await this.launch();
    } catch (error) {
      if (this.desired !== "running") return;
      const failure = toTransportError(error);
      if (PERMANENT_CODES.has(failure.code)) {
        this.fail(failure);
        throw failure;
      }
      log.warn("WhatsApp sidecar did not come up; it will be retried", { instance: this.label, code: failure.code });
      this.scheduleRestart();
    }
  }

  async stop(): Promise<void> {
    this.desired = "stopped";
    if (this.restartTimer !== undefined) {
      this.timers.clearTimeout(this.restartTimer);
      this.restartTimer = undefined;
    }
    const session = this.session;
    this.startPromise = null;
    if (!session) {
      if (this.phase !== "failed") this.phase = "stopped";
      this.markDisconnected();
      return;
    }
    session.closing = true;
    this.rejectPending(session, new WhatsAppTransportError("transport_stopped", "the transport was stopped", false));
    session.proc.closeInput();
    if (!(await this.waitForExit(session, this.stopGraceMs))) {
      session.proc.kill("SIGTERM");
      if (!(await this.waitForExit(session, 2_000))) {
        session.proc.kill("SIGKILL");
        await this.waitForExit(session, 1_000);
      }
    }
    if (this.session === session) this.session = null;
    this.phase = "stopped";
    this.markDisconnected();
  }

  snapshot(): WhatsAppTransportSnapshot {
    return {
      phase: this.phase,
      connection: this.connection,
      ...(this.reason ? { reason: this.reason } : {}),
      ...(this.connectedAt !== undefined ? { connectedAt: this.connectedAt } : {}),
      ...(this.lastEventAt !== undefined ? { lastEventAt: this.lastEventAt } : {}),
      restartCount: this.restartCount,
      ...(this.undecryptable ? { undecryptable: { ...this.undecryptable } } : {}),
      ...(this.sidecarVersion ? { sidecarVersion: this.sidecarVersion } : {}),
    };
  }

  onEvent(handler: WhatsAppEventHandler): () => void {
    return this.hub.add(handler);
  }

  private fail(error: WhatsAppTransportError): void {
    this.phase = "failed";
    this.reason = error.code;
    this.markDisconnected();
  }

  private markDisconnected(): void {
    this.connection = "disconnected";
    this.connectedAt = undefined;
  }

  private async waitForExit(session: Session, ms: number): Promise<boolean> {
    if (session.exitedFlag) return true;
    let timer: unknown;
    const timeout = new Promise<false>((resolve) => {
      timer = this.timers.setTimeout(() => resolve(false), ms);
    });
    const exited = session.exited.promise.then(() => true as const);
    try {
      return await Promise.race([exited, timeout]);
    } finally {
      this.timers.clearTimeout(timer);
    }
  }

  // --- launching and supervising -----------------------------------------------------------------------------------

  private async launch(): Promise<void> {
    if (!this.fileExists(this.options.binaryPath)) {
      throw new WhatsAppTransportError("sidecar_not_found", "the WhatsApp sidecar binary is not installed", false);
    }
    const session = this.openSession();
    this.session = session;
    let helloTimer: unknown;
    const helloTimeout = new Promise<never>((_, reject) => {
      helloTimer = this.timers.setTimeout(
        () => reject(new WhatsAppTransportError("timeout", "the sidecar did not say hello in time", true)),
        this.helloTimeoutMs,
      );
    });
    try {
      await Promise.race([session.handshake.promise, helloTimeout]);
    } catch (error) {
      // The next launch (after the backoff) opens the same `device.db`: the old process must be gone first, or two
      // whatsmeow instances fight over one SQLite store and knock each other out of the WhatsApp session.
      await this.terminateSession(session);
      throw error;
    } finally {
      this.timers.clearTimeout(helloTimer);
    }
    if (this.desired !== "running") {
      this.killSession(session);
      return;
    }
    session.ready = true;
    this.phase = "running";
    this.reason = undefined;
    if (this.autoConnect) await this.connectAfterHandshake(session);
  }

  private async connectAfterHandshake(session: Session): Promise<void> {
    try {
      const result = await this.send(session, "connect", {});
      this.applyConnectionState(result.state, undefined);
    } catch (error) {
      // If the process died meanwhile, `onExit` owns the restart.
      if (session.exitedFlag) return;
      const failure = toTransportError(error);
      if (failure.code === "not_paired") {
        // A number that was never paired (or was logged out) waits for the operator; that is not a transport failure.
        this.connection = "logged_out";
        this.reason = "not_paired";
        return;
      }
      log.warn("WhatsApp sidecar refused to connect", { instance: this.label, code: failure.code });
      this.reason = failure.code;
    }
  }

  private openSession(): Session {
    const id = ++this.sessionSeq;
    const framer = new JsonLineFramer();
    const session: Session = {
      id,
      framer,
      pending: new Map(),
      handshake: deferred<void>(),
      exited: deferred<SidecarExit>(),
      launchedAt: this.now(),
      helloSeen: false,
      ready: false,
      closing: false,
      exitedFlag: false,
      requestSeq: 0,
      proc: NOOP_PROCESS,
    };
    const handlers = {
      onStdout: (chunk: Uint8Array) => this.onStdout(session, chunk),
      onStderr: (chunk: Uint8Array) => this.onStderr(chunk),
      onExit: (exit: SidecarExit) => this.onExit(session, exit),
      onError: (error: Error) => this.onProcessError(session, error),
    };
    try {
      session.proc = this.spawnProcess(
        {
          command: this.options.binaryPath,
          args: this.options.args,
          env: sidecarChildEnv(this.options.env ?? process.env),
        },
        handlers,
      );
    } catch (error) {
      session.exitedFlag = true;
      session.exited.resolve({ code: null, signal: null });
      throw spawnFailure(error);
    }
    return session;
  }

  private killSession(session: Session): void {
    session.closing = true;
    if (!session.exitedFlag) session.proc.kill("SIGTERM");
  }

  /** SIGTERM, then SIGKILL if it does not leave, and wait for the exit (the same escalation as `stop()`). */
  private async terminateSession(session: Session): Promise<void> {
    // `closing` means a SIGTERM already went out (a protocol violation, a version mismatch) or `stop()` owns the exit.
    if (!session.closing) this.killSession(session);
    if (session.exitedFlag) return;
    if (await this.waitForExit(session, 2_000)) return;
    session.proc.kill("SIGKILL");
    await this.waitForExit(session, 1_000);
  }

  private onProcessError(session: Session, error: Error): void {
    const code = (error as NodeJS.ErrnoException).code;
    const permanent = code === "ENOENT" || code === "EACCES" || code === "ENOEXEC";
    log.warn("WhatsApp sidecar process error", { instance: this.label, code: code ?? error.name });
    if (permanent) {
      session.permanent = new WhatsAppTransportError(
        "sidecar_not_found",
        "the WhatsApp sidecar cannot be executed",
        false,
      );
    }
    // A failed spawn may never emit `exit`; make sure the handshake and the supervisor see it.
    this.onExit(session, { code: null, signal: null });
  }

  private onExit(session: Session, exit: SidecarExit): void {
    if (session.exitedFlag) return;
    session.exitedFlag = true;
    session.exited.resolve(exit);
    if (exit.code === EXIT_DEVICE_LOCKED && !session.permanent) {
      // Two runners on one account: a restart cannot fix it and each attempt would fight the other for the database.
      session.permanent = new WhatsAppTransportError(
        "device_locked",
        "another process holds this account's device database",
        false,
      );
    }
    if (exit.code === EXIT_CONFIG && !session.permanent) {
      session.permanent = new WhatsAppTransportError(
        "protocol_version",
        "the sidecar and the host disagree on the protocol",
        false,
      );
    }
    session.handshake.reject(
      session.permanent ??
        new WhatsAppTransportError("process_exited", "the sidecar exited before the handshake", true),
    );
    this.rejectPending(session, new WhatsAppTransportError("process_exited", "the sidecar process exited", true));
    if (this.session !== session) return;
    this.session = null;
    this.markDisconnected();
    if (this.desired !== "running" || session.closing) return;
    // A process that never finished the handshake belongs to the launch that opened it: that launch owns the retry.
    if (!session.ready) return;

    if (session.permanent) {
      this.fail(session.permanent);

      return;
    }
    if (this.now() - session.launchedAt >= this.backoff.stableAfterMs) this.consecutiveFailures = 0;
    log.warn("WhatsApp sidecar exited; restarting", { instance: this.label, code: exit.code, signal: exit.signal });
    this.scheduleRestart();
  }

  private scheduleRestart(): void {
    if (this.desired !== "running") return;
    this.phase = "restarting";
    const delay = Math.min(
      this.backoff.maxMs,
      this.backoff.initialMs * this.backoff.factor ** this.consecutiveFailures,
    );
    this.consecutiveFailures += 1;
    this.restartTimer = this.timers.setTimeout(() => {
      this.restartTimer = undefined;
      void this.relaunch();
    }, delay);
  }

  private async relaunch(): Promise<void> {
    if (this.desired !== "running") return;
    this.restartCount += 1;
    try {
      await this.launch();
    } catch (error) {
      if (this.desired !== "running") return;
      const failure = toTransportError(error);
      if (PERMANENT_CODES.has(failure.code)) {
        this.fail(failure);
        return;
      }
      log.warn("WhatsApp sidecar restart failed", { instance: this.label, code: failure.code });
      this.scheduleRestart();
    }
  }

  // --- frames ------------------------------------------------------------------------------------------------------

  private onStderr(chunk: Uint8Array): void {
    // The sidecar masks ids and never logs message text; still, keep only a bounded slice.
    const text = Buffer.from(chunk).toString("utf8").trim();
    if (text) log.debug("sidecar", { instance: this.label, line: text.slice(0, 300) });
  }

  private onStdout(session: Session, chunk: Uint8Array): void {
    const { lines, oversize } = session.framer.push(chunk);
    if (oversize > 0)
      log.warn("WhatsApp sidecar sent a line over the limit; dropped", { instance: this.label, oversize });
    for (const line of lines) {
      let frame: SidecarFrame;
      try {
        frame = parseFrame(line);
      } catch (error) {
        // no-cause: The parse failure is logged by its code; the rejected handshake carries a fixed protocol_violation because the frame text may hold message content.
        log.warn("WhatsApp sidecar sent a malformed line; dropped", {
          instance: this.label,
          code: toTransportError(error).code,
        });
        if (!session.ready) {
          session.permanent = new WhatsAppTransportError(
            "protocol_violation",
            "the first frames were not valid",
            false,
          );
          // Do not wait for an exit that a stuck process may never make: `launch` terminates it.
          session.handshake.reject(session.permanent);
          this.killSession(session);
        }
        continue;
      }
      this.onFrame(session, frame);
    }
  }

  private onFrame(session: Session, frame: SidecarFrame): void {
    switch (frame.t) {
      case "hello":
        this.onHello(session, frame);
        return;
      case "res": {
        const pending = session.pending.get(frame.id);
        if (!pending) return;
        session.pending.delete(frame.id);
        this.timers.clearTimeout(pending.timer);
        if (frame.ok) pending.resolve(frame.result);
        else pending.reject(transportErrorFromFrame(frame.error));
        return;
      }
      case "evt":
        this.handleEvent(session, frame).catch((error) => {
          log.warn("WhatsApp event handling failed", { instance: this.label, code: toTransportError(error).code });
        });
        return;
      case "fatal":
        log.warn("WhatsApp sidecar reported a fatal error", { instance: this.label, code: frame.error.code });
        if (frame.error.code === "protocol_version") {
          session.permanent = new WhatsAppTransportError(
            "protocol_version",
            "the sidecar refused the protocol version",
            false,
          );
        }
        return;
      default:
        return;
    }
  }

  private onHello(session: Session, hello: TransportSidecarHello): void {
    if (session.helloSeen) return;
    session.helloSeen = true;
    if (hello.protocol !== TRANSPORT_PROTOCOL || !hello.versions.includes(TRANSPORT_PROTOCOL_VERSION)) {
      session.permanent = new WhatsAppTransportError(
        "protocol_version",
        "no protocol version in common with the sidecar",
        false,
      );
      session.handshake.reject(session.permanent);
      this.killSession(session);
      return;
    }
    this.sidecarVersion = hello.build.sidecar;
    const reply: TransportHostHello = {
      v: 1,
      t: "hello",
      from: "host",
      protocol: TRANSPORT_PROTOCOL,
      version: TRANSPORT_PROTOCOL_VERSION,
    };
    session.proc.write(encodeFrame(reply));
    session.handshake.resolve();
  }

  private async handleEvent(session: Session, frame: TransportEvent): Promise<void> {
    this.lastEventAt = this.now();
    const data = frame.data;
    if (frame.ev === "connection") {
      this.applyConnectionState(data.state, data.reason);
    } else if (frame.ev === "undecryptable") {
      const counters = data.counters as { lastHour?: unknown; total?: unknown } | undefined;
      if (counters && typeof counters.lastHour === "number" && typeof counters.total === "number") {
        this.undecryptable = { lastHour: counters.lastHour, total: counters.total };
      }
    }
    const event = {
      eventId: frame.eventId,
      ...(frame.key ? { key: frame.key } : {}),
      name: frame.ev,
      at: frame.at,
      ack: frame.ack,
      data,
    };
    const outcome = await this.hub.dispatch(event);
    if (!frame.ack) return;
    if (session.closing || session.exitedFlag) return;
    try {
      session.proc.write(
        encodeFrame({
          v: 1,
          t: "ack",
          eventId: frame.eventId,
          status: outcome.status,
          ...("reason" in outcome && outcome.reason ? { reason: outcome.reason } : {}),
        }),
      );
    } catch (error) {
      log.warn("WhatsApp ack could not be written", { instance: this.label, code: toTransportError(error).code });
    }
  }

  /**
   * Records the connection state the sidecar reported. A state outside the protocol list (a newer sidecar) is never
   * trusted as one of ours: the link counts as `reconnecting` with the stable reason `unknown_connection_state`, so
   * health says something useful instead of a generic invalid state.
   */
  private applyConnectionState(state: unknown, reason: unknown): void {
    if (typeof state !== "string") return;
    if (!isConnectionState(state)) {
      log.warn("WhatsApp sidecar reported an unknown connection state", { instance: this.label });
      this.connection = "reconnecting";
      this.connectedAt = undefined;
      this.reason = UNKNOWN_CONNECTION_STATE;
      return;
    }
    this.connection = state;
    this.connectedAt = state === "connected" ? this.now() : undefined;
    if (typeof reason === "string") this.reason = reason;
    else if (this.reason === UNKNOWN_CONNECTION_STATE) this.reason = undefined;
  }

  // --- requests ----------------------------------------------------------------------------------------------------

  private send(
    session: Session,
    op: TransportRequestOp,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (session.exitedFlag) {
      return Promise.reject(new WhatsAppTransportError("process_exited", "the sidecar process exited", true));
    }
    const id = `h${++session.requestSeq}`;
    return new Promise((resolve, reject) => {
      const timer = this.timers.setTimeout(() => {
        session.pending.delete(id);
        reject(new WhatsAppTransportError("request_timeout", `${op} did not answer in time`, true));
      }, this.requestTimeoutMs);
      session.pending.set(id, { op, resolve, reject, timer });
      try {
        session.proc.write(encodeFrame({ v: 1, t: "req", id, op, args }));
      } catch (error) {
        session.pending.delete(id);
        this.timers.clearTimeout(timer);
        reject(toTransportError(error));
      }
    });
  }

  private rejectPending(session: Session, error: WhatsAppTransportError): void {
    for (const [id, pending] of session.pending) {
      this.timers.clearTimeout(pending.timer);
      pending.reject(error);
      session.pending.delete(id);
    }
  }

  private call<T>(op: TransportRequestOp, args: object): Promise<T> {
    const session = this.session;
    if (!session || !session.ready || this.phase !== "running") {
      return Promise.reject(
        new WhatsAppTransportError("transport_unavailable", `the WhatsApp transport is ${this.phase}`, true),
      );
    }
    return this.send(session, op, args as Record<string, unknown>) as Promise<T>;
  }

  connect(): Promise<{ state: TransportConnectionState }> {
    return this.call("connect", {});
  }
  pair(args: PairArgs): Promise<{ started: true }> {
    return this.call("pair", args);
  }
  logout(): Promise<Record<string, never>> {
    return this.call("logout", {});
  }
  status(): Promise<TransportStatusResult> {
    return this.call("status", {});
  }
  sendText(args: SendTextArgs): Promise<SentResult> {
    return this.call("sendText", args);
  }
  sendMedia(args: SendMediaArgs): Promise<SentResult> {
    // The codec refuses what the sidecar's validator refuses, without a round trip.
    const problem = transportSendMediaProblem(args);
    if (problem) return Promise.reject(new WhatsAppTransportError("invalid_args", problem, false));
    return this.call("sendMedia", args);
  }
  sendReaction(args: SendReactionArgs): Promise<SentResult> {
    return this.call("sendReaction", args);
  }
  editMessage(args: EditMessageArgs): Promise<SentResult> {
    return this.call("editMessage", args);
  }
  deleteMessage(args: DeleteMessageArgs): Promise<Record<string, never>> {
    return this.call("deleteMessage", args);
  }
  markRead(args: MarkReadArgs): Promise<Record<string, never>> {
    return this.call("markRead", args);
  }
  setTyping(args: SetTypingArgs): Promise<Record<string, never>> {
    return this.call("setTyping", args);
  }
  downloadMedia(args: DownloadMediaArgs): Promise<DownloadMediaResult> {
    return this.call("downloadMedia", args);
  }
  groupInfo(args: { group: string }): Promise<GroupInfoResult> {
    return this.call("groupInfo", args);
  }
  groupAdmin(args: GroupAdminArgs): Promise<GroupAdminResult> {
    return this.call("groupAdmin", args);
  }
}

function toTransportError(error: unknown): WhatsAppTransportError {
  if (error instanceof WhatsAppTransportError) return error;
  return new WhatsAppTransportError("internal", errorName(error), false);
}

/**
 * What a spawn that throws means for the host: a missing binary and one that cannot be executed are stable codes an
 * operator can act on; any other failure stays a restartable `process_exited`. Never the message or the path.
 */
function spawnFailure(error: unknown): WhatsAppTransportError {
  const code = typeof error === "object" && error !== null ? (error as NodeJS.ErrnoException).code : undefined;
  if (code === "ENOENT") {
    return new WhatsAppTransportError("sidecar_binary_not_found", "the WhatsApp sidecar binary was not found", false);
  }
  if (code === "EACCES") {
    return new WhatsAppTransportError(
      "sidecar_not_executable",
      "the WhatsApp sidecar binary cannot be executed",
      false,
    );
  }
  return new WhatsAppTransportError("process_exited", errorName(error), true);
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "unknown";
}
