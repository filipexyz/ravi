import { WhatsAppTransportError } from "./transport/port.js";

/**
 * One send lane per chat, inside the driver.
 *
 * A send limit of the driver itself (`send_limited`, see `send-gate.ts`) is held and blocked exactly like the sidecar's
 * `rate_limited`: a message that waits for a token must not be overtaken by the next one of its chat.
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
 * bound is spent the refused request A fails with the retryable `rate_limited` error, and so does everything that was
 * waiting behind it, in queue order, without having been sent: the consumer redelivers them all.
 *
 * The consumer is serial, so in production nothing waits behind A in the lane: it moves on to the next job of the same
 * chat, B, which would open a new lane and go out before A's redelivery. So when the hold is spent the lane also marks
 * the chat as blocked by A. Until A goes out (or ends with any other outcome) every other request for that chat is
 * refused, retryably and unsent, and the consumer redelivers it after A. The block is bounded too (`blockTtlMs`), so a
 * request the consumer never redelivers cannot hold a chat forever.
 */

export interface SendLaneTimers {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  /** The clock the block expiry reads. Defaults to `Date.now`. */
  now?(): number;
}

export interface ChatSendLanesOptions {
  /** First wait after a `rate_limited`; doubles up to `maxDelayMs`. Default 250 ms. */
  readonly initialDelayMs?: number;
  readonly maxDelayMs?: number;
  /** Total time one request may be held for `rate_limited` before it fails retryably. Default 5 s. */
  readonly maxHoldMs?: number;
  /**
   * How long a chat stays blocked by a request whose hold was spent, waiting for that request to come back. The
   * outbound consumer redelivers a retryable failure after 30 s, so the default (2 min) leaves room for a few rounds.
   */
  readonly blockTtlMs?: number;
  readonly timers?: SendLaneTimers;
}

const defaultTimers: SendLaneTimers = {
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  now: () => Date.now(),
};

export interface ChatSendRunOptions {
  /**
   * Whether a spent hold blocks the chat for this request (default true). Only a request that comes back with the same
   * key can lift the block, so a send nobody redelivers (a command's answer, whose key is new every time) must opt out.
   */
  readonly blockOnSpentHold?: boolean;
}

interface Entry {
  readonly key: string;
  readonly blocksChat: boolean;
  readonly attempt: () => Promise<unknown>;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: unknown) => void;
}

/** The request a chat is waiting for after its hold was spent. */
interface ChatBlock {
  readonly key: string;
  readonly expiresAt: number;
}

interface Lane {
  readonly queue: Entry[];
  /** Wakes the lane out of a `rate_limited` wait (a close). */
  wake?: () => void;
  timer?: unknown;
}

/** A refusal the lane holds the chat for: the sidecar's `rate_limited` and the driver's own `send_limited`. */
function isHoldable(error: unknown): error is WhatsAppTransportError {
  return error instanceof WhatsAppTransportError && (error.code === "rate_limited" || error.code === "send_limited");
}

export class ChatSendLanes {
  private readonly lanes = new Map<string, Lane>();
  private readonly timers: SendLaneTimers;
  private readonly initialDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly maxHoldMs: number;
  private readonly blockTtlMs: number;
  private readonly blocks = new Map<string, ChatBlock>();
  private closed = false;

  constructor(options: ChatSendLanesOptions = {}) {
    this.timers = options.timers ?? defaultTimers;
    this.initialDelayMs = options.initialDelayMs ?? 250;
    this.maxDelayMs = options.maxDelayMs ?? 2_000;
    this.maxHoldMs = options.maxHoldMs ?? 5_000;
    this.blockTtlMs = options.blockTtlMs ?? 120_000;
  }

  /** Chats that currently have a lane (something running or waiting). For tests and diagnostics. */
  get activeChats(): number {
    return this.lanes.size;
  }

  /** Block entries held, expired ones included, without pruning. For tests of the pruning. */
  get trackedBlocks(): number {
    return this.blocks.size;
  }

  /** Chats that are blocked by a request waiting to be sent again. For tests and diagnostics. */
  get blockedChats(): number {
    this.dropExpiredBlocks();
    return this.blocks.size;
  }

  /**
   * Runs `attempt` in the lane of `chat`, after every request queued before it for the same chat. `key` is the stable
   * identity of the request (its `clientId`): the same request comes back with the same key when the outbound consumer
   * redelivers it. `attempt` is called again, in place, while the sidecar answers `rate_limited` and the hold lasts; any
   * other failure ends this request only. A chat blocked by an earlier request refuses every other key, unsent.
   */
  run<T>(chat: string, key: string, attempt: () => Promise<T>, options: ChatSendRunOptions = {}): Promise<T> {
    if (this.closed) return Promise.reject(stoppedError());
    const block = this.activeBlock(chat);
    if (block && block.key !== key) return Promise.reject(blockedError());
    return new Promise<T>((resolve, reject) => {
      const entry: Entry = {
        key,
        blocksChat: options.blockOnSpentHold !== false,
        attempt,
        resolve: resolve as (value: unknown) => void,
        reject,
      };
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
    this.blocks.clear();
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
        const failure = await this.process(chat, lane, entry);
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
  private async process(chat: string, lane: Lane, entry: Entry): Promise<WhatsAppTransportError | undefined> {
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
        this.release(chat, entry.key);
        return undefined;
      } catch (error) {
        if (!isHoldable(error)) {
          // Any other outcome ends this request: the chat does not wait for it any more.
          this.release(chat, entry.key);
          entry.reject(error);
          return undefined;
        }
        if (held + delay > this.maxHoldMs) {
          // The hold is spent: nothing else for this chat may overtake this request when the consumer redelivers it.
          if (entry.blocksChat) {
            // Expired blocks of other chats leave here, so the map cannot grow for the life of the runtime.
            this.dropExpiredBlocks();
            this.blocks.set(chat, { key: entry.key, expiresAt: this.now() + this.blockTtlMs });
          }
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

  private now(): number {
    return this.timers.now?.() ?? Date.now();
  }

  private activeBlock(chat: string): ChatBlock | undefined {
    const block = this.blocks.get(chat);
    if (!block) return undefined;
    if (block.expiresAt <= this.now()) {
      this.blocks.delete(chat);
      return undefined;
    }
    return block;
  }

  private dropExpiredBlocks(): void {
    for (const chat of [...this.blocks.keys()]) this.activeBlock(chat);
  }

  /** The request the chat was waiting for ended: lift the block. A block held for another request stays. */
  private release(chat: string, key: string): void {
    if (this.blocks.get(chat)?.key === key) this.blocks.delete(chat);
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

/** The chat is waiting for an earlier request to be sent again, so this one was not sent: the consumer redelivers it. */
function blockedError(): WhatsAppTransportError {
  return new WhatsAppTransportError(
    "chat_blocked",
    "an earlier request for this chat is waiting to be sent again",
    true,
  );
}

/** Nothing was sent when the lanes close, so the job is retryable (the consumer redelivers it to the next runtime). */
function stoppedError(): WhatsAppTransportError {
  return new WhatsAppTransportError("transport_stopped", "the WhatsApp channel was stopped", true);
}
