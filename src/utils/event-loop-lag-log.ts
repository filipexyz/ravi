/**
 * The fields the daemon logs when its event loop runs late.
 *
 * The daemon has one log: the terminal line, which PM2 writes to `~/.pm2/logs/ravi-out.log` (the JSON file log of
 * `logger.enableFileLogging` is never turned on). That line cuts every value to 80 characters except a short list of
 * keys, so a nested `attribution` object loses the time and the call site of each statement before they are printed.
 * Here each part of the attribution becomes its own field: `topSql` is the total, `topSql1`..`topSql3` one statement
 * each, capped below the redactor's limit with a declared cut.
 */

import { type QueryTimeReport, type QueryTimeWindow, routerQueryTime } from "../db/query-time-window.js";
import type { EventLoopLagMonitorOptions, EventLoopLagReport } from "./event-loop-lag.js";
import { callSiteForLog } from "./logger.js";

export const EVENT_LOOP_LAG_MESSAGE =
  "Daemon event loop is running late (in-flight work listed; not necessarily the cause)";
/** Statements named in each lag line. */
export const LAG_TOP_STATEMENTS = 3;

/**
 * The longest value a single log field may carry: the diagnostic redactor checks each value (not the whole line) and
 * replaces one over 2,048 characters with `[redacted:oversize]`, which would erase that statement. A field over this
 * is cut, and says so.
 */
export const TOP_SQL_FIELD_LIMIT = 1_800;

function capField(value: string): string {
  if (value.length <= TOP_SQL_FIELD_LIMIT) return value;
  const marker = ` …(cut at ${TOP_SQL_FIELD_LIMIT} chars)`;
  return `${value.slice(0, TOP_SQL_FIELD_LIMIT - marker.length)}${marker}`;
}

/**
 * The attribution as log fields: `topSql` is the window's total, `topSql1`..`topSql3` one statement each (time, calls,
 * worst time, normalized SQL and up to five call sites). One field per statement keeps each under the redactor's
 * limit, so a long report is cut where it is long instead of dropped whole.
 */
export function topSqlFields(report: QueryTimeReport): Record<string, string> {
  if (!report.recording) return { topSql: "not measured (database timing is off: RAVI_DB_SLOW_QUERY_DISABLE=1)" };
  const ms = (value: number) => (value >= 1000 ? `${Math.round(value / 100) / 10} s` : `${value} ms`);
  const fields: Record<string, string> = {
    topSql: `${ms(report.totalMs)} in ${Math.round(report.windowMs / 1000)} s`,
  };
  report.top.forEach((entry, index) => {
    const callers = entry.callers
      .map((caller) => `${callSiteForLog(caller.at) ?? "(unknown caller)"} ${ms(caller.ms)}`)
      .join(", ");
    fields[`topSql${index + 1}`] = capField(
      `${ms(entry.totalMs)} x${entry.calls} max ${ms(entry.maxMs)} ${entry.sql}${callers ? ` from ${callers}` : ""}`,
    );
  });
  return fields;
}

/** The lag report as log fields: the attribution's keys at the top level, never as one nested object. */
export function eventLoopLagLogFields(report: EventLoopLagReport): Record<string, unknown> {
  const { attribution, ...rest } = report;
  return { ...rest, ...(attribution ?? {}) };
}

/**
 * How the daemon reports a late event loop: the line it logs and the attribution it reads. Kept here, not inline in
 * `daemon.ts`, so the exact assembly the daemon runs (flat fields, `topSql` of the top three statements) is what the
 * tests exercise; on 04/12 that assembly was the part that lost the attribution.
 */
export function daemonEventLoopLagOptions(
  log: { warn(message: string, data?: unknown): void },
  queryTime: QueryTimeWindow = routerQueryTime,
): Pick<EventLoopLagMonitorOptions, "report" | "attribution"> {
  return {
    report: (report) => log.warn(EVENT_LOOP_LAG_MESSAGE, eventLoopLagLogFields(report)),
    attribution: () => topSqlFields(queryTime.report(LAG_TOP_STATEMENTS)),
  };
}
