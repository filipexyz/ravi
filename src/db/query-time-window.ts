/**
 * Where the database time of the daemon went, by statement and by caller.
 *
 * Every statement of the router database is timed (`router-db.ts`). A single "slow db query" line says one call was
 * slow; it does not say which statement ate the minute, nor who keeps calling it. On 04/12 the event loop stalled
 * for seconds all day and the answer took hours of log reading: the per-session and per-turn lookups of
 * `session_events` summed 440 s in 52 minutes. This window adds every statement's time to its normalized SQL, keeps
 * the call site of the expensive calls, and is read by the event-loop lag report, so a stall names what ran.
 *
 * Bounded: at most `MAX_STATEMENTS` distinct statements per window (the rest are counted together), at most
 * `MAX_CALLERS` call sites each; a call site is read from the stack only when the call took `CALLER_MIN_MS` or more.
 * Two windows rotate every `WINDOW_MS`, so a report always covers between one and two windows.
 */

export const QUERY_WINDOW_MS = 60_000;
export const QUERY_CALLER_MIN_MS = 50;
const MAX_STATEMENTS = 300;
const MAX_CALLERS = 5;
const SQL_LENGTH = 160;
const OVERFLOW_KEY = "(other statements)";

interface StatementTime {
  sql: string;
  calls: number;
  totalMs: number;
  maxMs: number;
  callers: Map<string, number>;
}

interface Window {
  startedAt: number;
  statements: Map<string, StatementTime>;
}

export interface StatementTimeReport {
  sql: string;
  calls: number;
  totalMs: number;
  maxMs: number;
  /** Call sites of the calls that took `QUERY_CALLER_MIN_MS` or more, most expensive first, as `src/file.ts:line`. */
  callers: Array<{ at: string; ms: number }>;
}

export interface QueryTimeReport {
  /** Wall time the report covers. */
  windowMs: number;
  totalMs: number;
  top: StatementTimeReport[];
}

/** Collapses whitespace and replaces literals, so the same statement with other values is one entry. */
export function normalizeSql(sql: string): string {
  const normalized = sql
    .replace(/'(?:[^']|'')*'/g, "?")
    .replace(/\b\d+(?:\.\d+)?\b/g, "?")
    .replace(/\s+/g, " ")
    .trim();
  return normalized.length > SQL_LENGTH ? `${normalized.slice(0, SQL_LENGTH)}…` : normalized;
}

/** The first frame of `stack` that is application code and not the database layer, as `src/path.ts:line`. */
export function callSiteFromStack(stack: string | undefined): string | null {
  if (!stack) return null;
  for (const line of stack.split("\n").slice(1)) {
    const match = /(src\/[^\s():]+\.[cm]?[jt]s):(\d+)/.exec(line);
    if (!match || line.includes("node_modules/")) continue;
    const file = match[1]!;
    if (file === "src/router/router-db.ts" || file === "src/db/query-time-window.ts") continue;
    return `${file}:${match[2]}`;
  }
  return null;
}

export interface QueryTimeWindow {
  record(sql: string, ms: number, captureStack?: () => string | undefined): void;
  report(limit: number): QueryTimeReport;
  reset(): void;
  /** Also records into `window` until the returned function is called (e.g. one `daemon profile` run). */
  tap(window: QueryTimeWindow): () => void;
}

export function createQueryTimeWindow(now: () => number = Date.now): QueryTimeWindow {
  let current: Window = { startedAt: now(), statements: new Map() };
  let previous: Window | null = null;
  const taps = new Set<QueryTimeWindow>();

  const rotateIfOld = (at: number) => {
    if (at - current.startedAt < QUERY_WINDOW_MS) return;
    previous = at - current.startedAt < 2 * QUERY_WINDOW_MS ? current : null;
    current = { startedAt: at, statements: new Map() };
  };

  return {
    record(sql, ms, captureStack) {
      for (const tap of taps) tap.record(sql, ms, captureStack);
      rotateIfOld(now());
      const normalized = normalizeSql(sql);
      let entry = current.statements.get(normalized);
      if (!entry) {
        const key = current.statements.size >= MAX_STATEMENTS ? OVERFLOW_KEY : normalized;
        entry = current.statements.get(key);
        if (!entry) {
          entry = { sql: key, calls: 0, totalMs: 0, maxMs: 0, callers: new Map() };
          current.statements.set(key, entry);
        }
      }
      entry.calls += 1;
      entry.totalMs += ms;
      if (ms > entry.maxMs) entry.maxMs = ms;
      if (ms >= QUERY_CALLER_MIN_MS && captureStack) {
        const at = callSiteFromStack(captureStack()) ?? "(unknown caller)";
        if (entry.callers.has(at) || entry.callers.size < MAX_CALLERS) {
          entry.callers.set(at, (entry.callers.get(at) ?? 0) + ms);
        }
      }
    },
    report(limit) {
      const at = now();
      rotateIfOld(at);
      const merged = new Map<string, StatementTimeReport & { callerMap: Map<string, number> }>();
      for (const window of [previous, current]) {
        if (!window) continue;
        for (const entry of window.statements.values()) {
          const target = merged.get(entry.sql) ?? {
            sql: entry.sql,
            calls: 0,
            totalMs: 0,
            maxMs: 0,
            callers: [],
            callerMap: new Map<string, number>(),
          };
          target.calls += entry.calls;
          target.totalMs += entry.totalMs;
          target.maxMs = Math.max(target.maxMs, entry.maxMs);
          for (const [caller, ms] of entry.callers)
            target.callerMap.set(caller, (target.callerMap.get(caller) ?? 0) + ms);
          merged.set(entry.sql, target);
        }
      }
      const all = [...merged.values()];
      const top = all
        .sort((a, b) => b.totalMs - a.totalMs)
        .slice(0, Math.max(0, limit))
        .map(({ callerMap, ...entry }) => ({
          ...entry,
          totalMs: Math.round(entry.totalMs),
          maxMs: Math.round(entry.maxMs),
          callers: [...callerMap.entries()]
            .sort((a, b) => b[1] - a[1])
            .map(([caller, ms]) => ({ at: caller, ms: Math.round(ms) })),
        }));
      const startedAt = previous?.startedAt ?? current.startedAt;
      return {
        windowMs: at - startedAt,
        totalMs: Math.round(all.reduce((sum, entry) => sum + entry.totalMs, 0)),
        top,
      };
    },
    reset() {
      current = { startedAt: now(), statements: new Map() };
      previous = null;
    },
    tap(window) {
      taps.add(window);
      return () => {
        taps.delete(window);
      };
    },
  };
}

/** The router database's window, filled by `router-db.ts` and read by the daemon's lag report. */
export const routerQueryTime: QueryTimeWindow = createQueryTimeWindow();
