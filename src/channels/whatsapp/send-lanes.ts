import { WhatsAppTransportError } from "./transport/port.js";

/**
 * One send lane per chat, inside the driver.
 *
 * The sidecar runs chat-ordered requests one at a time per chat, in the order it read them, and answers `rate_limited`
 * (retryable) when a chat already has its queue full. It keeps refusing that chat until its queue has drained
 * (`sidecars/whatsapp/README.md`, "Backpressure"). The contract only keeps the per-chat order if the host, after a
 * `rate_limited` for a chat:
 *
 * 1. stops sending to that chat;
 * 2. waits for the `res` of everything that was pending for it;
 * 3. resends one at a time, in the original order, with no pipeline: the next goes out only after the previous one
 *    answered ok;
 * 4. when a resend is refused again, waits and tries the same message again, never moving on to the next.
 *
 * The lane does this by never pipelining: a chat has at most one request in flight, and the ones behind it wait in
 * arrival order. So step 2 holds by construction (the refused request is the only one that was pending), step 3 is the
 * queue itself, and step 4 is the retry of the head below. The retry carries the same `clientId`. Other chats are not
 * affected.
 *
 * The hold is bounded, because the outbound consumer awaits each job (a long hold would stall every channel). When the
 * bound is spent the refused request fails with the retryable `rate_limited` error, and so does everything that was
 * waiting behind it, in queue order, without having been sent: the consumer redelivers them all. Nothing is lost; the
 * residual risk is a redelivery order that is not the original one after a hold that long.
 */

export interface SendLaneTimers {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface ChatSendLanesOptions {
  /** First wait after a `rate_limited`; doubles up to `maxDelayMs`. Default 250 ms. */
  readonly initialDelayMs?: number;
  readonly maxDelayMs?: number;
  /** Total time one request may be held for `rate_limited` before it fails retryably. Default 5 s. */
  readonly maxHoldMs?: number;
  readonly timers?: SendLaneTimers;
}

const defaultTimers: SendLaneTimers = {
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

interface Entry {
  readonly attempt: () => Promise<unknown>;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: unknown) => void;
}

interface Lane {
  readonly queue: Entry[];
  /** Wakes the lane out of a `rate_limited` wait (a close). */
  wake?: () => void;
  timer?: unknown;
}

function isRateLimited(error: unknown): error is WhatsAppTransportError {
  return error instanceof WhatsAppTransportError && error.code === "rate_limited";
}

export class ChatSendLanes {
  private readonly lanes = new Map<string, Lane>();
  private readonly timers: SendLaneTimers;
  private readonly initialDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly maxHoldMs: number;
  private closed = false;

  constructor(options: ChatSendLanesOptions = {}) {
    this.timers = options.timers ?? defaultTimers;
    this.initialDelayMs = options.initialDelayMs ?? 250;
    this.maxDelayMs = options.maxDelayMs ?? 2_000;
    this.maxHoldMs = options.maxHoldMs ?? 5_000;
  }

  /** Chats that currently have a lane (something running or waiting). For tests and diagnostics. */
  get activeChats(): number {
    return this.lanes.size;
  }

  /**
   * Runs `attempt` in the lane of `chat`, after every request queued before it for the same chat. `attempt` is called
   * again, in place, while the sidecar answers `rate_limited` and the hold lasts; any other failure ends this request
   * only.
   */
  run<T>(chat: string, attempt: () => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(stoppedError());
    return new Promise<T>((resolve, reject) => {
      const entry: Entry = { attempt, resolve: resolve as (value: unknown) => void, reject };
      const existing = this.lanes.get(chat);
      if (existing) {
        existing.queue.push(entry);
        return;
      }
      const lane: Lane = { queue: [entry] };
      this.lanes.set(chat, lane);
      void this.drain(chat, lane);
    });
  }

  /** Fails what is waiting (retryably, nothing was sent) and stops accepting work. Idempotent. */
  close(): void {
    this.closed = true;
    for (const lane of this.lanes.values()) {
      if (lane.timer !== undefined) {
        this.timers.clearTimeout(lane.timer);
        lane.timer = undefined;
      }
      lane.wake?.();
    }
  }

  private async drain(chat: string, lane: Lane): Promise<void> {
    try {
      while (lane.queue.length > 0) {
        const entry = lane.queue[0]!;
        const failure = await this.process(lane, entry);
        lane.queue.shift();
        if (failure) {
          for (const waiting of lane.queue.splice(0)) waiting.reject(failure);
        }
      }
    } finally {
      this.lanes.delete(chat);
    }
  }

  /** Settles `entry`. Returns an error when the lane must give up on everything queued behind it too. */
  private async process(lane: Lane, entry: Entry): Promise<WhatsAppTransportError | undefined> {
    let delay = this.initialDelayMs;
    let held = 0;
    for (;;) {
      if (this.closed) {
        const stopped = stoppedError();
        entry.reject(stopped);
        return stopped;
      }
      try {
        entry.resolve(await entry.attempt());
        return undefined;
      } catch (error) {
        if (!isRateLimited(error)) {
          entry.reject(error);
          return undefined;
        }
        if (held + delay > this.maxHoldMs) {
          entry.reject(error);
          return error;
        }
        if (this.closed) continue;
        held += delay;
        await this.sleep(lane, delay);
        delay = Math.min(delay * 2, this.maxDelayMs);
      }
    }
  }

  private sleep(lane: Lane, ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      lane.wake = () => {
        lane.wake = undefined;
        resolve();
      };
      lane.timer = this.timers.setTimeout(() => {
        lane.timer = undefined;
        lane.wake?.();
      }, ms);
    });
  }
}

/** Nothing was sent when the lanes close, so the job is retryable (the consumer redelivers it to the next runtime). */
function stoppedError(): WhatsAppTransportError {
  return new WhatsAppTransportError("transport_stopped", "the WhatsApp channel was stopped", true);
}
