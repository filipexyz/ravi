/**
 * Outbound relay from the Console to this installation's gateway.
 *
 * The gateway listens only locally. When Console control is on, the installation opens the connection (it asks the
 * Console for the next call), dispatches each call in the local gateway with the control credential, and returns the
 * answer. No port is opened to the internet, and the Console never holds the credential. Without control on the relay
 * does nothing: it does not even ask the Console.
 */
import { liveConsoleControl, type ConsoleControlState } from "./credential.js";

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

export const RELAY_MAX_BODY = 65_536;
export const RELAY_MAX_ANSWER = 8 * 1024 * 1024;

/**
 * Commands that would let the Console keep or widen its power after `off`: minting a key that outlives the control
 * credential, or touching the local credential store. The control switch itself is terminal-only and not on the gateway.
 */
const REFUSED_PREFIXES = ["/api/v1/console/", "/api/v1/context/credentials/", "/api/v1/bridge/", "/api/v1/daemon/"];
const REFUSED_PATHS = new Set(["/api/v1/context/issue"]);
/** Reads of the daemon stay available; starting, stopping, restarting, updating or minting a root key do not (yet). */
const ALLOWED_PATHS = new Set(["/api/v1/daemon/status", "/api/v1/daemon/logs"]);
/** A call older than this never runs: it was queued for a moment that has passed. */
export const RELAY_CALL_MAX_AGE_MS = 120_000;

export type RelayStep = "off" | "idle" | "answered";

function refusal(code: string, message: string, status = 403): RelayAnswer {
  return { status, body: JSON.stringify({ success: false, error: { code, message } }) };
}

/** Why a call cannot go to the gateway, or null when it may. Checked before anything is dispatched. */
export function refuseRelayCall(call: RelayCall): RelayAnswer | null {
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
  const pathname = call.path.split("?")[0]!;
  if (
    !ALLOWED_PATHS.has(pathname) &&
    (REFUSED_PATHS.has(pathname) || REFUSED_PREFIXES.some((prefix) => pathname.startsWith(prefix)))
  )
    return refusal("CONSOLE_CONTROL_REFUSED", "This command is not available through Console control");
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
      : (refuseRelayCall(call) ?? staleRelayCall(call, control) ?? (await this.run(call, control)));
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
      // The gateway may have started the command: say so, never retry here.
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
