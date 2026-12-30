/**
 * Outbound relay from the Console to this installation's gateway.
 *
 * The gateway listens only locally. When Console control is on, the installation opens the connection (it asks the
 * Console for the next call), dispatches each call in the local gateway with the control credential, and returns the
 * answer. No port is opened to the internet, and the Console never holds the credential. Without control on the relay
 * does nothing: it does not even ask the Console.
 */
import type { CommandRegistryEntry } from "../cli/registry-snapshot.js";
import { liveConsoleControl, type ConsoleControlState } from "./credential.js";
import { consoleControlRefusal } from "./eligibility.js";

/** One gateway call queued in the Console for this installation. */
export interface RelayCall {
  id: string;
  /** The control credential this call was sent for (its context id, not a secret). A call for an earlier one is stale. */
  controlId: string;
  /** When the Console queued it (ms). An old call never runs. */
  createdAt: number;
  method: "GET" | "POST";
  /** Gateway path, `/api/v1/...`, with an optional query string. */
  path: string;
  body?: string;
  /** Who asked in the Console. A record for the audit log, never authority. */
  member?: string;
}

export interface RelayAnswer {
  status: number;
  body: string;
}

/** The Console side of the connection. The relay only ever calls out. */
export interface ConsoleRelayLink {
  /** The next call, waiting up to the link's own long-poll limit; null when none arrived. */
  next(signal: AbortSignal, controlId: string): Promise<RelayCall | null>;
  answer(id: string, answer: RelayAnswer): Promise<void>;
}

export type GatewayDispatch = (request: Request) => Promise<Response>;
/** The gateway command a path names, from the same route table the dispatcher uses. */
export type GatewayLookup = (pathname: string) => CommandRegistryEntry | undefined;

export const RELAY_MAX_BODY = 65_536;
export const RELAY_MAX_ANSWER = 8 * 1024 * 1024;

/** A call older than this never runs: it was queued for a moment that has passed. */
export const RELAY_CALL_MAX_AGE_MS = 120_000;

export type RelayStep = "off" | "idle" | "answered";

function refusal(code: string, message: string, status = 403): RelayAnswer {
  return { status, body: JSON.stringify({ success: false, error: { code, message } }) };
}

/** Why a call cannot go to the gateway, or null when it may. Checked before anything is dispatched. */
export function refuseRelayCall(call: RelayCall, lookup: GatewayLookup): RelayAnswer | null {
  if (call.method !== "GET" && call.method !== "POST") return refusal("INVALID_REQUEST", "Unsupported method", 400);
  if (
    typeof call.path !== "string" ||
    !call.path.startsWith("/api/v1/") ||
    /[\r\n#\\]|\/\/|\/\.\.?(\/|$|\?)/.test(call.path)
  )
    return refusal("INVALID_REQUEST", "Invalid gateway path", 400);
  if (call.body !== undefined && (typeof call.body !== "string" || Buffer.byteLength(call.body) > RELAY_MAX_BODY))
    return refusal("PAYLOAD_TOO_LARGE", "Request body too large", 413);
  if (call.method === "GET" && call.body) return refusal("INVALID_REQUEST", "GET body is not supported", 400);
  // The same eligibility rule the Console's catalog uses (`eligibility.ts`), on the command the path names.
  const cmd = lookup(call.path.split("?")[0]!);
  if (!cmd) return refusal("NOT_FOUND", "No such gateway command", 404);
  const refused = consoleControlRefusal(cmd);
  if (refused === "authority")
    return refusal("CONSOLE_CONTROL_REFUSED", "Granting authority stays with the owner at the host terminal");
  if (refused === "host-execution")
    return refusal(
      "CONSOLE_CONTROL_REFUSED",
      "Running arbitrary commands on the host stays with the owner at the host terminal",
    );
  if (refused) return refusal("CONSOLE_CONTROL_REFUSED", "This command is not available through Console control");
  return null;
}

/** Why this call does not belong to the control credential in use now, or null when it does. */
export function staleRelayCall(call: RelayCall, control: ConsoleControlState, now = Date.now()): RelayAnswer | null {
  if (call.controlId !== control.contextId)
    return refusal("CONSOLE_CONTROL_STALE", "This call was sent for an earlier Console control", 409);
  if (!Number.isFinite(call.createdAt) || call.createdAt < now - RELAY_CALL_MAX_AGE_MS || call.createdAt > now + 30_000)
    return refusal("CALL_EXPIRED", "This call is too old to run", 410);
  return null;
}

export class ConsoleGatewayRelay {
  constructor(
    private readonly link: ConsoleRelayLink,
    private readonly dispatch: GatewayDispatch,
    private readonly lookup: GatewayLookup,
    private readonly control: () => ConsoleControlState | null = () => liveConsoleControl(),
    private readonly log: (event: string, data: Record<string, unknown>) => void = () => {},
  ) {}

  /** One round: off (no credential, the Console is not asked), idle (no call), or one call answered. */
  async step(signal: AbortSignal): Promise<RelayStep> {
    const before = this.control();
    if (!before) return "off";
    const call = await this.link.next(signal, before.contextId);
    if (!call) return "idle";
    // Read again after the wait: `off` during the long poll cuts this call too.
    const control = this.control();
    const answer = !control
      ? refusal("CONSOLE_CONTROL_OFF", "Console control is off on this installation", 401)
      : (refuseRelayCall(call, this.lookup) ?? staleRelayCall(call, control) ?? (await this.run(call, control)));
    this.log("console.relay.call", {
      callId: call.id,
      member: call.member ?? null,
      path: call.path.split("?")[0],
      status: answer.status,
      contextId: control?.contextId ?? null,
    });
    await this.link.answer(call.id, answer);
    return "answered";
  }

  private async run(call: RelayCall, control: ConsoleControlState): Promise<RelayAnswer> {
    // Only the credential travels with the call: no caller cwd, no forwarded headers from the Console.
    const request = new Request(`http://ravi.internal${call.path}`, {
      method: call.method,
      headers: { authorization: `Bearer ${control.contextKey}`, "content-type": "application/json" },
      body: call.method === "GET" ? undefined : (call.body ?? "{}"),
    });
    try {
      const response = await this.dispatch(request);
      const body = await response.text();
      if (Buffer.byteLength(body) > RELAY_MAX_ANSWER)
        return refusal("ANSWER_TOO_LARGE", "The answer is larger than the relay carries", 502);
      return { status: response.status, body };
    } catch {
      // no-cause: The gateway logs its own failure; the Console only learns that the command may have run, never why.
      return refusal("EXECUTION_UNKNOWN", "The command may have run; check before repeating", 503);
    }
  }

  /** Loop until aborted. Waits longer while off and after link errors, never busy-loops. */
  async runForever(signal: AbortSignal, waits = { off: 10_000, error: 5_000, maxError: 120_000 }): Promise<void> {
    let errorWait = waits.error;
    while (!signal.aborted) {
      try {
        const step = await this.step(signal);
        errorWait = waits.error;
        if (step === "off") await sleep(waits.off, signal);
      } catch (error) {
        if (signal.aborted) return;
        this.log("console.relay.error", { error: error instanceof Error ? error.message : String(error) });
        await sleep(errorWait, signal);
        errorWait = Math.min(errorWait * 2, waits.maxError);
      }
    }
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}
