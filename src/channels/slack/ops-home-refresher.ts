/**
 * The light timer behind the owner's operations Home (spec channels/slack/block-kit, "App Home do Dono").
 *
 * One tick runs at start and then every `intervalMs` (at least `minIntervalMs`); a tick that is still running makes the
 * next one a no-op, so ticks never overlap. `stop()` clears the timer and is idempotent; a stopped refresher can be
 * started again. Timers are injected so the behaviour is tested with a fake clock.
 */

export interface OpsHomeRefresherTimers {
  setInterval: (fn: () => void, ms: number) => unknown;
  clearInterval: (handle: unknown) => void;
}

export interface OpsHomeRefresherOptions {
  intervalMs: number;
  minIntervalMs: number;
  run: () => Promise<unknown>;
  onError?: (error: unknown) => void;
  timers?: OpsHomeRefresherTimers;
}

const realTimers: OpsHomeRefresherTimers = {
  setInterval: (fn, ms) => {
    const handle = setInterval(fn, ms);
    (handle as { unref?: () => void }).unref?.();
    return handle;
  },
  clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
};

export class OpsHomeRefresher {
  private handle: unknown = null;
  private running = false;
  private readonly timers: OpsHomeRefresherTimers;

  constructor(private readonly options: OpsHomeRefresherOptions) {
    this.timers = options.timers ?? realTimers;
  }

  /** Whether the timer is armed. */
  get active(): boolean {
    return this.handle !== null;
  }

  /** Arms the timer and runs one tick now. A second start while armed does nothing; an interval of 0 turns it off. */
  start(): boolean {
    if (this.handle !== null) return false;
    if (!(this.options.intervalMs > 0)) return false;
    this.handle = this.timers.setInterval(
      () => this.tick(),
      Math.max(this.options.intervalMs, this.options.minIntervalMs),
    );
    this.tick();
    return true;
  }

  stop(): void {
    if (this.handle === null) return;
    this.timers.clearInterval(this.handle);
    this.handle = null;
  }

  /** One reading and publish; skipped while the previous one is still running or after `stop()`. */
  tick(): boolean {
    if (this.handle === null || this.running) return false;
    this.running = true;
    void this.options
      .run()
      .catch((error) => this.options.onError?.(error))
      .finally(() => {
        this.running = false;
      });
    return true;
  }
}
