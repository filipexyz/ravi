import {
  errorDiagnostic,
  projectDiagnosticContext,
  projectFailureDiagnostic,
  redactDiagnosticText,
} from "./error-diagnostic.js";
import { safeDiagnosticField } from "../../packages/ravi-os-sdk/src/diagnostic-redactor.js";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

type LogLevel = "debug" | "info" | "warn" | "error";
type TerminalStream = "stdout" | "stderr";

const LEVEL_PRIORITY: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

// ANSI colors for terminal
const COLORS = {
  reset: "\x1b[0m",
  dim: "\x1b[2m",
  debug: "\x1b[36m", // cyan
  info: "\x1b[32m", // green
  warn: "\x1b[33m", // yellow
  error: "\x1b[31m", // red
  context: "\x1b[35m", // magenta
};

// Log file path
const LOG_DIR = join(homedir(), ".ravi", "logs");
const LOG_FILE = join(LOG_DIR, "ravi.log");
const TERMINAL_DEFAULT_VALUE_LIMIT = 80;
const TERMINAL_LONG_VALUE_LIMIT = 4096;

/** Context that persists across log calls */
interface LogContext {
  sessionKey?: string;
  agentId?: string;
  [key: string]: unknown;
}

/** Operational instrumentation is separate from the diagnostic wire context. */
function projectOperationalLogData(source: unknown): Record<string, string | number | boolean> {
  const result: Record<string, string | number | boolean> = {};
  const operation = projectDiagnosticContext({ operation: safeDiagnosticField(source, "operation") }).operation;
  if (operation) result.operation = operation;
  const sqliteCode = safeDiagnosticField(source, "sqliteCode");
  if (typeof sqliteCode === "string" && /^SQLITE_[A-Z][A-Z0-9_]{0,63}$/.test(sqliteCode))
    result.sqliteCode = sqliteCode;
  const willRetry = safeDiagnosticField(source, "willRetry");
  if (typeof willRetry === "boolean") result.willRetry = willRetry;
  for (const key of ["sqliteErrno", "attempt", "suppressed"] as const) {
    const value = safeDiagnosticField(source, key);
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) result[key] = value;
  }
  for (const key of ["statementsAgeMs", "rssMb", "heapUsedMb", "heapTotalMb", "externalMb"] as const) {
    const value = safeDiagnosticField(source, key);
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) result[key] = value;
  }
  // A slow-query line (router-db): its duration, the statement method and the src/ call site, each validated, so this
  // stays a projection of typed instrumentation. The SQL text itself is never printed at this boundary.
  const ms = safeDiagnosticField(source, "ms");
  if (typeof ms === "number" && Number.isFinite(ms) && ms >= 0) result.ms = ms;
  const method = safeDiagnosticField(source, "method");
  if (typeof method === "string" && /^(run|get|all|values|iterate|exec)$/.test(method)) result.method = method;
  const at = safeDiagnosticField(source, "at");
  // A call site is `src/<path>.ts:<line>` inside the package, checked by structure: no `..` or `.` segment, no
  // control or invisible format character; any other character a file name may hold (letters of any script with their
  // combining marks, spaces, parentheses, `..` inside a name) is kept. A very long one keeps its tail (file and line)
  // with a declared cut, the same at every level.
  const shownAt = callSiteForLog(at);
  // Redacted like every other printed value: a credential-shaped run inside a path never leaves at any level.
  if (shownAt !== undefined) result.at = redactDiagnosticText(shownAt);
  // The lag line's numbers stay; its statements (`topSql`, `topSql1`..) carry SQL text, which this level never prints,
  // so the line says they were left out instead of reading as "no slow statement".
  for (const key of ["maxLagMs", "lateTicks", "inFlightCount"] as const) {
    const value = safeDiagnosticField(source, key);
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) result[key] = value;
  }
  if (typeof safeDiagnosticField(source, "topSql") === "string") result.topSql = TOP_SQL_OMITTED_AT_ERROR;
  return result;
}

/** Whether `at` has the shape `callSiteFromStack` and `callSiteForLog` produce: `src/…/file.ts:line` or its `…` cut form. */
export function isLogCallSite(at: unknown): at is string {
  if (typeof at !== "string") return false;
  if (!/^(?:src\/|…)[^\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]+\.[cm]?[jt]s:\d{1,6}$/u.test(at)) return false;
  const path = at.slice(0, at.lastIndexOf(":"));
  return !path.split("/").some((segment) => segment === ".." || segment === ".");
}

/** What an error-level line prints in place of the statements of a lag report. */
export const TOP_SQL_OMITTED_AT_ERROR = "omitted at error level (statements are only printed below error)";

class Logger {
  private static globalLevel: LogLevel = "info";
  private static fileLogging = false;
  // stdout is reserved for user-facing CLI payloads and machine-readable protocols.
  private static terminalStream: TerminalStream = "stderr";
  private prefix: string;
  private context: LogContext;

  constructor(prefix = "ravi", context: LogContext = {}) {
    this.prefix = prefix;
    this.context = context;
  }

  static setGlobalLevel(level: LogLevel): void {
    Logger.globalLevel = level;
  }

  static setTerminalStream(stream: TerminalStream): void {
    Logger.terminalStream = stream;
  }

  setTerminalStream(stream: TerminalStream): void {
    Logger.terminalStream = stream;
  }

  static enableFileLogging(): void {
    try {
      mkdirSync(LOG_DIR, { recursive: true });
      Logger.fileLogging = true;
    } catch {
      console.error("Failed to create log directory");
    }
  }

  setLevel(level: LogLevel): void {
    Logger.globalLevel = level;
  }

  private shouldLog(level: LogLevel): boolean {
    return LEVEL_PRIORITY[level] >= LEVEL_PRIORITY[Logger.globalLevel];
  }

  private normalizeLogData(data?: unknown, seen = new Set<unknown>()): unknown {
    if (data instanceof Error) {
      return { error: errorDiagnostic(data).cause, ...errorDiagnostic(data) };
    }
    if (typeof data === "string") return redactDiagnosticText(data);
    if (!data || typeof data !== "object") return data;
    if (seen.has(data) || seen.size >= 32) return "[redacted:recursive]";
    seen.add(data);
    if (Array.isArray(data)) return data.slice(0, 32).map((value) => this.normalizeLogData(value, seen));
    const source = data as Record<string, unknown>;
    if (
      typeof source.message === "string" &&
      (source.code !== undefined || source.cause !== undefined || source.status !== undefined)
    )
      return projectFailureDiagnostic(source);
    const normalized: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(data).slice(0, 64)) {
      if (/^(?:stack|headers|cookies?|body|request|response)$/i.test(key)) continue;
      if (value instanceof Error || key === "error") {
        const diagnostic = errorDiagnostic(value);
        if (key === "error") Object.assign(normalized, { error: diagnostic.cause, ...diagnostic });
        else normalized[key] = diagnostic;
      } else normalized[key] = this.normalizeLogData(value, seen);
    }
    return normalized;
  }

  private formatForTerminal(level: LogLevel, message: string, data?: unknown): string {
    const now = new Date();
    const time = now.toTimeString().slice(0, 8); // HH:MM:SS
    const color = COLORS[level];
    const levelStr = level.toUpperCase().padEnd(5);

    // Build context string from persistent context + data
    const merged = {
      ...(this.normalizeLogData(this.context) as LogContext),
      ...(typeof data === "object" && data ? data : {}),
    };
    const contextParts: string[] = [];

    // Prioritize important fields
    if (merged.sessionKey) {
      contextParts.push(`session=${merged.sessionKey}`);
      delete merged.sessionKey;
    }
    if (merged.agentId) {
      contextParts.push(`agent=${merged.agentId}`);
      delete merged.agentId;
    }

    // Add remaining fields
    for (const [k, v] of Object.entries(merged)) {
      if (v !== undefined && v !== null) {
        const val = typeof v === "string" ? v : JSON.stringify(v);
        const maxLength =
          k === "cause" ||
          k === "error" ||
          k === "context" ||
          k === "stack" ||
          k.endsWith("Stack") ||
          k === "failureDetails" ||
          k === "rawEventErrors" ||
          k === "line" ||
          k === "chunk" ||
          k === "sql" ||
          k === "at" ||
          /^topSql\d*$/.test(k)
            ? TERMINAL_LONG_VALUE_LIMIT
            : TERMINAL_DEFAULT_VALUE_LIMIT;
        const truncated = val.length > maxLength ? val.slice(0, maxLength - 3) + "..." : val;
        contextParts.push(`${k}=${truncated}`);
      }
    }

    const contextStr = contextParts.length > 0 ? ` ${COLORS.dim}${contextParts.join(" ")}${COLORS.reset}` : "";

    return `${COLORS.dim}${time}${COLORS.reset} ${color}${levelStr}${COLORS.reset} [${this.prefix}] ${message}${contextStr}`;
  }

  private formatForFile(level: LogLevel, message: string, data?: unknown): string {
    const timestamp = new Date().toISOString();
    const merged = {
      ...(this.normalizeLogData(this.context) as LogContext),
      ...(typeof data === "object" && data ? data : {}),
    };

    const entry = {
      t: timestamp,
      l: level,
      p: this.prefix,
      m: message,
      ...merged,
    };

    return JSON.stringify(entry);
  }

  private writeToFile(line: string): void {
    if (!Logger.fileLogging) return;
    try {
      appendFileSync(LOG_FILE, line + "\n");
    } catch {
      // Silently fail file logging
    }
  }

  private writeToTerminal(line: string): void {
    const stream = Logger.terminalStream === "stdout" ? process.stdout : process.stderr;
    stream.write(`${line}\n`);
  }

  private log(level: LogLevel, message: string, data?: unknown): void {
    if (!this.shouldLog(level)) return;

    // Error-level metadata is an untrusted exception boundary. Keep only the
    // diagnostic plus typed instrumentation/correlation, never arbitrary data.
    let normalizedData: unknown;
    const errorSource =
      level === "error" && data && typeof data === "object" ? (data as Record<string, unknown>) : undefined;
    // An error line without an exception (a slow query, a refusal) is operational data, not a failure to diagnose:
    // projecting it as one printed "Error object has no message or cause" in every field and hid the line's own facts.
    const carriesFailure =
      errorSource !== undefined &&
      (safeDiagnosticField(errorSource, "error") !== undefined ||
        safeDiagnosticField(errorSource, "cause") !== undefined ||
        typeof safeDiagnosticField(errorSource, "message") === "string");
    if (errorSource !== undefined && !carriesFailure) {
      const correlation: Record<string, unknown> = {};
      for (const key of ["sessionKey", "agentId", "requestId", "command"] as const) {
        const value = safeDiagnosticField(errorSource, key);
        if (typeof value === "string") correlation[key] = redactDiagnosticText(value);
      }
      normalizedData = { ...projectOperationalLogData(errorSource), ...correlation };
    } else if (level === "error" && data && typeof data === "object") {
      const source = data as Record<string, unknown>;
      const diagnostic = errorDiagnostic(
        safeDiagnosticField(source, "error") ?? safeDiagnosticField(source, "cause") ?? data,
      );
      const projected = projectFailureDiagnostic(source);
      const correlation: Record<string, unknown> = {};
      for (const key of ["sessionKey", "agentId", "requestId", "command"] as const) {
        const value = safeDiagnosticField(source, key);
        if (typeof value === "string") correlation[key] = redactDiagnosticText(value);
      }
      normalizedData = {
        ...projectOperationalLogData(source),
        ...correlation,
        ...projected,
        ...diagnostic,
        ...(safeDiagnosticField(source, "context") ? { context: projected.context } : {}),
        error: diagnostic.cause,
        failureDetails: diagnostic.cause,
      };
    } else normalizedData = this.normalizeLogData(data);
    const terminalLine = this.formatForTerminal(level, redactDiagnosticText(message), normalizedData);
    const fileLine = this.formatForFile(level, redactDiagnosticText(message), normalizedData);

    this.writeToTerminal(terminalLine);
    this.writeToFile(fileLine);
  }

  debug(message: string, data?: unknown): void {
    this.log("debug", message, data);
  }

  info(message: string, data?: unknown): void {
    this.log("info", message, data);
  }

  warn(message: string, data?: unknown): void {
    this.log("warn", message, data);
  }

  error(message: string, data?: unknown): void {
    this.log("error", message, data);
  }

  /**
   * Create a child logger with additional prefix
   */
  child(prefix: string): Logger {
    return new Logger(`${this.prefix}:${prefix}`, { ...this.context });
  }

  /**
   * Create a child logger with persistent context
   * Context fields appear in all subsequent logs
   */
  withContext(ctx: LogContext): Logger {
    return new Logger(this.prefix, { ...this.context, ...ctx });
  }
}

export const logger = new Logger();
export type { LogLevel, LogContext, Logger, TerminalStream };

/** Longest call site printed whole; past it, the tail (file and line) is kept after a declared cut. */
export const CALL_SITE_LOG_LIMIT = 600;

/**
 * The call site as printed on every level, the one function warning and error lines both use: `undefined` when the
 * value is not a call site (`isLogCallSite`: a `.`/`..` segment, a control, format or separator character), else
 * whole, or `…` plus its tail when longer than the limit. The cut never splits a code point: a tail that would start on
 * the second half of a surrogate pair starts one unit later (a lone half failed the check and dropped the whole call
 * site at error level; Codex review of 7664a3d8, B2).
 */
export function callSiteForLog(at: unknown): string | undefined {
  if (!isLogCallSite(at)) return undefined;
  if (at.length <= CALL_SITE_LOG_LIMIT) return at;
  let start = at.length - (CALL_SITE_LOG_LIMIT - 1);
  const unit = at.charCodeAt(start);
  if (unit >= 0xdc00 && unit <= 0xdfff) start += 1;
  return `…${at.slice(start)}`;
}
