import { formatGib, readDiskHeadroom } from "../runtime/disk-space.js";
import { logger } from "../utils/logger.js";
import { getRaviStateDir } from "../utils/paths.js";
import { tickSignals } from "./tick.js";
import { SIGNALS_TICK_INTERVAL_MS } from "./signal-db.js";

const log = logger.child("signals:runner");
const SIGNALS_SWEEP_INTERVAL_MS = SIGNALS_TICK_INTERVAL_MS;

export class SignalsRunner {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private sweeping = false;

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    log.info("Starting signals runner", { sweepIntervalMs: SIGNALS_SWEEP_INTERVAL_MS });
    logDiskHeadroomAtBoot();
    await this.sweep();
    this.timer = setInterval(() => {
      void this.sweep();
    }, SIGNALS_SWEEP_INTERVAL_MS);
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    log.info("Stopped signals runner");
  }

  async sweep(now = Date.now()): Promise<void> {
    if (!this.running || this.sweeping) return;
    this.sweeping = true;
    try {
      const result = await tickSignals({ execute: true, now, tickIntervalMs: SIGNALS_SWEEP_INTERVAL_MS });
      if (result.escalated > 0 || result.resolved > 0 || result.expired > 0 || result.errors.length > 0) {
        log.info("Signals sweep completed", {
          evaluated: result.evaluated,
          resolved: result.resolved,
          expired: result.expired,
          escalated: result.escalated,
          errors: result.errors.length,
        });
      }
    } catch (error) {
      log.error("Signals sweep failed", { error });
    } finally {
      this.sweeping = false;
    }
  }
}

/**
 * At boot the state disk's band goes to the log in plain words, so a daemon
 * that starts on a nearly full disk says so before writes start failing. The
 * first sweep, right after, is what warns the owner.
 */
export function logDiskHeadroomAtBoot(read: typeof readDiskHeadroom = readDiskHeadroom): void {
  try {
    const headroom = read(getRaviStateDir(), { noCache: true });
    if (!headroom || headroom.band === "ok") return;
    const fields = {
      path: headroom.path,
      freeBytes: headroom.freeBytes,
      warnFreeBytes: headroom.thresholds.warnFreeBytes,
      criticalFreeBytes: headroom.thresholds.criticalFreeBytes,
    };
    const message = `State disk is ${headroom.band} at boot: ${formatGib(headroom.freeBytes)} free`;
    if (headroom.band === "critical") log.error(message, fields);
    else log.warn(message, fields);
  } catch (error) {
    log.warn("Could not read the state disk at boot", { error });
  }
}

let runner: SignalsRunner | null = null;

export function getSignalsRunner(): SignalsRunner {
  if (!runner) runner = new SignalsRunner();
  return runner;
}

export async function startSignalsRunner(): Promise<void> {
  await getSignalsRunner().start();
}

export async function stopSignalsRunner(): Promise<void> {
  await getSignalsRunner().stop();
}
