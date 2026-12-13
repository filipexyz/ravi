/**
 * The WhatsApp side of the full-loop suite, and the only fake in it.
 *
 * It speaks the sidecar's protocol (`ravi.whatsapp.transport` v1, JSON lines) over a local TCP socket to the relay the
 * runner launches as its sidecar (`fake-sidecar.ts`). It answers the requests the real sidecar answers, with the shapes
 * of the protocol goldens, emits the events a phone would cause, and records everything the host sent: requests, acks
 * and the host hello. Media moves by file, as with the binary: `downloadMedia` writes the bytes to the path the host
 * names, and `sendMedia` must name a file inside the instance's media directory.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { dirname, join, resolve, sep } from "node:path";

export interface FakeRequest {
  readonly instance: string;
  readonly id: string;
  readonly op: string;
  readonly args: Record<string, unknown>;
  readonly at: number;
}

export interface FakeAck {
  readonly instance: string;
  readonly eventId: string;
  readonly status: "accepted" | "rejected" | "retry";
  readonly reason?: string;
}

export interface FakeSentMessage {
  readonly instance: string;
  readonly op: "sendText" | "sendMedia";
  readonly args: Record<string, unknown>;
  readonly messageId: string;
  /** For `sendMedia`: the bytes of the file the host named, read when the request arrived. */
  readonly bytes?: Buffer;
}

type ErrorReply = { code: string; message: string; retryable: boolean };

interface Connection {
  readonly socket: Socket;
  readonly instance: string;
  readonly deviceDb: string;
  readonly pid: number;
  hostHello: boolean;
  buffer: string;
}

interface Waiter {
  readonly test: () => boolean;
  readonly resolve: () => void;
}

/** A sender as the sidecar reports it: `jid` is the raw sender, `lid` and `pn` when WhatsApp knows them. */
export interface FakeParticipant {
  jid: string;
  lid?: string;
  pn?: string;
}

export interface FakeInboundMessage {
  readonly instance: string;
  readonly chat: string;
  readonly sender: FakeParticipant;
  readonly messageId: string;
  readonly timestamp?: number;
  readonly addressingMode?: "pn" | "lid" | "unknown";
  readonly isGroup?: boolean;
  readonly isFromMe?: boolean;
  readonly pushName?: string;
  readonly ingestMode?: "realtime" | "history_sync";
  readonly body: Record<string, unknown>;
}

export class FakeWhatsAppServer {
  readonly requests: FakeRequest[] = [];
  readonly acks: FakeAck[] = [];
  readonly sent: FakeSentMessage[] = [];
  /** Every process that connected, in order: a restart of the sidecar shows as a second entry. */
  readonly sessions: Array<{ instance: string; pid: number }> = [];
  private readonly connections = new Map<string, Connection>();
  private readonly waiters = new Set<Waiter>();
  private readonly media = new Map<string, { bytes: Buffer; mimeType: string }>();
  private readonly failures: Array<{ op: string; error: ErrorReply }> = [];
  private readonly crashAfterAccept: string[] = [];
  private deferTextReply?: (reply: () => void) => void;
  /** Ack-required events WhatsApp still holds for redelivery (no `accepted`/`rejected` ack yet), per instance. */
  private readonly unacked = new Map<
    string,
    Map<string, { ev: string; data: Record<string, unknown>; key?: string }>
  >();
  /** The sidecar's `clientId` dedupe lives in its memory: one map per process, gone with a restart. */
  private readonly clientIds = new Map<Connection, Map<string, string>>();
  private server: Server | null = null;
  private eventSeq = 0;
  private messageSeq = 0;
  port = 0;
  /** What a connect answers: `connected` (a paired, linked device) unless a test says otherwise. */
  connectState: "connected" | "pairing" | "logged_out" = "connected";

  constructor(private readonly now: () => number = Date.now) {}

  async start(): Promise<void> {
    this.server = createServer((socket) => this.accept(socket));
    await new Promise<void>((resolveListen) => this.server!.listen(0, "127.0.0.1", () => resolveListen()));
    const address = this.server.address();
    if (!address || typeof address === "string") throw new Error("fake WhatsApp server has no TCP address");
    this.port = address.port;
  }

  async stop(): Promise<void> {
    for (const connection of this.connections.values()) connection.socket.destroy();
    this.connections.clear();
    await new Promise<void>((resolveClose) => (this.server ? this.server.close(() => resolveClose()) : resolveClose()));
    this.server = null;
  }

  /** Writes the file the relay reads to find this server, inside the instance directory the runner uses. */
  bindInstance(stateDir: string, instance: string): void {
    const dir = join(stateDir, "channels", "whatsapp", instance);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, "fake-whatsapp-server.json"), JSON.stringify({ port: this.port }), { mode: 0o600 });
  }

  isConnected(instance: string): boolean {
    const connection = this.connections.get(instance);
    return Boolean(connection?.hostHello);
  }

  /** Kills the sidecar's link the way a crash does: the relay exits, the runner sees the process die. */
  crash(instance: string): void {
    this.connections.get(instance)?.socket.destroy();
    this.connections.delete(instance);
  }

  /** The next request of `op` fails with this error (the sidecar's own error frame). */
  failNext(op: string, error: ErrorReply): void {
    this.failures.push({ op, error });
  }

  /**
   * The next request of `op` is accepted by WhatsApp, then the link dies before the reply reaches the host (the host
   * never learns that the send went out): the shape of a crash between the platform's accept and the outbound receipt.
   */
  acceptThenCrashNext(op: string): void {
    this.crashAfterAccept.push(op);
  }

  /** Accept the next text as usual, but let the test decide when its reply reaches the host. */
  holdNextTextReply(): () => void {
    if (this.deferTextReply) throw new Error("a text reply is already on hold");
    let pending: (() => void) | undefined;
    const defer = (reply: () => void) => {
      pending = reply;
      this.deferTextReply = undefined;
    };
    this.deferTextReply = defer;
    return () => {
      if (this.deferTextReply === defer) this.deferTextReply = undefined;
      pending?.();
      pending = undefined;
    };
  }

  /** Registers the bytes a `downloadMedia` of `mediaRef` writes. */
  provideMedia(mediaRef: string, bytes: Buffer, mimeType: string): void {
    this.media.set(mediaRef, { bytes, mimeType });
  }

  /** Emits an inbound message as the sidecar does (ack required); returns its event id. */
  emitMessage(message: FakeInboundMessage): string {
    const data: Record<string, unknown> = {
      chat: message.chat,
      messageId: message.messageId,
      timestamp: message.timestamp ?? this.now(),
      sender: message.sender,
      isGroup: message.isGroup ?? false,
      isFromMe: message.isFromMe ?? false,
      addressingMode: message.addressingMode ?? "pn",
      ...(message.pushName ? { pushName: message.pushName } : {}),
      ingestMode: message.ingestMode ?? "realtime",
      body: message.body,
    };
    return this.emit(message.instance, "message", data, {
      ack: true,
      key: `message:${message.chat}:${message.messageId}`,
    });
  }

  /** Emits any protocol event; `ack` events wait for the host's ack. */
  emit(
    instance: string,
    ev: string,
    data: Record<string, unknown>,
    options: { ack: boolean; key?: string; eventId?: string },
  ): string {
    const connection = this.connections.get(instance);
    if (!connection?.hostHello) throw new Error(`fake WhatsApp server: instance ${instance} has no live sidecar`);
    const eventId = options.eventId ?? `fe${++this.eventSeq}`;
    if (options.ack) {
      const held = this.unacked.get(instance) ?? new Map();
      held.set(eventId, { ev, data, ...(options.key ? { key: options.key } : {}) });
      this.unacked.set(instance, held);
    }
    this.write(connection, {
      v: 1,
      t: "evt",
      eventId,
      ...(options.key ? { key: options.key } : {}),
      ev,
      at: this.now(),
      ack: options.ack,
      data,
    });
    return eventId;
  }

  /**
   * What WhatsApp does with a stanza the sidecar never acknowledged (a `retry` ack or none): it delivers it again,
   * usually on the next connection, as a new event with the same key. Returns the new event ids.
   */
  redeliverUnacked(instance: string): string[] {
    const held = this.unacked.get(instance);
    if (!held) return [];
    const pending = [...held.entries()];
    held.clear();
    return pending.map(([, event]) =>
      this.emit(instance, event.ev, event.data, { ack: true, ...(event.key ? { key: event.key } : {}) }),
    );
  }

  /** The events WhatsApp still holds for `instance`. */
  unackedCount(instance: string): number {
    return this.unacked.get(instance)?.size ?? 0;
  }

  acksFor(eventId: string): FakeAck[] {
    return this.acks.filter((ack) => ack.eventId === eventId);
  }

  requestsOf(op: string, instance?: string): FakeRequest[] {
    return this.requests.filter((request) => request.op === op && (!instance || request.instance === instance));
  }

  sentTo(chat: string): FakeSentMessage[] {
    return this.sent.filter((message) => message.args.to === chat);
  }

  /**
   * What the phone shows in `chat`: WhatsApp keys a message by its id, so an accept that repeats an id the chat
   * already has adds nothing. `sentTo` counts the accepts; this counts the messages.
   */
  shownIn(chat: string): FakeSentMessage[] {
    const seen = new Set<string>();
    return this.sentTo(chat).filter((message) => {
      if (seen.has(message.messageId)) return false;
      seen.add(message.messageId);
      return true;
    });
  }

  /** Resolves when `test` holds, re-checked after every line from any sidecar; rejects after `timeoutMs`. */
  async waitFor(what: string, test: () => boolean, timeoutMs = 15_000): Promise<void> {
    if (test()) return;
    await new Promise<void>((resolveWait, rejectWait) => {
      const waiter: Waiter = {
        test,
        resolve: () => {
          clearTimeout(timer);
          this.waiters.delete(waiter);
          resolveWait();
        },
      };
      const timer = setTimeout(() => {
        this.waiters.delete(waiter);
        rejectWait(new Error(`fake WhatsApp server: timed out after ${timeoutMs} ms waiting for ${what}`));
      }, timeoutMs);
      this.waiters.add(waiter);
    });
  }

  private notify(): void {
    for (const waiter of [...this.waiters]) {
      if (waiter.test()) waiter.resolve();
    }
  }

  // The fragmentation regression feeds exact data events here, independent of TCP coalescing.
  accept(socket: Socket): void {
    socket.setNoDelay(true);
    // A TCP read can end inside a code point, including the read that carries the introduction.
    const decoder = new TextDecoder();
    let intro = "";
    let connection: Connection | null = null;
    socket.on("data", (chunk) => {
      const text = decoder.decode(chunk, { stream: true });
      if (!connection) {
        intro += text;
        const newline = intro.indexOf("\n");
        if (newline < 0) return;
        const first = JSON.parse(intro.slice(0, newline)) as { deviceDb: string; pid: number };
        const instance = dirname(first.deviceDb).split(sep).pop()!;
        connection = {
          socket,
          instance,
          deviceDb: first.deviceDb,
          pid: first.pid,
          hostHello: false,
          buffer: intro.slice(newline + 1),
        };
        this.connections.set(instance, connection);
        this.sessions.push({ instance, pid: first.pid });
        // The sidecar speaks first.
        this.write(connection, {
          v: 1,
          t: "hello",
          from: "sidecar",
          protocol: "ravi.whatsapp.transport",
          versions: [1],
          build: { sidecar: "0.0.0-fake", whatsmeow: "fake" },
          features: ["ack_events", "undecryptable_counter"],
        });
        this.drain(connection);
        return;
      }
      connection.buffer += text;
      this.drain(connection);
    });
    socket.on("close", () => {
      if (connection && this.connections.get(connection.instance) === connection) {
        this.connections.delete(connection.instance);
      }
      this.notify();
    });
    socket.on("error", () => {});
  }

  private drain(connection: Connection): void {
    let newline = connection.buffer.indexOf("\n");
    while (newline >= 0) {
      const line = connection.buffer.slice(0, newline);
      connection.buffer = connection.buffer.slice(newline + 1);
      if (line.trim()) this.handle(connection, JSON.parse(line) as Record<string, unknown>);
      newline = connection.buffer.indexOf("\n");
    }
    this.notify();
  }

  private handle(connection: Connection, frame: Record<string, unknown>): void {
    if (frame.t === "hello") {
      connection.hostHello = true;
      return;
    }
    if (frame.t === "ack") {
      if (frame.status === "accepted" || frame.status === "rejected") {
        this.unacked.get(connection.instance)?.delete(String(frame.eventId));
      }
      this.acks.push({
        instance: connection.instance,
        eventId: String(frame.eventId),
        status: frame.status as FakeAck["status"],
        ...(typeof frame.reason === "string" ? { reason: frame.reason } : {}),
      });
      return;
    }
    if (frame.t !== "req") return;
    const request: FakeRequest = {
      instance: connection.instance,
      id: String(frame.id),
      op: String(frame.op),
      args: (frame.args ?? {}) as Record<string, unknown>,
      at: this.now(),
    };
    this.requests.push(request);
    const failureIndex = this.failures.findIndex((failure) => failure.op === request.op);
    if (failureIndex >= 0) {
      const [failure] = this.failures.splice(failureIndex, 1);
      this.reply(connection, request, { error: failure!.error });
      return;
    }
    const crashIndex = this.crashAfterAccept.indexOf(request.op);
    if (crashIndex >= 0) {
      this.crashAfterAccept.splice(crashIndex, 1);
      this.answer(connection, request);
      this.crash(connection.instance);
      return;
    }
    const outcome = this.answer(connection, request);
    const reply = () => this.reply(connection, request, outcome);
    if (request.op === "sendText" && this.deferTextReply) this.deferTextReply(reply);
    else reply();
  }

  private answer(
    connection: Connection,
    request: FakeRequest,
  ): { result: Record<string, unknown> } | { error: ErrorReply } {
    switch (request.op) {
      case "connect":
        return { result: { state: this.connectState } };
      case "status":
        return {
          result: {
            state: this.connectState,
            paired: this.connectState === "connected",
            undecryptable: { lastHour: 0, total: 0 },
            sidecarVersion: "0.0.0-fake",
          },
        };
      case "markRead":
      case "setTyping":
        return { result: {} };
      case "sendText": {
        // The sidecar's own validation (sidecars/whatsapp/session.go): a final refusal, never retried.
        if (typeof request.args.text !== "string" || new TextEncoder().encode(request.args.text).length > 65_536) {
          return {
            error: {
              code: "invalid_args",
              message: "sendText needs a valid `to` and a text of 1 to 65536 bytes",
              retryable: false,
            },
          };
        }
        const repeated = this.repeatedClientId(connection, request.args.clientId);
        if (repeated) return { result: { messageId: repeated, timestamp: this.now() } };
        const messageId = this.rememberClientId(
          connection,
          request.args.clientId,
          this.textMessageId(connection, request),
        );
        this.sent.push({ instance: connection.instance, op: "sendText", args: request.args, messageId });
        return { result: { messageId, timestamp: this.now() } };
      }
      case "sendMedia": {
        const path = String(request.args.path ?? "");
        const mediaDir = resolve(join(dirname(connection.deviceDb), "media"));
        if (!resolve(path).startsWith(`${mediaDir}${sep}`) || !existsSync(path)) {
          return { error: { code: "invalid_args", message: "path outside the media directory", retryable: false } };
        }
        const repeated = this.repeatedClientId(connection, request.args.clientId);
        if (repeated) return { result: { messageId: repeated, timestamp: this.now() } };
        const messageId = this.rememberClientId(connection, request.args.clientId, `FAKEOUT${++this.messageSeq}`);
        this.sent.push({
          instance: connection.instance,
          op: "sendMedia",
          args: request.args,
          messageId,
          bytes: readFileSync(path),
        });
        return { result: { messageId, timestamp: this.now() } };
      }
      case "downloadMedia": {
        const media = this.media.get(String(request.args.mediaRef));
        if (!media) return { error: { code: "invalid_args", message: "unknown media ref", retryable: false } };
        const destPath = String(request.args.destPath);
        mkdirSync(dirname(destPath), { recursive: true });
        writeFileSync(destPath, media.bytes);
        return { result: { path: destPath, bytes: media.bytes.length, mimeType: media.mimeType } };
      }
      default:
        return { error: { code: "unsupported", message: `${request.op} is not served by the fake`, retryable: false } };
    }
  }

  /**
   * The WhatsApp message id of a text send. As the sidecar does (`messageIDForClient` in sidecars/whatsapp/wm.go), a
   * send with a `clientId` gets an id derived from it, the same in every sidecar process; without one, a new id.
   */
  private textMessageId(connection: Connection, request: FakeRequest): string {
    const clientId = request.args.clientId;
    if (typeof clientId !== "string" || !clientId) return `FAKEOUT${++this.messageSeq}`;
    const digest = createHash("sha256").update(`${connection.instance}\u0000${clientId}`).digest("hex");
    return `3EB0${digest.slice(0, 18).toUpperCase()}`;
  }

  private repeatedClientId(connection: Connection, clientId: unknown): string | undefined {
    return typeof clientId === "string" ? this.clientIds.get(connection)?.get(clientId) : undefined;
  }

  private rememberClientId(connection: Connection, clientId: unknown, messageId: string): string {
    if (typeof clientId === "string") {
      const seen = this.clientIds.get(connection) ?? new Map<string, string>();
      seen.set(clientId, messageId);
      this.clientIds.set(connection, seen);
    }
    return messageId;
  }

  private reply(
    connection: Connection,
    request: FakeRequest,
    outcome: { result: Record<string, unknown> } | { error: ErrorReply },
  ): void {
    this.write(
      connection,
      "result" in outcome
        ? { v: 1, t: "res", id: request.id, op: request.op, ok: true, result: outcome.result }
        : { v: 1, t: "res", id: request.id, op: request.op, ok: false, error: outcome.error },
    );
  }

  private write(connection: Connection, frame: Record<string, unknown>): void {
    connection.socket.write(`${JSON.stringify(frame)}\n`);
  }
}
