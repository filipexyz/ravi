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
import { cliOnlyCommandError, REMOTE_GATEWAY_URL_ENV } from "./remote-gateway.js";
import { getContext } from "./context.js";

/** Environment markers a runtime turn carries; their names (never their values) explain a refusal. */
const RUNTIME_ENV_MARKERS = ["RAVI_CONTEXT_KEY", "RAVI_SESSION_KEY", "RAVI_SESSION_NAME", "RAVI_AGENT_ID"] as const;

/**
 * What makes this process a runtime invocation: a tool or gateway call in process, a session or context identity the
 * daemon set in process, or a runtime marker in the environment. The generic context every local command runs in (the registry wraps each handler) is NOT one: treating
 * it as a turn refused `ravi whatsapp pair` in the operator's own terminal.
 */
function runtimeInvocationMarker(env: NodeJS.ProcessEnv): string | null {
  const store = getContext({ localOnly: true });
  if (store?.transport === "tool" || store?.transport === "gateway") return `transport:${store.transport}`;
  // A runtime identity in process (a session or context the daemon set) is a turn; the operator's own default
  // credential and the empty context of a local command are not.
  const carriesRuntimeIdentity = Boolean(store?.contextId || store?.sessionKey || store?.sessionName || store?.agentId);
  if (carriesRuntimeIdentity && store?.contextOrigin !== "default-credential") return "transport:in-process";
  for (const name of RUNTIME_ENV_MARKERS) if (env[name]?.trim()) return name;
  return null;
}

function runtimeInvocationRefusal(op: string, marker: string): ContractError {
  if (marker.startsWith("transport:")) return cliOnlyCommandError(op);
  const message = `${marker} is set in this process, so Ravi treats it as an agent turn, and channel control is the host terminal's to make.`;
  return new ContractError(op, "CLI_ONLY_COMMAND", message, 2, {
    ...errorDiagnostic(message, { operation: op }),
    retryable: false,
    suggestedAction: `From an agent turn this cannot run (to pair WhatsApp from a turn: ravi whatsapp link). If this is the operator's own terminal, ${marker} leaked into it: unset ${marker} in that terminal and run the command again.`,
  });
}

/**
 * Operator-only: a control request pairs, logs out or administers a channel account, so it is the host terminal's
 * to make. A runtime turn (a tool or gateway call, or a runtime marker in the environment) and a remote gateway
 * session are refused here, before anything touches the bus. The runner never trusts the actor field on the wire as
 * proof.
 */
export function assertLocalOperator(op: string, env: NodeJS.ProcessEnv = process.env): void {
  const marker = runtimeInvocationMarker(env);
  if (marker) throw runtimeInvocationRefusal(op, marker);
  if (env[REMOTE_GATEWAY_URL_ENV]?.trim()) {
    throw new ContractError(
      op,
      "CLI_ONLY_COMMAND",
      `${REMOTE_GATEWAY_URL_ENV} is set in this process: channel control talks to the runner on this machine and cannot run through a remote gateway.`,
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
