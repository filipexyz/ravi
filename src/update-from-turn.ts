/**
 * `ravi update` asked from a turn (spec: runtime/update, "From a turn").
 *
 * The operator asks in their own chat ("atualiza aí") and the agent runs
 * `ravi update`. Only the operator's own turn may do it: their terminal, their
 * own direct chat, or their own `ravi sessions send|ask` relay
 * (`resolveOperatorTurn`). A contact, a routine (cron, trigger, heartbeat) or
 * another agent is refused before anything is written or started. Who asked
 * comes from the verified sender of the turn, never from the text, and no
 * channel is named here: the classification is the same for every channel.
 *
 * The update itself is the existing detached run (`handOffUpdate`, #905): the
 * daemon hands the request to a worker outside its process tree, the worker
 * rebinds daemon and channel runner and checks that both converged. The turn
 * that asked dies in that restart, so its session learns the outcome from
 * `UpdateOutcomeReporter`: the request records the session (`origin`), and the
 * daemon (the new one, or the old one when the update failed before the stop)
 * hands the result to that session as a `[System] Inform`, at least once.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { CONTRACT_EXIT_ERROR, ContractError } from "./cli/agent-contract.js";
import { UPDATE_RUN_ID_PATTERN, updateRunPaths, writeUpdateRunFile } from "./cli/update-run.js";
import { resolveOperatorTurn, type ConnectorTurnDeps } from "./link/connector-turn.js";
import { errorDiagnostic } from "./utils/error-diagnostic.js";
import { logger } from "./utils/logger.js";
import { getContext } from "./cli/context.js";
import type { RaviUpdateHandoff, RaviUpdateOptions } from "./cli/commands/update.js";

const log = logger.child("update:from-turn");

/** The session that asked for an update from a turn, recorded in the run's `request.json`. */
export interface UpdateOrigin {
  sessionName: string;
  sessionKey: string | null;
  /** Principal of the operator turn that asked (audit). */
  actorPrincipal: string;
  requestedAt: string;
}

/**
 * The operator's own turn, or a refusal. Fails closed: a turn that cannot be
 * classified is refused like a contact's.
 */
export function authorizeUpdateFromTurn(deps: ConnectorTurnDeps = {}): { actorPrincipal: string } {
  let refusal: string;
  try {
    const operator = resolveOperatorTurn({ ...deps, action: "update Ravi" });
    if (operator.ok) return { actorPrincipal: operator.turn.actorPrincipal };
    refusal = operator.error.message;
  } catch (cause) {
    refusal = `Ravi could not tell who asked in this turn (${errorDiagnostic(cause, { operation: "ravi update" }).cause}).`;
  }
  const message = `Only the operator can update Ravi from a turn, in their own direct chat or terminal. Nothing was installed or restarted. ${refusal}`;
  throw new ContractError("ravi update", "UPDATE_NOT_OPERATOR", message, CONTRACT_EXIT_ERROR, {
    ...errorDiagnostic(message, { operation: "ravi update" }),
    retryable: false,
    suggestedAction:
      "Ask the operator to request the update in their own direct chat, or to run ravi update in a terminal.",
  });
}

export interface StartUpdateFromTurnDeps {
  /** The caller's session (default: the gateway context of this call). */
  session?: () => { sessionName?: string; sessionKey?: string } | undefined;
  authorize?: () => { actorPrincipal: string };
  handOff: (options: RaviUpdateOptions, origin: UpdateOrigin) => Promise<RaviUpdateHandoff>;
  now?: () => Date;
}

/**
 * `ravi daemon update` from a turn: who asked comes first (a contact, a routine or another agent never starts an
 * install), then the session the outcome goes back to, then the detached run.
 */
export async function startUpdateFromTurn(
  options: RaviUpdateOptions,
  deps: StartUpdateFromTurnDeps,
): Promise<RaviUpdateHandoff & { origin: { sessionName: string } }> {
  const { actorPrincipal } = (deps.authorize ?? authorizeUpdateFromTurn)();
  const session = (deps.session ?? (() => getContext()))();
  const sessionName = session?.sessionName?.trim();
  if (!sessionName) {
    const message = "This turn has no session to report the update outcome to; nothing was started.";
    throw new ContractError("ravi update", "UPDATE_ORIGIN_UNKNOWN", message, CONTRACT_EXIT_ERROR, {
      ...errorDiagnostic(message, { operation: "ravi update" }),
      retryable: false,
      suggestedAction: "Ask the operator to request the update in their own direct chat or run it in a terminal.",
    });
  }
  const handoff = await deps.handOff(options, {
    sessionName,
    sessionKey: session?.sessionKey?.trim() || null,
    actorPrincipal,
    requestedAt: (deps.now?.() ?? new Date()).toISOString(),
  });
  return { ...handoff, origin: { sessionName } };
}

/** Written next to `result.json` once the session that asked was told; while it is missing the run is published again (at least once). */
export function updateRunReportedPath(runDir: string): string {
  return join(runDir, "reported.json");
}

export type UpdateOutcomeStatus = "succeeded" | "failed" | "unknown";

export interface UpdateOutcomeReport {
  runId: string;
  sessionName: string;
  status: UpdateOutcomeStatus;
}

interface RunRequestFile {
  runId?: unknown;
  requested?: unknown;
  createdAt?: unknown;
  origin?: unknown;
}

interface RunResultFile {
  status?: unknown;
  code?: unknown;
  message?: unknown;
  result?: {
    previousVersion?: unknown;
    currentVersion?: unknown;
    runtime?: { version?: unknown; rebound?: unknown; managed?: unknown };
    warnings?: unknown;
  };
}

function readJson<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    // no-cause: A missing or half-written file is read again on the next pass; the writer renames atomically.
    return null;
  }
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function parseUpdateOrigin(value: unknown): UpdateOrigin | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const sessionName = text(record.sessionName);
  const actorPrincipal = text(record.actorPrincipal);
  const requestedAt = text(record.requestedAt);
  if (!sessionName || !actorPrincipal || !requestedAt) return null;
  return { sessionName, sessionKey: text(record.sessionKey), actorPrincipal, requestedAt };
}

/** Longest piece of recorded text (a failure message, the warnings) that goes into the Inform. */
export const UPDATE_OUTCOME_TEXT_MAX = 500;

/**
 * Recorded text on one line and within `UPDATE_OUTCOME_TEXT_MAX`: it is quoted inside a `[System] Inform` line, so it
 * must not start lines of its own (defense in depth; today the update's own messages are fixed local strings).
 */
export function oneLineOutcomeText(value: string, max = UPDATE_OUTCOME_TEXT_MAX): string {
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

/** The Inform the session that asked gets. Local output of this machine's own update, not another party's text. */
export function buildUpdateOutcomeInform(input: {
  runId: string;
  status: UpdateOutcomeStatus;
  result: RunResultFile | null;
  logPath: string;
  waitedMinutes?: number;
}): string {
  const head = `[System] Inform: [from: ravi update] Update ${input.runId}`;
  const tell = "Tell the person who asked for it, in one short message.";
  if (input.status === "succeeded") {
    const result = input.result?.result;
    const previous = text(result?.previousVersion) ?? "?";
    const current = text(result?.currentVersion) ?? "?";
    const runtime = text(result?.runtime?.version);
    const warnings = Array.isArray(result?.warnings)
      ? result.warnings.filter((warning): warning is string => typeof warning === "string")
      : [];
    const runtimeLine = runtime
      ? ` Daemon and channel runner are on ${runtime} (checked by the update).`
      : " No PM2-managed daemon was rebound.";
    const warningLine = warnings.length ? ` Warnings: ${oneLineOutcomeText(warnings.join(" | "))}` : "";
    return `${head} finished: Ravi ${previous} -> ${current}.${runtimeLine}${warningLine} ${tell}`;
  }
  if (input.status === "failed") {
    const code = oneLineOutcomeText(text(input.result?.code) ?? "UPDATE_FAILED", 64);
    const message = oneLineOutcomeText(text(input.result?.message) ?? "no message recorded");
    return (
      `${head} failed (${code}): ${message} Log: ${input.logPath}. ` +
      `Do not restart the daemon or the channels by hand to get around it. ${tell}`
    );
  }
  return (
    `${head} has no recorded result after ${input.waitedMinutes ?? "?"} minutes; its outcome is unknown. ` +
    `Read the log before anything else: ${input.logPath}. Check \`ravi daemon status\` for the running version. ${tell}`
  );
}

/** Stable JetStream message id of a run's outcome Inform (duplicate collapse across a restart). */
export function updateOutcomeMessageId(runId: string): string {
  return `update-outcome:${runId}`;
}

export interface UpdateOutcomeScanInput {
  stateDir: string;
  /**
   * `messageId` is stable per run (`update-outcome:<runId>`): a publish that succeeded right before a restart, or
   * before `reported.json` could be written, is collapsed by the stream's duplicate window when the next pass
   * publishes it again.
   */
  publish: (sessionName: string, prompt: string, messageId: string) => Promise<void>;
  /**
   * The current name of the session that asked, found by its key (a session can be renamed between the request and
   * the outcome). Null when the key is unknown; the name recorded in the request is then the fallback.
   */
  sessionNameForKey?: (sessionKey: string) => string | null;
  now?: () => number;
  /** A run without a result after this long is reported as unknown (default 2 h). */
  unknownAfterMs?: number;
}

export const UPDATE_OUTCOME_UNKNOWN_AFTER_MS = 2 * 60 * 60 * 1000;

/**
 * Hands each finished update that a turn asked for to the session that asked,
 * at least once (until `reported.json` is written). Runs without `origin` (a terminal update) are left alone. A publish that
 * fails leaves the run for the next pass.
 */
export async function reportUpdateOutcomes(input: UpdateOutcomeScanInput): Promise<UpdateOutcomeReport[]> {
  const root = join(resolve(input.stateDir), "updates");
  if (!existsSync(root)) return [];
  const now = input.now ?? Date.now;
  const unknownAfterMs = input.unknownAfterMs ?? UPDATE_OUTCOME_UNKNOWN_AFTER_MS;
  const reports: UpdateOutcomeReport[] = [];
  for (const runId of readdirSync(root).sort()) {
    if (!UPDATE_RUN_ID_PATTERN.test(runId)) continue;
    const paths = updateRunPaths(runId, input.stateDir);
    const reported = updateRunReportedPath(paths.dir);
    if (existsSync(reported)) continue;
    const request = readJson<RunRequestFile>(paths.request);
    const origin = parseUpdateOrigin(request?.origin);
    if (!origin) continue;

    const result = readJson<RunResultFile>(paths.result);
    let status: UpdateOutcomeStatus | null = null;
    let waitedMinutes: number | undefined;
    if (result && (result.status === "succeeded" || result.status === "failed")) {
      status = result.status;
    } else {
      const createdAt = Date.parse(text(request?.createdAt) ?? origin.requestedAt);
      const started = Number.isFinite(createdAt) ? createdAt : safeMtime(paths.request);
      if (started !== null && now() - started >= unknownAfterMs) {
        status = "unknown";
        waitedMinutes = Math.round((now() - started) / 60_000);
      }
    }
    if (!status) continue;

    const prompt = buildUpdateOutcomeInform({ runId, status, result, logPath: paths.log, waitedMinutes });
    const target = resolveOutcomeSession(origin, input.sessionNameForKey);
    try {
      await input.publish(target, prompt, updateOutcomeMessageId(runId));
    } catch (cause) {
      log.warn("Could not hand the update outcome to the session that asked; retrying on the next pass", {
        runId,
        sessionName: target,
        error: errorDiagnostic(cause, { operation: "ravi update: report outcome" }).cause,
      });
      continue;
    }
    writeUpdateRunFile(reported, {
      runId,
      sessionName: target,
      status,
      reportedAt: new Date(now()).toISOString(),
    });
    reports.push({ runId, sessionName: target, status });
  }
  return reports;
}

/** The session the outcome goes to: the one with the recorded key, under its current name; the recorded name otherwise. */
export function resolveOutcomeSession(
  origin: UpdateOrigin,
  sessionNameForKey?: (sessionKey: string) => string | null,
): string {
  if (origin.sessionKey && sessionNameForKey) {
    try {
      const current = sessionNameForKey(origin.sessionKey)?.trim();
      if (current) return current;
    } catch (cause) {
      log.warn("Could not look up the session that asked by its key; using the recorded name", {
        sessionKey: origin.sessionKey,
        error: errorDiagnostic(cause, { operation: "ravi update: report outcome" }).cause,
      });
    }
  }
  return origin.sessionName;
}

/**
 * An update a turn asked for that has not finished yet: a request with `origin`, no result, not reported, younger
 * than the unknown limit. A second request meanwhile is refused (`UPDATE_IN_PROGRESS`) instead of starting a second
 * worker that would only fail inside.
 */
export function pendingTurnUpdateRun(
  stateDir: string,
  now: number = Date.now(),
  unknownAfterMs = UPDATE_OUTCOME_UNKNOWN_AFTER_MS,
): string | null {
  const root = join(resolve(stateDir), "updates");
  if (!existsSync(root)) return null;
  for (const runId of readdirSync(root).sort().reverse()) {
    if (!UPDATE_RUN_ID_PATTERN.test(runId)) continue;
    const paths = updateRunPaths(runId, stateDir);
    if (existsSync(paths.result) || existsSync(updateRunReportedPath(paths.dir))) continue;
    const request = readJson<RunRequestFile>(paths.request);
    if (!parseUpdateOrigin(request?.origin)) continue;
    const createdAt = Date.parse(text(request?.createdAt) ?? "");
    const started = Number.isFinite(createdAt) ? createdAt : safeMtime(paths.request);
    if (started !== null && now - started < unknownAfterMs) return runId;
  }
  return null;
}

function safeMtime(path: string): number | null {
  try {
    return statSync(path).mtimeMs;
  } catch {
    // no-cause: Without a request file there is no start time; the run is skipped until one is readable.
    return null;
  }
}

/** Daemon runner: one pass at start (the new daemon after the restart), then every `intervalMs`. */
export class UpdateOutcomeReporter {
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight: Promise<unknown> | null = null;

  constructor(
    private readonly options: Omit<UpdateOutcomeScanInput, "stateDir"> & {
      stateDir: () => string;
      intervalMs?: number;
    },
  ) {}

  start(): void {
    if (this.timer) return;
    void this.tick();
    this.timer = setInterval(() => void this.tick(), this.options.intervalMs ?? 30_000);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async tick(): Promise<UpdateOutcomeReport[]> {
    if (this.inFlight) return [];
    const run = reportUpdateOutcomes({ ...this.options, stateDir: this.options.stateDir() });
    this.inFlight = run;
    try {
      const reports = await run;
      for (const report of reports) log.info("Update outcome handed to the session that asked", { ...report });
      return reports;
    } catch (cause) {
      log.warn("Update outcome pass failed", {
        error: errorDiagnostic(cause, { operation: "ravi update: report outcome" }).cause,
      });
      return [];
    } finally {
      this.inFlight = null;
    }
  }
}
