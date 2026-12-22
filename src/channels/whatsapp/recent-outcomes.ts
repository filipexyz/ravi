export interface RecentOutcomesOptions {
  /** How long an outcome is remembered. Default 1 h, like the sidecar's `clientId` memory. */
  readonly ttlMs?: number;
  /** The most outcomes kept; the oldest go first. Default 1000. */
  readonly maxEntries?: number;
  readonly now?: () => number;
}

interface Remembered<T> {
  readonly value: T;
  readonly expiresAt: number;
}

/**
 * Remembers what a finished chat action returned, by its stable key, so a job the outbound consumer redelivers (a crash
 * between the send and the ack) does not run the action again. It lives in the process, the same as the sidecar's
 * memory of a `clientId`: across a restart the action may run once more, so delivery stays at least once.
 */
export class RecentOutcomes<T> {
  private readonly entries = new Map<string, Remembered<T>>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(options: RecentOutcomesOptions = {}) {
    this.ttlMs = options.ttlMs ?? 60 * 60_000;
    this.maxEntries = options.maxEntries ?? 1_000;
    this.now = options.now ?? Date.now;
  }

  get size(): number {
    return this.entries.size;
  }

  get(key: string): T | undefined {
    const found = this.entries.get(key);
    if (!found) return undefined;
    if (found.expiresAt <= this.now()) {
      this.entries.delete(key);
      return undefined;
    }
    return found.value;
  }

  set(key: string, value: T): void {
    this.entries.delete(key);
    this.entries.set(key, { value, expiresAt: this.now() + this.ttlMs });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.entries.delete(oldest.value);
    }
  }
}
