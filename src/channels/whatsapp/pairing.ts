import { logger } from "../../utils/logger.js";
import { clearPairingSecret, writePairingSecret } from "./pairing-secret.js";
import type { PairArgs, WhatsAppEventHandler, WhatsAppTransport } from "./transport/port.js";

const log = logger.child("channels:whatsapp:pairing");

export type WhatsAppPairingState = "idle" | "starting" | "waiting" | "paired" | "expired" | "failed" | "cancelled";

/**
 * What the control `poll` answers: the state of the window and nothing else. The secret itself (the QR payload or the
 * pairing code) is in the 0600 file, never in this object, a log line, an error or a NATS message.
 */
export interface WhatsAppPairingStatus {
  readonly state: WhatsAppPairingState;
  /** Counts the secrets issued in this window, so a reader can tell that the QR it drew is stale. */
  readonly seq: number;
  readonly mode?: PairArgs["mode"];
  /** Epoch ms after which the current secret stops working. */
  readonly expiresAt?: number;
  /** The paired JID. An address, not a credential. */
  readonly jid?: string;
  /** A stable code (`pairing_failed`, `no_pairing_code`), never the sidecar's free text. */
  readonly reason?: string;
}

/** How long the sidecar may take to issue the first QR or code before the window counts as failed. */
export const PAIRING_FIRST_SECRET_DEADLINE_MS = 60_000;

/**
 * The sidecar decides when a window ends (a final `pairing.failed` or `connection: disconnected` after the secret).
 * whatsmeow sends the next QR only when the previous one expires, and the sidecar stamps `expiresAt` on receipt, so the
 * next code reaches the host a little AFTER `expiresAt`. The local expiry by validity is only a safety net for a
 * sidecar that went silent, and it waits this long past `expiresAt`: the same value in the timer and in `status()`.
 */
export const PAIRING_ROTATION_GRACE_MS = 5_000;

export interface WhatsAppPairingSessionOptions {
  readonly instance: string;
  readonly stateDir: string;
  readonly transport: WhatsAppTransport;
  readonly now?: () => number;
  readonly setTimer?: (callback: () => void, ms: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
}

/**
 * One pairing window of one instance: `pair` is asked of the sidecar, its `pairing.*` events move the state and write
 * the secret file, and the window ends by pairing, expiry, failure or cancel. An event outside an open window writes
 * nothing: a secret exists only because the operator asked for one.
 */
export class WhatsAppPairingSession {
  private readonly now: () => number;
  private readonly setTimer: (callback: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private state: WhatsAppPairingState = "idle";
  private seq = 0;
  private mode: PairArgs["mode"] | undefined;
  private expiresAt: number | undefined;
  private jid: string | undefined;
  private reason: string | undefined;
  private startedAt = 0;
  /** Identifies the window a pending `pair()` belongs to, so a late rejection cannot reset a newer one. */
  private windowId = 0;
  private timer: unknown;
  private unsubscribe: (() => void) | undefined;

  constructor(private readonly options: WhatsAppPairingSessionOptions) {
    this.now = options.now ?? Date.now;
    this.setTimer =
      options.setTimer ??
      ((callback, ms) => {
        const handle = setTimeout(callback, ms);
        handle.unref?.();
        return handle;
      });
    this.clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  }

  /** Starts listening to the transport. Idempotent. */
  attach(): void {
    if (this.unsubscribe) return;
    this.unsubscribe = this.options.transport.onEvent(this.handleEvent);
  }

  /** Stops listening and removes any secret. Called when the runtime stops. */
  dispose(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.clearTimerHandle();
    this.discardSecret();
  }

  private readonly handleEvent: WhatsAppEventHandler = (event) => {
    // Pairing events carry no ack: the handler abstains, so it never counts as an inbound handler.
    switch (event.name) {
      case "pairing.qr":
      case "pairing.code":
        this.onSecret(event.name === "pairing.qr" ? "qr" : "code", event.data);
        return;
      case "pairing.success":
        this.onSuccess(event.data);
        return;
      case "pairing.failed":
        this.onFailed(event.data);
        return;
      case "connection":
        this.onConnection(event.data);
        return;
      default:
        return;
    }
  };

  private open(): boolean {
    return this.state === "starting" || this.state === "waiting";
  }

  private onSecret(mode: PairArgs["mode"], data: Record<string, unknown>): void {
    if (!this.open()) return;
    const value = typeof data.code === "string" ? data.code : "";
    const expiresAt =
      typeof data.expiresAt === "number" && Number.isFinite(data.expiresAt) ? data.expiresAt : undefined;
    if (value === "" || expiresAt === undefined) {
      this.finish("failed", "invalid_pairing_event");
      return;
    }
    try {
      writePairingSecret(this.options.stateDir, this.options.instance, value);
    } catch (error) {
      // Only the failure's class is logged: the error text can carry a path, and the value must never be near a log.
      log.warn("Could not store the pairing secret", {
        instance: this.options.instance,
        error: error instanceof Error ? error.name : "unknown",
      });
      this.finish("failed", "pairing_secret_not_stored");
      return;
    }
    this.state = "waiting";
    this.mode = mode;
    this.seq += 1;
    this.expiresAt = expiresAt;
    this.armExpiry(expiresAt);
  }

  private onSuccess(data: Record<string, unknown>): void {
    if (!this.open()) return;
    this.jid = typeof data.jid === "string" ? data.jid : undefined;
    this.finish("paired");
  }

  /**
   * `pairing.failed` also carries the natural end of the QR window (`reason: "timeout"`, compared exactly, the text is
   * never echoed): the operator only took too long, which is `expired`, not a failure.
   *
   * Known limit (review N2): the sidecar forwards passkey steps (`passkey-request`, `passkey-confirmation`) as
   * `pairing.failed` WITHOUT ending its own window, and codes may keep coming. The host closes the window and removes
   * the secret anyway. The sidecar does not answer passkeys, so such a pairing cannot finish in any case. Runbook: a
   * phone that asks for a passkey when linking is not supported; only a real number proves that path.
   */
  private onFailed(data: Record<string, unknown>): void {
    if (!this.open()) return;
    if (data.reason === "timeout") {
      this.finish("expired");
      return;
    }
    this.finish("failed", "pairing_failed");
  }

  private onConnection(data: Record<string, unknown>): void {
    if (!this.open()) return;
    if (data.state === "failed") {
      this.finish("failed", "connection_failed");
      return;
    }
    // The sidecar goes back to `disconnected` when the window ends (#1120): the secret it issued no longer works. Before
    // the first secret a `disconnected` is only the sidecar getting ready, so the window stays open.
    if (this.state === "waiting" && (data.state === "disconnected" || data.state === "logged_out")) {
      this.finish("expired");
    }
  }

  private armExpiry(expiresAt: number): void {
    this.clearTimerHandle();
    this.timer = this.setTimer(
      () => this.expireIfDue(),
      Math.max(0, expiresAt + PAIRING_ROTATION_GRACE_MS - this.now()),
    );
  }

  private expireIfDue(): void {
    if (
      this.state === "waiting" &&
      this.expiresAt !== undefined &&
      this.now() >= this.expiresAt + PAIRING_ROTATION_GRACE_MS
    )
      this.finish("expired");
  }

  private finish(state: WhatsAppPairingState, reason?: string): void {
    this.clearTimerHandle();
    this.state = state;
    this.reason = reason;
    this.expiresAt = undefined;
    this.discardSecret();
  }

  private discardSecret(): void {
    try {
      clearPairingSecret(this.options.stateDir, this.options.instance);
    } catch (error) {
      log.warn("Could not remove the pairing secret", {
        instance: this.options.instance,
        error: error instanceof Error ? error.name : "unknown",
      });
    }
  }

  private clearTimerHandle(): void {
    if (this.timer !== undefined) this.clearTimer(this.timer);
    this.timer = undefined;
  }

  /**
   * Opens a window. A window already open is returned as it is (one window per invocation, never a second `pair` to the
   * sidecar). A refusal from the sidecar leaves the session idle and rethrows.
   */
  async start(args: PairArgs): Promise<WhatsAppPairingStatus> {
    this.attach();
    // Settle the old window first: one that already ran out of time must not be returned as if it were open.
    this.status();
    if (this.open()) return this.status();
    this.discardSecret();
    const windowId = ++this.windowId;
    this.state = "starting";
    this.seq = 0;
    this.mode = args.mode;
    this.expiresAt = undefined;
    this.jid = undefined;
    this.reason = undefined;
    this.startedAt = this.now();
    try {
      await this.options.transport.pair(args);
    } catch (error) {
      // A rejection that arrives after cancel + a newer start belongs to the old window: leave the new one alone.
      if (this.windowId === windowId && this.state === "starting") this.state = "idle";
      throw error;
    }
    return this.status();
  }

  status(): WhatsAppPairingStatus {
    this.expireIfDue();
    if (this.state === "starting" && this.now() - this.startedAt >= PAIRING_FIRST_SECRET_DEADLINE_MS) {
      this.finish("failed", "no_pairing_code");
    }
    return {
      state: this.state,
      seq: this.seq,
      ...(this.mode === undefined ? {} : { mode: this.mode }),
      ...(this.expiresAt === undefined ? {} : { expiresAt: this.expiresAt }),
      ...(this.jid === undefined ? {} : { jid: this.jid }),
      ...(this.reason === undefined ? {} : { reason: this.reason }),
    };
  }

  /** Ends the window and removes the secret. The sidecar's own window runs out by itself (about 160 s). */
  cancel(): WhatsAppPairingStatus {
    if (this.open()) this.finish("cancelled");
    return this.status();
  }

  /** After a logout the device is gone: no window, no secret. */
  reset(): void {
    this.clearTimerHandle();
    this.state = "idle";
    this.seq = 0;
    this.mode = undefined;
    this.expiresAt = undefined;
    this.jid = undefined;
    this.reason = undefined;
    this.discardSecret();
  }
}
