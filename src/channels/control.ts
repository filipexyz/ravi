import { JSONCodec } from "nats";
import { logger } from "../utils/logger.js";
import { reportErrorDiagnostic } from "../utils/error-reporting.js";
import {
  NATIVE_CHANNEL_DRIVER_PROTOCOL,
  NATIVE_CHANNEL_DRIVER_SCHEMA_VERSION,
  NativeChannelControlRequestSchema,
  NativeChannelControlResultSchema,
  type NativeChannelControlRequest,
  type NativeChannelControlResult,
  type NativeChannelControlRoute,
} from "./native/driver.js";

const log = logger.child("channels:control");
const codec = JSONCodec<unknown>();

/**
 * Operator control requests to the channel runner (pair, detailed status, group administration...).
 *
 * NATS core request/reply, not JetStream: nothing is stored, a request with no runner listening answers "no responders"
 * at once and is never queued or retried on its own. The core knows no channel: actions are named by the driver
 * (`<driver>.<noun>.<verb>`) and the runner only routes a request to the runtime whose channel name matches.
 * Same mold as `_RAVI.channels.inbound-action`, with a longer timeout because a control action can talk to a device.
 */
export const NATIVE_CHANNEL_CONTROL_SUBJECT = "_RAVI.channels.control" as const;
export const NATIVE_CHANNEL_CONTROL_TIMEOUT_MS = 5_000;
export const NATIVE_CHANNEL_CONTROL_MAX_TIMEOUT_MS = 30_000;
export const NATIVE_CHANNEL_CONTROL_POLL_INTERVAL_MS = 1_000;

/** Codes the runner or the client produce themselves; a driver adds its own upper-snake codes. */
export type NativeChannelControlFailureCode =
  | "CHANNEL_NOT_RUNNING"
  | "CONTROL_ACTION_UNSUPPORTED"
  | "CONTROL_ACTION_AMBIGUOUS"
  | "CONTROL_INTERNAL"
  | "CONTROL_REQUEST_INVALID"
  | "CONTROL_RESPONSE_INVALID"
  | "CONTROL_TIMEOUT"
  | "CONTROL_POLL_TIMEOUT"
  | "RUNNER_UNAVAILABLE";

export class NativeChannelControlError extends Error {
  constructor(
    readonly code: NativeChannelControlFailureCode | (string & {}),
    message: string,
    readonly options: { readonly retryable: boolean; readonly mayHaveRun?: boolean; readonly hint?: string },
    cause?: unknown,
  ) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "NativeChannelControlError";
  }
  get retryable(): boolean {
    return this.options.retryable;
  }
}

export interface NativeChannelControlMessage {
  readonly data: Uint8Array;
  readonly reply?: string;
  respond(data: Uint8Array): boolean;
}

export interface NativeChannelControlSubscription extends AsyncIterable<NativeChannelControlMessage> {
  unsubscribe(): void;
}

export interface NativeChannelControlResponderConnection {
  subscribe(subject: string): NativeChannelControlSubscription;
}

export interface NativeChannelControlRequestConnection {
  request(subject: string, data: Uint8Array, options: { timeout: number }): Promise<{ data: Uint8Array }>;
}

export interface NativeChannelControlResponder {
  stop(): Promise<void>;
}

export function nativeChannelControlError(
  requestId: string,
  code: string,
  options: { readonly retryable?: boolean; readonly message?: string } = {},
): NativeChannelControlResult {
  return NativeChannelControlResultSchema.parse({
    protocol: NATIVE_CHANNEL_DRIVER_PROTOCOL,
    schemaVersion: NATIVE_CHANNEL_DRIVER_SCHEMA_VERSION,
    requestId,
    ok: false,
    error: {
      code,
      retryable: options.retryable ?? false,
      ...(options.message === undefined ? {} : { message: options.message }),
    },
    completedAt: new Date().toISOString(),
  });
}

/**
 * Routes one request. The answer is always a result (never silence), so the CLI can tell "no such channel here" from a
 * runner that is down: a channel this runner does not run, an action its handler does not know and two handlers for the
 * same action are each their own error code. A handler that throws or answers for another request id is `CONTROL_INTERNAL`
 * and the cause stays in the runner log; the request arguments never go to the log (they can carry a phone number).
 */
export async function dispatchNativeChannelControl(
  routes: readonly NativeChannelControlRoute[],
  input: NativeChannelControlRequest,
  options: { readonly deadlineMs?: number } = {},
): Promise<NativeChannelControlResult> {
  const request = NativeChannelControlRequestSchema.parse(input);
  const deadlineMs = options.deadlineMs ?? NATIVE_CHANNEL_CONTROL_MAX_TIMEOUT_MS;
  const forChannel = routes.filter((route) => route.channel === request.channel);
  if (forChannel.length === 0) return nativeChannelControlError(request.requestId, "CHANNEL_NOT_RUNNING");
  const supported: NativeChannelControlRoute[] = [];
  for (const route of forChannel) {
    try {
      if (route.handler.supports(request.action)) supported.push(route);
    } catch (error) {
      reportErrorDiagnostic(log, "Channel control handler supports() failed", error, {
        operation: "channel control supports",
        code: "CONTROL_INTERNAL",
      });
    }
  }
  if (supported.length === 0) return nativeChannelControlError(request.requestId, "CONTROL_ACTION_UNSUPPORTED");
  if (supported.length > 1) return nativeChannelControlError(request.requestId, "CONTROL_ACTION_AMBIGUOUS");
  // Audit trail: who can ask is not authenticated on this bus (see the trust note in the B2 PR), so every accepted request
  // leaves its id, channel and action in the runner log. The arguments never do: they can carry a phone number.
  log.info("Channel control request accepted", {
    requestId: request.requestId,
    channel: request.channel,
    action: request.action,
  });
  try {
    const handled = await withControlDeadline(supported[0]!.handler.handle(request), deadlineMs);
    if (handled === CONTROL_DEADLINE) {
      // The handler keeps running in the background; the next request is not held behind it.
      log.warn("Channel control handler passed its deadline", {
        requestId: request.requestId,
        channel: request.channel,
        action: request.action,
        deadlineMs,
      });
      return nativeChannelControlError(request.requestId, "CONTROL_TIMEOUT", { retryable: true });
    }
    const result = NativeChannelControlResultSchema.parse(handled);
    return result.requestId === request.requestId
      ? result
      : nativeChannelControlError(request.requestId, "CONTROL_INTERNAL");
  } catch (error) {
    reportErrorDiagnostic(log, "Channel control handler failed", error, {
      operation: "channel control handle",
      code: "CONTROL_INTERNAL",
    });
    return nativeChannelControlError(request.requestId, "CONTROL_INTERNAL");
  }
}

const CONTROL_DEADLINE = Symbol("control-deadline");

/** Resolves with the handler's answer, or with `CONTROL_DEADLINE` when it is still pending after `deadlineMs`. */
async function withControlDeadline<T>(
  pending: T | Promise<T>,
  deadlineMs: number,
): Promise<T | typeof CONTROL_DEADLINE> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<typeof CONTROL_DEADLINE>((resolve) => {
    timer = setTimeout(() => resolve(CONTROL_DEADLINE), deadlineMs);
  });
  try {
    return await Promise.race([Promise.resolve(pending), deadline]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function startNativeChannelControlResponder(options: {
  connection: NativeChannelControlResponderConnection;
  routes: readonly NativeChannelControlRoute[];
}): NativeChannelControlResponder {
  const subscription = options.connection.subscribe(NATIVE_CHANNEL_CONTROL_SUBJECT);
  let stopped = false;
  const task = respond(subscription, options.routes, () => stopped);
  return {
    async stop() {
      if (stopped) return;
      stopped = true;
      subscription.unsubscribe();
      await task;
    },
  };
}

async function respond(
  subscription: NativeChannelControlSubscription,
  routes: readonly NativeChannelControlRoute[],
  isStopped: () => boolean,
): Promise<void> {
  for await (const message of subscription) {
    if (isStopped()) return;
    let decoded: unknown;
    try {
      decoded = codec.decode(message.data);
    } catch {
      // no-cause: a payload that is not JSON is dropped without a reply, like the inbound action responder; nothing to learn from its bytes.
      continue;
    }
    const parsed = NativeChannelControlRequestSchema.safeParse(decoded);
    if (!parsed.success || !message.reply) continue;
    const result = await dispatchNativeChannelControl(routes, parsed.data);
    message.respond(codec.encode(result));
  }
}

function failureText(error: unknown): { code: string; name: string; message: string } {
  const record = typeof error === "object" && error !== null ? (error as Record<string, unknown>) : {};
  return {
    code: typeof record.code === "string" ? record.code.toUpperCase() : "",
    name: error instanceof Error ? error.name.toUpperCase() : "",
    message: error instanceof Error ? error.message.toLowerCase() : "",
  };
}

/**
 * One control request. Resolves with the runner's result, `ok: true` or `ok: false` alike (the caller decides what a
 * refused action means); rejects with `NativeChannelControlError` when no valid answer came back:
 * `RUNNER_UNAVAILABLE` (nobody listens: the runner is down), `CONTROL_TIMEOUT` (it may have run: check state before
 * asking again), `CONTROL_RESPONSE_INVALID`, `CONTROL_REQUEST_INVALID`. Never queues and never retries by itself.
 */
export async function requestNativeChannelControl(
  input: {
    readonly channel: string;
    readonly action: string;
    readonly args?: Record<string, unknown>;
    readonly requestId?: string;
    readonly now?: () => Date;
  },
  options: { connection: NativeChannelControlRequestConnection; timeoutMs?: number },
): Promise<NativeChannelControlResult> {
  const timeout = options.timeoutMs ?? NATIVE_CHANNEL_CONTROL_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > NATIVE_CHANNEL_CONTROL_MAX_TIMEOUT_MS) {
    throw new RangeError("Native channel control timeout is outside supported bounds.");
  }
  const parsedRequest = NativeChannelControlRequestSchema.safeParse({
    protocol: NATIVE_CHANNEL_DRIVER_PROTOCOL,
    schemaVersion: NATIVE_CHANNEL_DRIVER_SCHEMA_VERSION,
    requestId: input.requestId ?? `ctl-${crypto.randomUUID()}`,
    channel: input.channel,
    action: input.action,
    args: input.args ?? {},
    actor: { kind: "operator", source: "local-cli" },
    requestedAt: (input.now?.() ?? new Date()).toISOString(),
  });
  if (!parsedRequest.success) {
    throw new NativeChannelControlError(
      "CONTROL_REQUEST_INVALID",
      "The control request is not valid: check the channel name, the action name and the argument size.",
      { retryable: false },
      parsedRequest.error,
    );
  }
  const request = parsedRequest.data;
  let reply: { data: Uint8Array };
  try {
    reply = await options.connection.request(NATIVE_CHANNEL_CONTROL_SUBJECT, codec.encode(request), { timeout });
  } catch (error) {
    const failure = failureText(error);
    if (failure.code === "503" || failure.code === "NO_RESPONDERS" || failure.message.includes("no responders")) {
      throw new NativeChannelControlError(
        "RUNNER_UNAVAILABLE",
        "The channel runner is not running, so nothing can answer.",
        { retryable: true, hint: "Start it with `ravi channels start`, then run the command again." },
        error,
      );
    }
    if (failure.code === "TIMEOUT" || failure.name.includes("TIMEOUT") || failure.message.includes("timeout")) {
      throw new NativeChannelControlError(
        "CONTROL_TIMEOUT",
        "The channel runner did not answer in time; the action may have run.",
        { retryable: true, mayHaveRun: true, hint: "Check the channel state before asking again." },
        error,
      );
    }
    throw new NativeChannelControlError(
      "RUNNER_UNAVAILABLE",
      "The message bus is not reachable, so the channel runner cannot be asked.",
      { retryable: true, hint: "Check that the daemon is running (`ravi daemon status`)." },
      error,
    );
  }
  let decoded: unknown;
  try {
    decoded = codec.decode(reply.data);
  } catch (error) {
    throw new NativeChannelControlError(
      "CONTROL_RESPONSE_INVALID",
      "The channel runner answered with something that is not JSON.",
      { retryable: false, mayHaveRun: true },
      error,
    );
  }
  const parsed = NativeChannelControlResultSchema.safeParse(decoded);
  if (!parsed.success || parsed.data.requestId !== request.requestId) {
    throw new NativeChannelControlError(
      "CONTROL_RESPONSE_INVALID",
      "The channel runner answered a different or malformed request.",
      { retryable: false, mayHaveRun: true },
      parsed.success ? undefined : parsed.error,
    );
  }
  return parsed.data;
}

/**
 * Asks again every `intervalMs` until `isDone` says the long operation finished. The first `ok: false` ends it (it is
 * the runner's answer, not a polling failure) and so does the deadline. `sleep` and `now` are injectable for tests.
 */
export async function pollNativeChannelControl(options: {
  poll: () => Promise<NativeChannelControlResult>;
  isDone: (result: NativeChannelControlResult) => boolean;
  timeoutMs: number;
  intervalMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}): Promise<NativeChannelControlResult> {
  const interval = options.intervalMs ?? NATIVE_CHANNEL_CONTROL_POLL_INTERVAL_MS;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? Date.now;
  const deadline = now() + options.timeoutMs;
  for (;;) {
    const result = await options.poll();
    if (!result.ok || options.isDone(result)) return result;
    if (now() + interval > deadline) {
      throw new NativeChannelControlError("CONTROL_POLL_TIMEOUT", "The operation did not finish in the allowed time.", {
        retryable: false,
      });
    }
    await sleep(interval);
  }
}
