/**
 * Runs one app's prompt hook: the operation's command, without a shell, with the request on stdin and the answer on
 * stdout. The child gets no context key and no secret-looking variable (spec apps/hooks); it is killed, with its
 * process group, when the time runs out or when it writes past the size limit. Every failure comes back as a code and
 * a cause, never as a throw: a hook never takes the turn down.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { dirname } from "node:path";
import { resolveRaviAppCommand } from "../command.js";
import { readScriptSource } from "../script-operation.js";
import { AppScriptError, runAppScript } from "../script-sandbox.js";
import { errorDiagnostic, redactDiagnosticText } from "../../utils/error-diagnostic.js";
import { getRaviStateDir } from "../../utils/paths.js";
import type { RaviAppManifestRecord } from "../types.js";
import {
  APP_HOOK_PROCESS_ENV,
  type AppHookFailureCode,
  APP_HOOK_PROMPT_RESPONSE_SCHEMA,
  APP_HOOK_SCRIPT_STARTUP_MS,
  APP_HOOK_TOOL_BEFORE_RESPONSE_SCHEMA,
  APP_TOOL_BEFORE_HOOK_MAX_APP_BYTES,
  APP_TOOL_BEFORE_HOOK_MAX_TEXT_BYTES,
  type AppToolBeforeDecision,
  type AppToolBeforeHookDeclaration,
  type AppToolBeforeHookOutcome,
  type AppToolBeforeHookRequest,
  APP_HOOK_STDERR_TAIL_BYTES,
  APP_PROMPT_HOOK_BLOCK_NAME_PATTERN,
  APP_PROMPT_HOOK_CACHE_SCOPES,
  APP_PROMPT_HOOK_MAX_CACHE_TTL_SEC,
  APP_PROMPT_HOOK_MAX_APP_BYTES,
  APP_PROMPT_HOOK_MAX_BLOCK_BYTES,
  APP_PROMPT_HOOK_MAX_BLOCKS,
  type AppPromptHookBlock,
  type AppPromptHookCache,
  type AppPromptHookCacheScope,
  type AppPromptHookDeclaration,
  type AppPromptHookOutcome,
  type AppPromptHookRequest,
  type AppToolAfterHookDeclaration,
  type AppToolAfterHookOutcome,
  type AppToolAfterHookRequest,
} from "./types.js";

/**
 * The only variables a hook child gets from the daemon (allowlist, never a denylist): where to find programs, the
 * locale, the time zone, a temp dir and the terminal type. Everything else stays out: credentials (SSH_*, AWS_*,
 * DATABASE_URL, *_TOKEN, *_KEY, *_SECRET...), every RAVI_* variable (the turn's identity and context key included) and
 * whatever else the daemon carries. HOME is the app's own directory, never the operator's, and RAVI_APP_HOOK=1 makes
 * any `ravi` command the hook runs fail closed (no default credential, no operator terminal path).
 */
/** After a kill, how long the run waits for the pipes to close before it settles without them. */
const APP_HOOK_KILL_GRACE_MS = 250;

const APP_HOOK_ENV_ALLOWLIST = new Set(["PATH", "LANG", "LANGUAGE", "TZ", "TMPDIR", "TERM"]);
const APP_HOOK_ENV_LOCALE = /^LC_[A-Z]+$/;

/** The child's environment: only the allowlist from `source`, and HOME set to `home` (the app's directory). */
export function buildAppHookEnv(source: NodeJS.ProcessEnv, home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (APP_HOOK_ENV_ALLOWLIST.has(key) || APP_HOOK_ENV_LOCALE.test(key)) env[key] = value;
  }
  env.HOME = home;
  env[APP_HOOK_PROCESS_ENV] = "1";
  return env;
}

/**
 * The env of a hook that holds its own key (PR 6): the allowlisted env plus that key and the installation's state
 * directory. HOME is the app's folder, so without `RAVI_STATE_DIR` a `ravi` command in the hook would look for the
 * state under the app and never find its own key. Nothing else is added: no turn identity, no credential.
 */
export function keyedAppHookEnv(source: NodeJS.ProcessEnv, home: string, contextKey: string): NodeJS.ProcessEnv {
  return { ...buildAppHookEnv(source, home), RAVI_CONTEXT_KEY: contextKey, RAVI_STATE_DIR: getRaviStateDir(source) };
}

interface RawRun {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly tooLarge: boolean;
  readonly spawnError: string | null;
}

function killGroup(pid: number | undefined): void {
  if (!pid) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // no-cause: the group is already gone (it exited on its own); nothing is left to kill.
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // no-cause: the process is already gone; there is nothing left to kill.
    }
  }
}

function spawnHook(
  executable: string,
  argv: string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    stdin: string;
    timeoutMs: number;
    maxStdoutBytes: number;
    /** The answer is ignored (`toolAfter`): stdout is drained and thrown away, and its size is no failure. */
    discardStdout?: boolean;
  },
): Promise<RawRun> {
  return new Promise((resolveRun) => {
    let stdoutBytes = 0;
    const stdout: Buffer[] = [];
    let stderr = "";
    let timedOut = false;
    let tooLarge = false;
    let spawnError: string | null = null;
    let settled = false;
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(executable, argv, {
        cwd: options.cwd,
        env: options.env,
        shell: false,
        // Its own process group, so the timeout also kills what the command started (a wrapper script's child).
        detached: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      resolveRun({
        exitCode: null,
        signal: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        tooLarge: false,
        spawnError: appHookErrorCause(error, "apps.hooks.spawn"),
      });
      return;
    }
    const finish = (exitCode: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveRun({
        exitCode,
        signal,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr,
        timedOut,
        tooLarge,
        spawnError,
      });
    };
    // A process the hook started in a session of its own (setsid, a daemon) escapes the group kill and can hold the
    // pipes open, so `close` never comes: after the kill, the run settles anyway once the grace is over.
    const settleAfterKill = () => {
      const grace = setTimeout(() => {
        if (settled) return;
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(null, "SIGKILL");
      }, APP_HOOK_KILL_GRACE_MS);
      grace.unref?.();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child.pid);
      settleAfterKill();
    }, options.timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => {
      if (options.discardStdout) return;
      if (tooLarge) return;
      stdoutBytes += chunk.length;
      if (stdoutBytes > options.maxStdoutBytes) {
        tooLarge = true;
        killGroup(child.pid);
        settleAfterKill();
        return;
      }
      stdout.push(chunk);
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-APP_HOOK_STDERR_TAIL_BYTES * 2);
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(options.stdin);
    child.on("error", (error) => {
      spawnError = error.message;
      finish(null, null);
    });
    child.on("close", (exitCode, signal) => finish(exitCode, signal));
  });
}

function tail(text: string): string {
  const buffer = Buffer.from(text.trim(), "utf8");
  if (buffer.length <= APP_HOOK_STDERR_TAIL_BYTES) return buffer.toString("utf8");
  return buffer.subarray(buffer.length - APP_HOOK_STDERR_TAIL_BYTES).toString("utf8");
}

/** The failure outcome of a hook; built in one place so every failure carries the cause, the reason and the time. */
export function appHookFailure(
  code: AppHookFailureCode,
  cause: string,
  reason: string,
  ms: number,
): Extract<AppPromptHookOutcome, { ok: false }> {
  return { ok: false, code, cause, reason, ms };
}

/** The cause of a thrown error, redacted the way every Ravi diagnostic is. */
export function appHookErrorCause(error: unknown, operation: string): string {
  return errorDiagnostic(error, { operation }).cause;
}

function invalidOutput(cause: string): { ok: false; code: "APP_HOOK_OUTPUT_INVALID"; cause: string } {
  return { ok: false, code: "APP_HOOK_OUTPUT_INVALID", cause };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

type ParsedPromptHookResponse =
  | { ok: true; blocks: AppPromptHookBlock[]; cache?: AppPromptHookCache }
  | { ok: false; code: "APP_HOOK_OUTPUT_INVALID" | "APP_HOOK_OUTPUT_TOO_LARGE"; cause: string };

/** The blocks of a response, or the reason the response is refused. Exported for the tests. */
export function parsePromptHookResponse(stdout: string): ParsedPromptHookResponse {
  const trimmed = stdout.trim();
  if (!trimmed)
    return { ok: false, code: "APP_HOOK_OUTPUT_INVALID", cause: "stdout was empty; expected one JSON object." };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    return invalidOutput(`stdout is not JSON (${appHookErrorCause(error, "apps.hooks.prompt.parse")}).`);
  }
  return parsePromptHookValue(parsed, "stdout");
}

/** The same check for a response that is already a value (a script hook's `result`). */
export function parsePromptHookValue(parsed: unknown, where: string): ParsedPromptHookResponse {
  if (!isObject(parsed)) return { ok: false, code: "APP_HOOK_OUTPUT_INVALID", cause: `${where} is not a JSON object.` };
  if (parsed.schema !== APP_HOOK_PROMPT_RESPONSE_SCHEMA) {
    return {
      ok: false,
      code: "APP_HOOK_OUTPUT_INVALID",
      cause: `schema must be "${APP_HOOK_PROMPT_RESPONSE_SCHEMA}".`,
    };
  }
  if (!Array.isArray(parsed.blocks)) {
    return { ok: false, code: "APP_HOOK_OUTPUT_INVALID", cause: "blocks must be an array ([] for nothing this turn)." };
  }
  if (parsed.blocks.length > APP_PROMPT_HOOK_MAX_BLOCKS) {
    return {
      ok: false,
      code: "APP_HOOK_OUTPUT_TOO_LARGE",
      cause: `${parsed.blocks.length} blocks; at most ${APP_PROMPT_HOOK_MAX_BLOCKS}.`,
    };
  }
  const blocks: AppPromptHookBlock[] = [];
  const names = new Set<string>();
  for (const [index, block] of parsed.blocks.entries()) {
    if (!isObject(block)) {
      return { ok: false, code: "APP_HOOK_OUTPUT_INVALID", cause: `blocks[${index}] is not an object.` };
    }
    if (typeof block.name !== "string" || !APP_PROMPT_HOOK_BLOCK_NAME_PATTERN.test(block.name)) {
      return {
        ok: false,
        code: "APP_HOOK_OUTPUT_INVALID",
        cause: `blocks[${index}].name must match ${APP_PROMPT_HOOK_BLOCK_NAME_PATTERN.source}.`,
      };
    }
    if (names.has(block.name)) {
      return { ok: false, code: "APP_HOOK_OUTPUT_INVALID", cause: `blocks[${index}].name "${block.name}" repeats.` };
    }
    if (typeof block.text !== "string") {
      return { ok: false, code: "APP_HOOK_OUTPUT_INVALID", cause: `blocks[${index}].text must be a string.` };
    }
    const bytes = Buffer.byteLength(block.text, "utf8");
    if (bytes > APP_PROMPT_HOOK_MAX_BLOCK_BYTES) {
      return {
        ok: false,
        code: "APP_HOOK_OUTPUT_TOO_LARGE",
        cause: `block "${block.name}" has ${bytes} bytes; at most ${APP_PROMPT_HOOK_MAX_BLOCK_BYTES}.`,
      };
    }
    names.add(block.name);
    blocks.push({ name: block.name, text: block.text });
  }
  const cache = parseCacheRequest(parsed.cache);
  if (!cache.ok) return { ok: false, code: "APP_HOOK_OUTPUT_INVALID", cause: cache.cause };
  return { ok: true, blocks, ...(cache.cache ? { cache: cache.cache } : {}) };
}

/** The `cache` of a response: absent or scope `turn` means no cache; anything else is checked, never guessed. */
function parseCacheRequest(value: unknown): { ok: true; cache?: AppPromptHookCache } | { ok: false; cause: string } {
  if (value === undefined) return { ok: true };
  if (!isObject(value)) return { ok: false, cause: "cache must be an object with scope and ttlSec." };
  for (const key of Object.keys(value)) {
    if (key !== "scope" && key !== "ttlSec") return { ok: false, cause: `cache.${key} is not a known field.` };
  }
  const scope = value.scope === undefined ? "turn" : value.scope;
  if (typeof scope !== "string" || !(APP_PROMPT_HOOK_CACHE_SCOPES as readonly string[]).includes(scope)) {
    return { ok: false, cause: `cache.scope must be one of ${APP_PROMPT_HOOK_CACHE_SCOPES.join(", ")}.` };
  }
  if (scope === "turn") return { ok: true };
  const ttl = value.ttlSec;
  if (typeof ttl !== "number" || !Number.isInteger(ttl) || ttl < 1 || ttl > APP_PROMPT_HOOK_MAX_CACHE_TTL_SEC) {
    return { ok: false, cause: `cache.ttlSec must be an integer from 1 to ${APP_PROMPT_HOOK_MAX_CACHE_TTL_SEC}.` };
  }
  return { ok: true, cache: { ttlSec: ttl, scope: scope as AppPromptHookCacheScope } };
}

type HookFailure = Extract<AppPromptHookOutcome, { ok: false }>;

/**
 * Runs the hook operation's command once: request on stdin, raw stdout back. Every failure before the answer is read
 * (no command, spawn error, timeout, too much output, non-zero exit) comes back as a failure outcome; never throws.
 */
async function runHookProcess(
  app: RaviAppManifestRecord,
  operationId: string,
  input: {
    stdin: string;
    timeoutMs: number;
    maxStdoutBytes: number;
    env?: NodeJS.ProcessEnv;
    now?: () => number;
    /** The hook's own key (PR 6, prompt hook only), set only when it was issued; never the turn's. */
    contextKey?: string;
  },
): Promise<{ ok: true; stdout: string; ms: number } | HookFailure> {
  const now = input.now ?? Date.now;
  const startedAt = now();
  const elapsed = () => Math.max(0, now() - startedAt);
  const operations = app.manifest?.operations;
  const operation =
    operations && typeof operations === "object" && !Array.isArray(operations)
      ? (operations as Record<string, unknown>)[operationId]
      : undefined;
  const command = isObject(operation) && typeof operation.command === "string" ? operation.command.trim() : "";
  if (!command) {
    return {
      ok: false,
      code: "APP_HOOK_SPAWN_FAILED",
      cause: `operation ${operationId} declares no command.`,
      reason: "o gancho não declara comando",
      ms: elapsed(),
    };
  }
  let invocation: ReturnType<typeof resolveRaviAppCommand>;
  try {
    invocation = resolveRaviAppCommand(command);
  } catch (error) {
    return appHookFailure(
      "APP_HOOK_SPAWN_FAILED",
      `cannot resolve the command of ${operationId}: ${appHookErrorCause(error, "apps.hooks.resolve")}`,
      "o comando do gancho não pôde ser resolvido",
      elapsed(),
    );
  }
  const run = await spawnHook(invocation.executable, invocation.argv, {
    cwd: dirname(app.path),
    env: input.contextKey
      ? keyedAppHookEnv(input.env ?? process.env, dirname(app.path), input.contextKey)
      : buildAppHookEnv(input.env ?? process.env, dirname(app.path)),
    stdin: input.stdin,
    timeoutMs: input.timeoutMs,
    maxStdoutBytes: input.maxStdoutBytes,
  });
  const ms = elapsed();
  if (run.spawnError !== null && !run.timedOut) {
    return {
      ok: false,
      code: "APP_HOOK_SPAWN_FAILED",
      cause: `could not start ${invocation.displayCommand}: ${run.spawnError}`,
      reason: "o gancho não pôde ser iniciado",
      ms,
    };
  }
  if (run.timedOut) {
    return {
      ok: false,
      code: "APP_HOOK_TIMEOUT",
      cause: `no answer within ${input.timeoutMs} ms; the process was killed.`,
      reason: `tempo esgotado em ${input.timeoutMs} ms`,
      ms,
    };
  }
  if (run.tooLarge) {
    return {
      ok: false,
      code: "APP_HOOK_OUTPUT_TOO_LARGE",
      cause: `stdout passed ${input.maxStdoutBytes} bytes; the whole answer was dropped.`,
      reason: `resposta acima de ${input.maxStdoutBytes} bytes`,
      ms,
    };
  }
  if (run.exitCode !== 0) {
    const how = run.exitCode === null ? `signal ${run.signal ?? "unknown"}` : `exit ${run.exitCode}`;
    // Redacted like every Ravi diagnostic: the tail goes to the trace, and a hook may print a secret to stderr.
    const stderrTail = redactDiagnosticText(tail(run.stderr));
    return {
      ok: false,
      code: "APP_HOOK_FAILED",
      cause: `the hook ended with ${how}${stderrTail ? `: ${stderrTail}` : " and wrote nothing to stderr"}.`,
      reason: `o gancho falhou (${how})`,
      ms,
      exitCode: run.exitCode,
      stderrTail,
    };
  }
  return { ok: true, stdout: run.stdout, ms };
}

/** Runs the prompt hook of `app` for one turn. Never throws. */
export async function runAppPromptHook(
  app: RaviAppManifestRecord,
  hook: AppPromptHookDeclaration,
  request: AppPromptHookRequest,
  options: {
    env?: NodeJS.ProcessEnv;
    now?: () => number;
    /** The hook's own key (PR 6), set only when the hook asked for one and it was issued; never the turn's. */
    contextKey?: string;
  } = {},
): Promise<AppPromptHookOutcome> {
  const now = options.now ?? Date.now;
  // A script hook runs in the QuickJS sandbox, not as a command (spec apps/hooks).
  if (hook.interface === "script") return runScriptHook(app, hook, request, now(), now);
  const run = await runHookProcess(app, hook.operation, {
    stdin: `${JSON.stringify(request)}\n`,
    timeoutMs: hook.timeoutMs,
    maxStdoutBytes: APP_PROMPT_HOOK_MAX_APP_BYTES,
    env: options.env,
    now: options.now,
    ...(options.contextKey ? { contextKey: options.contextKey } : {}),
  });
  if (!run.ok) return run;
  const parsed = parsePromptHookResponse(run.stdout);
  if (!parsed.ok) {
    return {
      ok: false,
      code: parsed.code,
      cause: parsed.cause,
      reason: parsed.code === "APP_HOOK_OUTPUT_TOO_LARGE" ? "resposta grande demais" : "resposta inválida",
      ms: run.ms,
    };
  }
  return { ok: true, blocks: parsed.blocks, ms: run.ms, ...(parsed.cache ? { cache: parsed.cache } : {}) };
}

/** The decision of a tool-before response, or the reason it is refused. Exported for the tests. */
export function parseToolBeforeHookResponse(
  stdout: string,
):
  | { ok: true; decision: AppToolBeforeDecision }
  | { ok: false; code: "APP_HOOK_OUTPUT_INVALID" | "APP_HOOK_OUTPUT_TOO_LARGE"; cause: string } {
  const trimmed = stdout.trim();
  if (!trimmed)
    return { ok: false, code: "APP_HOOK_OUTPUT_INVALID", cause: "stdout was empty; expected one JSON object." };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    return invalidOutput(`stdout is not JSON (${appHookErrorCause(error, "apps.hooks.tool-before.parse")}).`);
  }
  if (!isObject(parsed)) return { ok: false, code: "APP_HOOK_OUTPUT_INVALID", cause: "stdout is not a JSON object." };
  if (parsed.schema !== APP_HOOK_TOOL_BEFORE_RESPONSE_SCHEMA) {
    return {
      ok: false,
      code: "APP_HOOK_OUTPUT_INVALID",
      cause: `schema must be "${APP_HOOK_TOOL_BEFORE_RESPONSE_SCHEMA}".`,
    };
  }
  const text = (field: "reason" | "result") => {
    const value = parsed[field as keyof typeof parsed];
    if (typeof value !== "string" || !value.trim()) {
      return { error: `${field} must be a non-empty string for decision "${String(parsed.decision)}".` };
    }
    const bytes = Buffer.byteLength(value, "utf8");
    if (bytes > APP_TOOL_BEFORE_HOOK_MAX_TEXT_BYTES) {
      return { tooLarge: `${field} has ${bytes} bytes; at most ${APP_TOOL_BEFORE_HOOK_MAX_TEXT_BYTES}.` };
    }
    return { value };
  };
  switch (parsed.decision) {
    case "continue":
      return { ok: true, decision: { decision: "continue" } };
    case "modify":
      if (!isObject(parsed.input)) {
        return {
          ok: false,
          code: "APP_HOOK_OUTPUT_INVALID",
          cause: 'input must be the whole new tool input (a JSON object) for decision "modify".',
        };
      }
      return { ok: true, decision: { decision: "modify", input: parsed.input } };
    case "block":
    case "respond": {
      const field = parsed.decision === "block" ? "reason" : "result";
      const checked = text(field);
      if ("error" in checked) return { ok: false, code: "APP_HOOK_OUTPUT_INVALID", cause: checked.error as string };
      if ("tooLarge" in checked) {
        return { ok: false, code: "APP_HOOK_OUTPUT_TOO_LARGE", cause: checked.tooLarge as string };
      }
      return {
        ok: true,
        decision:
          parsed.decision === "block"
            ? { decision: "block", reason: checked.value as string }
            : { decision: "respond", result: checked.value as string },
      };
    }
    default:
      return {
        ok: false,
        code: "APP_HOOK_OUTPUT_INVALID",
        cause: `decision must be continue, modify, block or respond (got ${JSON.stringify(parsed.decision ?? null)}).`,
      };
  }
}

/** Runs the tool-before hook of `app` for one tool call. Never throws. */
export async function runAppToolBeforeHook(
  app: RaviAppManifestRecord,
  hook: AppToolBeforeHookDeclaration,
  request: AppToolBeforeHookRequest,
  options: { env?: NodeJS.ProcessEnv; now?: () => number } = {},
): Promise<AppToolBeforeHookOutcome> {
  const run = await runHookProcess(app, hook.operation, {
    stdin: `${JSON.stringify(request)}\n`,
    timeoutMs: hook.timeoutMs,
    maxStdoutBytes: APP_TOOL_BEFORE_HOOK_MAX_APP_BYTES,
    env: options.env,
    now: options.now,
  });
  if (!run.ok) return run;
  const parsed = parseToolBeforeHookResponse(run.stdout);
  if (!parsed.ok) {
    return {
      ok: false,
      code: parsed.code,
      cause: parsed.cause,
      reason: parsed.code === "APP_HOOK_OUTPUT_TOO_LARGE" ? "resposta grande demais" : "resposta inválida",
      ms: run.ms,
    };
  }
  return { ok: true, decision: parsed.decision, ms: run.ms };
}

/**
 * A script hook: the app's JavaScript runs in the QuickJS sandbox (no disk, network, environment or process) and gets
 * the request as `input.args[0]`, a JSON text. It answers `{ result: { schema, blocks } }`; the same checks as for a
 * command hook apply to `result`. The time limit is `timeoutMs` of run time plus the sandbox start (spec apps/hooks).
 */
async function runScriptHook(
  app: RaviAppManifestRecord,
  hook: AppPromptHookDeclaration,
  request: AppPromptHookRequest,
  startedAt: number,
  now: () => number,
): Promise<AppPromptHookOutcome> {
  const elapsed = () => Math.max(0, now() - startedAt);
  let source: string;
  try {
    source = readScriptSource(dirname(app.path), hook.script ?? "");
  } catch (error) {
    return appHookFailure(
      "APP_HOOK_SPAWN_FAILED",
      `cannot read the script of ${hook.operation}: ${appHookErrorCause(error, "apps.hooks.prompt.script")}`,
      "o script do gancho não pôde ser lido",
      elapsed(),
    );
  }
  try {
    const output = await runAppScript(
      source,
      { args: [JSON.stringify(request)], files: {} },
      {
        timeoutMs: hook.timeoutMs,
        startupMs: APP_HOOK_SCRIPT_STARTUP_MS,
        outputBytes: APP_PROMPT_HOOK_MAX_APP_BYTES,
      },
    );
    const parsed = parsePromptHookValue(output.result, "result");
    if (!parsed.ok) {
      return appHookFailure(
        parsed.code,
        parsed.cause,
        parsed.code === "APP_HOOK_OUTPUT_TOO_LARGE" ? "resposta grande demais" : "resposta inválida",
        elapsed(),
      );
    }
    return { ok: true, blocks: parsed.blocks, ms: elapsed(), ...(parsed.cache ? { cache: parsed.cache } : {}) };
  } catch (error) {
    return scriptFailure(error, hook, elapsed());
  }
}

/** The failure of a script hook as the hook codes say it: the sandbox's own errors, told by what they mean. */
function scriptFailure(error: unknown, hook: AppPromptHookDeclaration, ms: number): AppPromptHookOutcome {
  if (error instanceof AppScriptError) {
    const message = error.message;
    if (error.code === "APP_SCRIPT_LIMIT" && /ran longer than|did not return in time/i.test(message)) {
      return appHookFailure(
        "APP_HOOK_TIMEOUT",
        `no answer within ${hook.timeoutMs} ms of run time (plus up to ${APP_HOOK_SCRIPT_STARTUP_MS} ms to start the sandbox); the sandbox process was killed.`,
        `tempo esgotado em ${hook.timeoutMs} ms`,
        ms,
      );
    }
    if (error.code === "APP_SCRIPT_LIMIT" && /returned more than \d+ bytes/i.test(message)) {
      return appHookFailure(
        "APP_HOOK_OUTPUT_TOO_LARGE",
        `the script returned more than ${APP_PROMPT_HOOK_MAX_APP_BYTES} bytes; the whole answer was dropped.`,
        `resposta acima de ${APP_PROMPT_HOOK_MAX_APP_BYTES} bytes`,
        ms,
      );
    }
    if (error.code === "APP_SCRIPT_OUTPUT_INVALID") {
      return appHookFailure("APP_HOOK_OUTPUT_INVALID", message, "resposta inválida", ms);
    }
    return appHookFailure(
      "APP_HOOK_FAILED",
      `the script hook failed (${error.code}): ${message}`,
      "o gancho falhou",
      ms,
    );
  }
  return appHookFailure(
    "APP_HOOK_SPAWN_FAILED",
    `the sandbox could not run the script hook: ${appHookErrorCause(error, "apps.hooks.prompt.script")}`,
    "o gancho não pôde ser iniciado",
    ms,
  );
}

/** The command of an operation of the app, resolved, or the failure to report; shared by every hook. */
function resolveHookInvocation(
  app: RaviAppManifestRecord,
  operationId: string,
  elapsed: () => number,
):
  | { ok: true; invocation: ReturnType<typeof resolveRaviAppCommand> }
  | { ok: false; code: "APP_HOOK_SPAWN_FAILED"; cause: string; ms: number } {
  const operations = app.manifest?.operations;
  const operation =
    operations && typeof operations === "object" && !Array.isArray(operations)
      ? (operations as Record<string, unknown>)[operationId]
      : undefined;
  const command = isObject(operation) && typeof operation.command === "string" ? operation.command.trim() : "";
  if (!command) {
    return {
      ok: false,
      code: "APP_HOOK_SPAWN_FAILED",
      cause: `operation ${operationId} declares no command.`,
      ms: elapsed(),
    };
  }
  try {
    return { ok: true, invocation: resolveRaviAppCommand(command) };
  } catch (error) {
    return hookSpawnFailure(
      `cannot resolve the command of ${operationId}: ${appHookErrorCause(error, "apps.hooks.tool-after.resolve")}`,
      elapsed(),
    );
  }
}

/** A `toolAfter` hook that could not start; a helper, so the cause text is built where the error is in hand. */
function hookSpawnFailure(cause: string, ms: number) {
  return { ok: false as const, code: "APP_HOOK_SPAWN_FAILED" as const, cause, ms };
}

/**
 * Runs the `toolAfter` hook of `app` for one finished tool call. The app only observes: its stdout is thrown away and
 * its exit status is the whole answer. Never throws; the caller does not wait for it (spec apps/hooks).
 */
export async function runAppToolAfterHook(
  app: RaviAppManifestRecord,
  hook: AppToolAfterHookDeclaration,
  request: AppToolAfterHookRequest,
  options: { env?: NodeJS.ProcessEnv; now?: () => number } = {},
): Promise<AppToolAfterHookOutcome> {
  const now = options.now ?? Date.now;
  const startedAt = now();
  const elapsed = () => Math.max(0, now() - startedAt);
  const resolved = resolveHookInvocation(app, hook.operation, elapsed);
  if (!resolved.ok) return resolved;
  const { invocation } = resolved;
  const run = await spawnHook(invocation.executable, invocation.argv, {
    cwd: dirname(app.path),
    env: buildAppHookEnv(options.env ?? process.env, dirname(app.path)),
    stdin: `${JSON.stringify(request)}\n`,
    timeoutMs: hook.timeoutMs,
    maxStdoutBytes: 0,
    discardStdout: true,
  });
  const ms = elapsed();
  if (run.spawnError !== null && !run.timedOut) {
    return {
      ok: false,
      code: "APP_HOOK_SPAWN_FAILED",
      cause: `could not start ${invocation.displayCommand}: ${run.spawnError}`,
      ms,
    };
  }
  if (run.timedOut) {
    return {
      ok: false,
      code: "APP_HOOK_TIMEOUT",
      cause: `no end within ${hook.timeoutMs} ms; the process was killed.`,
      ms,
    };
  }
  if (run.exitCode !== 0) {
    const how = run.exitCode === null ? `signal ${run.signal ?? "unknown"}` : `exit ${run.exitCode}`;
    // The hook was handed tool output (secrets included): what it wrote to stderr may echo that output, and the trace
    // has a wider audience than the app, so only its size and a hash are kept, enough to tell two failures apart.
    const stderrBytes = Buffer.byteLength(run.stderr, "utf8");
    const stderrNote =
      stderrBytes === 0
        ? " and wrote nothing to stderr"
        : ` and wrote ${stderrBytes} bytes to stderr (sha256 ${createHash("sha256").update(run.stderr).digest("hex").slice(0, 16)}; not copied here because the hook was handed tool output, read it in the app's own log)`;
    return {
      ok: false,
      code: "APP_HOOK_FAILED",
      cause: `the hook ended with ${how}${stderrNote}.`,
      ms,
      exitCode: run.exitCode,
    };
  }
  return { ok: true, ms };
}
