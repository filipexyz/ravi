/**
 * Measures how late the daemon's event loop runs, and names the work in flight when it falls behind.
 *
 * Under load (02/12, daemon at 96% CPU, machine load 37) every NATS ack and request timed out at once:
 * `thread-send` publishes, leader renewals, prompt health checks, outbound publishes. A JetStream ack is a
 * message the event loop must read; a loop that runs seconds late turns every round trip into a TIMEOUT.
 * Nothing recorded what kept the loop busy, so the cause could not be proved afterwards. A timer that should
 * fire every `intervalMs` measures the drift; when the drift passes `thresholdMs` it logs the lag, the
 * process CPU share in the window and the oldest work still in flight (gateway commands register here). The
 * in-flight list says what was running, not what blocked: a long command that waits on I/O appears in it too, so
 * read it together with the CPU share (high CPU plus a command that keeps showing up is the lead to profile).
 * The log is rate-limited: one line per `reportEveryMs`, carrying the count and the worst lag since the last.
 */

export interface InFlightWork {
  label: string;
  startedAt: number;
}

const inFlight = new Map<number, InFlightWork>();
let nextWorkId = 1;

/** Registers a unit of work (e.g. a gateway command); call the returned function when it ends. */
export function trackInFlightWork(label: string, now: () => number = Date.now): () => void {
  const id = nextWorkId++;
  inFlight.set(id, { label, startedAt: now() });
  return () => {
    inFlight.delete(id);
  };
}

/** The oldest work still running, with how long it has been running. */
export function oldestInFlightWork(
  limit: number,
  now: number = Date.now(),
): Array<{ label: string; elapsedMs: number }> {
  return [...inFlight.values()]
    .sort((a, b) => a.startedAt - b.startedAt)
    .slice(0, limit)
    .map((work) => ({ label: work.label, elapsedMs: now - work.startedAt }));
}

export function inFlightWorkCount(): number {
  return inFlight.size;
}

/** @internal */
export function resetInFlightWorkForTests(): void {
  inFlight.clear();
  nextWorkId = 1;
}

export interface EventLoopLagReport {
  /** Worst drift seen since the last report. */
  maxLagMs: number;
  /** How many ticks passed the threshold since the last report. */
  lateTicks: number;
  /** Process CPU (user + system) over wall time since the last report, as a share of one core (1 = 100%). */
  cpuShare: number | null;
  inFlightCount: number;
  oldestInFlight: Array<{ label: string; elapsedMs: number }>;
  /** What else the caller can name about the window (e.g. the database time by statement), read only when reporting. */
  attribution?: Record<string, unknown>;
}

export interface EventLoopLagMonitorOptions {
  intervalMs?: number;
  thresholdMs?: number;
  reportEveryMs?: number;
  report: (report: EventLoopLagReport) => void;
  /** Read when a report is due: names what took the time of the window (e.g. the top statements). */
  attribution?: () => Record<string, unknown>;
  now?: () => number;
  cpuUsage?: () => { user: number; system: number };
  setTimer?: (fn: () => void, ms: number) => { unref?: () => void };
  clearTimer?: (timer: unknown) => void;
}

export const EVENT_LOOP_LAG_INTERVAL_MS = 1_000;
export const EVENT_LOOP_LAG_THRESHOLD_MS = 500;
export const EVENT_LOOP_LAG_REPORT_EVERY_MS = 10_000;

/** Starts the monitor; returns `stop`. Each tick re-arms itself, so a blocked loop shows as one long drift. */
export function startEventLoopLagMonitor(options: EventLoopLagMonitorOptions): () => void {
  const intervalMs = options.intervalMs ?? EVENT_LOOP_LAG_INTERVAL_MS;
  const thresholdMs = options.thresholdMs ?? EVENT_LOOP_LAG_THRESHOLD_MS;
  const reportEveryMs = options.reportEveryMs ?? EVENT_LOOP_LAG_REPORT_EVERY_MS;
  const now = options.now ?? Date.now;
  const cpuUsage = options.cpuUsage ?? (() => process.cpuUsage());
  const setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = options.clearTimer ?? ((timer) => clearTimeout(timer as ReturnType<typeof setTimeout>));

  let stopped = false;
  let timer: unknown = null;
  let expectedAt = now() + intervalMs;
  let maxLagMs = 0;
  let lateTicks = 0;
  let lastReportAt = Number.NEGATIVE_INFINITY;
  let windowStartedAt = now();
  let windowCpu = cpuUsage();

  const tick = () => {
    if (stopped) return;
    const at = now();
    const lag = Math.max(0, at - expectedAt);
    if (lag > thresholdMs) {
      lateTicks += 1;
      maxLagMs = Math.max(maxLagMs, lag);
      if (at - lastReportAt >= reportEveryMs) {
        const cpu = cpuUsage();
        const wallMs = at - windowStartedAt;
        const cpuMs = (cpu.user - windowCpu.user + cpu.system - windowCpu.system) / 1000;
        options.report({
          maxLagMs,
          lateTicks,
          cpuShare: wallMs > 0 ? Math.round((cpuMs / wallMs) * 100) / 100 : null,
          inFlightCount: inFlightWorkCount(),
          oldestInFlight: oldestInFlightWork(5, at),
          ...(options.attribution ? { attribution: safeAttribution(options.attribution) } : {}),
        });
        lastReportAt = at;
        maxLagMs = 0;
        lateTicks = 0;
        windowStartedAt = at;
        windowCpu = cpu;
      }
    }
    expectedAt = at + intervalMs;
    arm();
  };
  const arm = () => {
    const handle = setTimer(tick, intervalMs);
    handle.unref?.();
    timer = handle;
  };
  arm();
  return () => {
    stopped = true;
    if (timer) clearTimer(timer);
  };
}

/** An attribution that throws must not stop the lag report that carries it. */
function safeAttribution(read: () => Record<string, unknown>): Record<string, unknown> {
  try {
    return read();
  } catch (error) {
    return { unavailable: error instanceof Error ? error.message : String(error) };
  }
}
