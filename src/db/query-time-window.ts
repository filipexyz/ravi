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
 * Windows sit on whole minutes of the clock; a report adds the current one and the one before, so it covers up to two
 * minutes (`windowMs` says how long).
 */

import { resolve } from "node:path";

export const QUERY_WINDOW_MS = 60_000;
export const QUERY_CALLER_MIN_MS = 50;
const MAX_STATEMENTS = 300;
const MAX_CALLERS = 5;
const SQL_LENGTH = 160;
/** Longest statement text the tokenizer reads; a longer one prints as `UNSHOWN_SQL`. */
export const SQL_INPUT_LIMIT = 65_536;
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
  /** False when statements are not being timed (`RAVI_DB_SLOW_QUERY_DISABLE=1`): an empty report then means "not measured", not "no time". */
  recording: boolean;
  /** Wall time the report covers. */
  windowMs: number;
  totalMs: number;
  top: StatementTimeReport[];
}

/** What a statement prints as when its text cannot be shown without risking a literal value. */
export const UNSHOWN_SQL = "(statement not shown)";

/** Where a quoted token that starts at `start` with `quote` ends (index after its closing quote), or -1 if it never closes. */
function closingQuote(sql: string, start: number, quote: string): number {
  let i = start + 1;
  while (i < sql.length) {
    if (sql[i] === quote) {
      // A doubled quote is an escaped quote inside the token.
      if (sql[i + 1] === quote) {
        i += 2;
        continue;
      }
      return i + 1;
    }
    i += 1;
  }
  return -1;
}

/**
 * Collapses whitespace and replaces every literal and comment, so the same statement with other values is one entry
 * and no value reaches a log line.
 *
 * One left-to-right pass decides each token by its first character, so a `--` or `/*` inside a string is part of the
 * string, and a quote inside a comment is part of the comment (two regex passes got both wrong: "SELECT '--', 'b'\n,
 * 'SECRET'" printed SECRET). Single- and double-quoted text becomes `?` (SQLite takes an unknown double-quoted name
 * as a string); comments are dropped; bracket and backtick names become `?` too (an alias can carry a value). SQLite
 * has no dollar-quoting: `$a$` and `$$` are parameters, so `$` is ordinary code here (treating `$a$` as a quote
 * opened a string inside another one and printed the next literal; security review of f68d5857). It fails closed: a
 * string, name or block comment that never closes, or any quote left over, withholds the whole statement.
 */
export function normalizeSql(sql: string): string {
  // A ceiling on the work: every branch below moves `i` forward, so one pass is linear, and a text past this size is
  // withheld before any scan (the result is cut to `SQL_LENGTH` anyway).
  if (sql.length > SQL_INPUT_LIMIT) return UNSHOWN_SQL;
  let code = "";
  let i = 0;
  while (i < sql.length) {
    const char = sql[i]!;
    const next = sql[i + 1];
    if (char === "'" || char === '"') {
      const end = closingQuote(sql, i, char);
      if (end < 0) return UNSHOWN_SQL;
      code += "?";
      i = end;
    } else if (char === "-" && next === "-") {
      const lineEnd = sql.indexOf("\n", i);
      code += " ";
      i = lineEnd < 0 ? sql.length : lineEnd;
    } else if (char === "/" && next === "*") {
      const end = sql.indexOf("*/", i + 2);
      if (end < 0) return UNSHOWN_SQL;
      code += " ";
      i = end + 2;
    } else if (char === "[" || char === "`") {
      const end = char === "[" ? sql.indexOf("]", i + 1) : closingQuote(sql, i, "`") - 1;
      if (end < 0) return UNSHOWN_SQL;
      // A quoted name may be an alias that carries data (Codex review of a9135ca9): never print it.
      code += "?";
      i = end + 1;
    } else {
      code += char;
      i += 1;
    }
  }
  const normalized = code
    // Every numeric literal form of SQLite (hex, decimal, leading dot, exponent, digit separators), but not digits
    // inside an identifier.
    .replace(/(?<![\w.])(?:0x[0-9a-f_]+|(?:\d[\d_]*(?:\.[\d_]*)?|\.\d[\d_]*)(?:e[+-]?\d[\d_]*)?)(?![\w.])/gi, "?")
    .replace(/\s+/g, " ")
    .trim();
  // Every quoted token is replaced above; a quote left here means the text was not understood: never print it.
  if (/['"]/.test(normalized)) return UNSHOWN_SQL;
  return normalized.length > SQL_LENGTH ? `${normalized.slice(0, SQL_LENGTH)}…` : normalized;
}

/** The first frame of `stack` that is application code and not the database layer, as `src/path.ts:line`. */
/**
 * The package root: this module sits in `<root>/src/db/` when running from source and in `<root>/dist/bundle/` when
 * bundled (the bundle's source map gives stack frames as `<root>/src/...`). Two levels up is the root either way.
 */
export const QUERY_PACKAGE_ROOT = resolve(import.meta.dir, "..", "..");

/**
 * The first frame of `stack` that is this package's own code and not the database layer, as `src/path.ts:line`.
 * Frames are matched under `<root>/src/`, never by the first `src/` in the path: the installed package lives under
 * `.../node_modules/ravi.bot/` and a checkout may live under `~/src/`, and both must still name the real file.
 */
export function callSiteFromStack(stack: string | undefined, root: string = QUERY_PACKAGE_ROOT): string | null {
  if (!stack) return null;
  const own = `${root.replace(/\\/g, "/").replace(/\/+$/, "")}/src/`;
  for (const line of stack.split("\n").slice(1)) {
    // The frame is read from where the package's own `src/` starts, so the path may hold spaces, parentheses or any
    // letter (`at fn (/root/src/dir (legacy)/área.ts:3:1)`), whatever the function name looks like.
    const normalized = line.replace(/\\/g, "/");
    const start = normalized.indexOf(own);
    if (start < 0) continue;
    const match = /^(.*\.[cm]?[jt]s):(\d+)(?::\d+)?\)?\s*$/.exec(normalized.slice(start + own.length));
    if (!match) continue;
    const file = `src/${match[1]}`;
    // A path that climbs out of the package is not a call site of this package.
    if (file.split("/").includes("..")) continue;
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
  /** Marks whether statements are being timed; the router turns it on when it installs its timing. */
  setRecording(recording: boolean): void;
}

/** Windows sit on whole periods of the clock, so a report never covers more than the current and the previous one. */
function periodStart(at: number): number {
  return Math.floor(at / QUERY_WINDOW_MS) * QUERY_WINDOW_MS;
}

export function createQueryTimeWindow(now: () => number = Date.now): QueryTimeWindow {
  let current: Window = { startedAt: periodStart(now()), statements: new Map() };
  let previous: Window | null = null;
  const taps = new Set<QueryTimeWindow>();
  let recording = false;

  const rotateIfOld = (at: number) => {
    const start = periodStart(at);
    if (start === current.startedAt) return;
    previous = current.startedAt === start - QUERY_WINDOW_MS ? current : null;
    current = { startedAt: start, statements: new Map() };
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
            // Five per statement after adding both windows up, not five per window.
            .slice(0, MAX_CALLERS)
            .map(([caller, ms]) => ({ at: caller, ms: Math.round(ms) })),
        }));
      const startedAt = previous?.startedAt ?? current.startedAt;
      return {
        recording,
        windowMs: at - startedAt,
        totalMs: Math.round(all.reduce((sum, entry) => sum + entry.totalMs, 0)),
        top,
      };
    },
    reset() {
      current = { startedAt: periodStart(now()), statements: new Map() };
      previous = null;
    },
    tap(window) {
      taps.add(window);
      return () => {
        taps.delete(window);
      };
    },
    setRecording(value) {
      recording = value;
    },
  };
}

/** The router database's window, filled by `router-db.ts` and read by the daemon's lag report. */
export const routerQueryTime: QueryTimeWindow = createQueryTimeWindow();
