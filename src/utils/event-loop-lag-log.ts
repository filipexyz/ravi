/**
 * The fields the daemon logs when its event loop runs late.
 *
 * The daemon has one log: the terminal line, which PM2 writes to `~/.pm2/logs/ravi-out.log` (the JSON file log of
 * `logger.enableFileLogging` is never turned on). That line cuts every value to 80 characters except a short list of
 * keys, so a nested `attribution` object loses the time and the call site of each statement before they are printed.
 * Here each part of the attribution becomes its own field, and the statements are one compact string under `topSql`,
 * which the logger prints in full.
 */

import { type QueryTimeReport, type QueryTimeWindow, routerQueryTime } from "../db/query-time-window.js";
import type { EventLoopLagMonitorOptions, EventLoopLagReport } from "./event-loop-lag.js";

export const EVENT_LOOP_LAG_MESSAGE =
  "Daemon event loop is running late (in-flight work listed; not necessarily the cause)";
/** Statements named in each lag line. */
export const LAG_TOP_STATEMENTS = 3;

/** `1.8 s x2 max 900 ms SELECT ... from src/a.ts:7 1.2 s, src/b.ts:9 600 ms | ...`, most expensive first. */
export function formatTopSql(report: QueryTimeReport): string {
  if (!report.recording) return "not measured (database timing is off: RAVI_DB_SLOW_QUERY_DISABLE=1)";
  const ms = (value: number) => (value >= 1000 ? `${Math.round(value / 100) / 10} s` : `${value} ms`);
  const statements = report.top.map((entry) => {
    const callers = entry.callers.map((caller) => `${caller.at} ${ms(caller.ms)}`).join(", ");
    return `${ms(entry.totalMs)} x${entry.calls} max ${ms(entry.maxMs)} ${entry.sql}${callers ? ` from ${callers}` : ""}`;
  });
  return `${ms(report.totalMs)} in ${Math.round(report.windowMs / 1000)} s${statements.length > 0 ? `: ${statements.join(" | ")}` : ""}`;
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
    attribution: () => ({ topSql: formatTopSql(queryTime.report(LAG_TOP_STATEMENTS)) }),
  };
}
