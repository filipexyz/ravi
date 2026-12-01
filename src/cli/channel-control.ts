import { ensureConnected } from "../nats.js";
import {
  NativeChannelControlError,
  pollNativeChannelControl,
  requestNativeChannelControl,
  type NativeChannelControlRequestConnection,
} from "../channels/control.js";
import type { NativeChannelControlResult } from "../channels/native/driver.js";
import { errorDiagnostic } from "../utils/error-diagnostic.js";
import { ContractError, CONTRACT_EXIT_ERROR } from "./agent-contract.js";
import { cliOnlyCommandError, REMOTE_GATEWAY_URL_ENV, requiresRemoteGateway } from "./remote-gateway.js";
import { getContext } from "./context.js";

/**
 * Operator-only: a control request pairs, logs out or administers a channel account, so it is the host terminal's
 * to make. The caller is the operator exactly when nothing in the process says otherwise: a runtime turn
 * (`RAVI_CONTEXT_KEY`, or the in-process context store) and a remote gateway session are refused here, before anything touches the bus. The runner never trusts the actor field on the wire as proof.
 */
export function assertLocalOperator(op: string, env: NodeJS.ProcessEnv = process.env): void {
  if (requiresRemoteGateway(env) || getContext({ localOnly: true })) throw cliOnlyCommandError(op);
  if (env[REMOTE_GATEWAY_URL_ENV]?.trim()) {
    throw new ContractError(
      op,
      "CLI_ONLY_COMMAND",
      `Channel control talks to the runner on this machine and cannot run through ${REMOTE_GATEWAY_URL_ENV}.`,
      2,
      {
        ...errorDiagnostic(`${REMOTE_GATEWAY_URL_ENV} is set`, { operation: op }),
        retryable: false,
        suggestedAction: `Unset ${REMOTE_GATEWAY_URL_ENV} and run the command from a terminal on the host.`,
      },
    );
  }
}

export interface ChannelControlCall {
  readonly channel: string;
  readonly action: string;
  readonly args?: Record<string, unknown>;
  readonly timeoutMs?: number;
}

/** The runner's refusal as a command failure: the driver's own code goes through, the CLI exit stays 1. */
function contractFailure(op: string, result: NativeChannelControlResult): ContractError {
  const error = result.error;
  const code = error?.code ?? "CONTROL_INTERNAL";
  const message = error?.message ?? `The channel runner refused the request (${code}).`;
  return new ContractError(op, code, message, CONTRACT_EXIT_ERROR, {
    ...errorDiagnostic(message, { operation: op, code }),
    retryable: error?.retryable ?? false,
  });
}

function contractFromTransport(op: string, error: NativeChannelControlError): ContractError {
  return new ContractError(op, error.code, error.message, CONTRACT_EXIT_ERROR, {
    ...errorDiagnostic(error, { operation: op, code: error.code }),
    retryable: error.retryable,
    ...(error.options.mayHaveRun === undefined ? {} : { transient: true, mayHaveRun: error.options.mayHaveRun }),
    ...(error.options.hint === undefined ? {} : { suggestedAction: error.options.hint }),
  });
}

export interface ChannelControlTransport {
  connection(): Promise<NativeChannelControlRequestConnection>;
}

const defaultTransport: ChannelControlTransport = {
  // Quiet: a missing bus is reported once, as `RUNNER_UNAVAILABLE`, not as a connection log line first.
  connection: () => ensureConnected({ quiet: true }),
};

/** One control request from the local terminal; resolves with the runner's `result`, rejects with `ContractError`. */
export async function requestChannelControl(
  call: ChannelControlCall,
  options: { op?: string; env?: NodeJS.ProcessEnv; transport?: ChannelControlTransport } = {},
): Promise<Record<string, unknown>> {
  const op = options.op ?? "channels control";
  assertLocalOperator(op, options.env);
  const result = await sendOnce(op, call, options.transport ?? defaultTransport);
  return result.result ?? {};
}

/**
 * Long operations (pairing) answer "still waiting" until they finish: asks every second until `isDone(result)` or the
 * deadline. `ok: false` from the runner ends it at once and is not retried.
 */
export async function pollChannelControl(
  call: ChannelControlCall,
  options: {
    op?: string;
    env?: NodeJS.ProcessEnv;
    transport?: ChannelControlTransport;
    isDone: (result: Record<string, unknown>) => boolean;
    timeoutMs: number;
    intervalMs?: number;
    sleep?: (ms: number) => Promise<void>;
    now?: () => number;
  },
): Promise<Record<string, unknown>> {
  const op = options.op ?? "channels control";
  assertLocalOperator(op, options.env);
  const transport = options.transport ?? defaultTransport;
  try {
    const last = await pollNativeChannelControl({
      poll: () => sendRaw(call, transport),
      isDone: (result) => options.isDone(result.result ?? {}),
      timeoutMs: options.timeoutMs,
      ...(options.intervalMs === undefined ? {} : { intervalMs: options.intervalMs }),
      ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
      ...(options.now === undefined ? {} : { now: options.now }),
    });
    if (!last.ok) throw contractFailure(op, last);
    return last.result ?? {};
  } catch (error) {
    if (error instanceof NativeChannelControlError) throw contractFromTransport(op, error);
    throw error;
  }
}

async function sendRaw(
  call: ChannelControlCall,
  transport: ChannelControlTransport,
): Promise<NativeChannelControlResult> {
  let connection: NativeChannelControlRequestConnection;
  try {
    connection = await transport.connection();
  } catch (error) {
    throw new NativeChannelControlError(
      "RUNNER_UNAVAILABLE",
      "The message bus is not reachable, so the channel runner cannot be asked.",
      { retryable: true, hint: "Check that the daemon is running (`ravi daemon status`)." },
      error,
    );
  }
  return requestNativeChannelControl(
    { channel: call.channel, action: call.action, ...(call.args === undefined ? {} : { args: call.args }) },
    {
      connection,
      ...(call.timeoutMs === undefined ? {} : { timeoutMs: call.timeoutMs }),
    },
  );
}

async function sendOnce(
  op: string,
  call: ChannelControlCall,
  transport: ChannelControlTransport,
): Promise<NativeChannelControlResult & { ok: true }> {
  let result: NativeChannelControlResult;
  try {
    result = await sendRaw(call, transport);
  } catch (error) {
    if (error instanceof NativeChannelControlError) throw contractFromTransport(op, error);
    throw error;
  }
  if (!result.ok) throw contractFailure(op, result);
  return result as NativeChannelControlResult & { ok: true };
}
